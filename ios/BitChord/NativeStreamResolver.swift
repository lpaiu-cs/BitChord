import CryptoKit
import Foundation

struct NativeStreamSource {
    let url: URL
    let title: String
    let artist: String
    let artwork: String?
    let duration: Double
}

enum NativeStreamError: Error, Equatable {
    case refused(Int), verification, botCheck, clientRejected, ageRestricted, unavailable, unsupportedFormat, transient

    var isAccessDenied: Bool {
        switch self {
        case .refused, .verification, .botCheck, .clientRejected: return true
        case .ageRestricted, .unavailable, .unsupportedFormat, .transient: return false
        }
    }
}

/// The player, its next item and a stream refresh all use the same native
/// transport. Nothing here needs the page process, its timers or its cache.
@MainActor
final class NativeStreamResolver {
    typealias Object = [String: Any]
    typealias Fetch = @MainActor (URLRequest) async throws -> (Data, HTTPURLResponse)
    private let cookieJar: CookieJar
    private let readCookies: @MainActor () async -> [HTTPCookie]
    private let store: KeyValueStore?
    private let fetch: Fetch
    private let timeout: UInt64
    private typealias Visitor = (data: String, webVersion: String)
    private var visitor: Visitor?
    private var bootstrap: Task<Visitor, Error>?
    private var warmed = false

    init(cookieJar: CookieJar, store: KeyValueStore? = nil, timeout: UInt64 = 15_000_000_000,
         cookies: (@MainActor () async -> [HTTPCookie])? = nil, fetch: Fetch? = nil) {
        self.cookieJar = cookieJar
        self.readCookies = cookies ?? { await cookieJar.all() }
        self.store = store
        self.timeout = timeout
        self.fetch = fetch ?? { try await StreamTransport.load($0) }
    }

    /// The account reader in the isolated bridge retains a random nonce
    /// alongside its account list. Never expose session cookies, their
    /// fingerprint, or this nonce to the app page or persistent storage.
    struct Identity: Hashable {
        let channel: String
        let profile: String
        fileprivate let generation: UUID
    }

    private var sessionFingerprint: SHA256.Digest?
    private var sessionNonce: String?
    private(set) var currentIdentity: Identity?
    var identityDidChange: (() -> Void)?

    private func replaceIdentity(_ next: Identity?) {
        guard currentIdentity != next else { return }
        let previous = currentIdentity
        currentIdentity = next
        guard let previous else { return }
        for (key, lookup) in pending where key.identity == previous {
            finish(key, lookup, .failure(NativeStreamError.verification))
        }
        identityDidChange?()
    }

    /// SIDCC rotates normally. Only cookies that identify the login
    /// sessions matter, including changes to other slots in the same jar.
    private func observe(_ cookies: [HTTPCookie]) {
        let names: Set<String> = ["SAPISID", "__Secure-3PAPISID", "__Secure-1PAPISID", "SID", "__Secure-1PSID", "__Secure-3PSID"]
        let records = cookies.filter {
            let domain = $0.domain.lowercased()
            return names.contains($0.name) && (domain == "youtube.com" || domain.hasSuffix(".youtube.com"))
        }.map { [$0.domain, $0.path, $0.name, $0.value] }.sorted { $0.lexicographicallyPrecedes($1) }
        let data = try? JSONEncoder().encode(records)
        let fingerprint = records.isEmpty ? nil : data.map { SHA256.hash(data: $0) }
        guard fingerprint != sessionFingerprint else { return }
        sessionFingerprint = fingerprint
        sessionNonce = fingerprint == nil ? nil : UUID().uuidString
        replaceIdentity(nil)
    }

    func sessionToken() async -> String? {
        observe(await readCookies())
        return sessionNonce
    }

    /// Only the isolated account reader can confirm the profile. A stale
    /// result cannot reassign a login slot after a sign-out or switch.
    func confirm(session: String, channel: String?, profile: String?) async -> Bool {
        guard await sessionToken() == session else { return false }
        guard let channel, let profile, profile.range(of: #"^[a-f0-9]{64}\z"#, options: .regularExpression) != nil else {
            replaceIdentity(nil)
            return true
        }
        guard permitsChannel(channel) else { return false }
        if identity(channel: channel, profile: profile) == nil {
            replaceIdentity(Identity(channel: channel, profile: profile, generation: UUID()))
        }
        return true
    }

    func preferencesChanged() {
        if let currentIdentity, !permitsChannel(currentIdentity.channel) { replaceIdentity(nil) }
    }

    func identity(channel: String?, profile: String?) -> Identity? {
        guard let currentIdentity, currentIdentity.profile == profile,
              currentIdentity.channel == channel, permitsChannel(channel) else { return nil }
        return currentIdentity
    }

    func isCurrent(_ identity: Identity?) -> Bool {
        guard let identity else { return false }
        return currentIdentity == identity && permitsChannel(identity.channel)
    }

    func validate(_ identity: Identity?) async throws {
        _ = try await verifiedCookies(for: identity)
    }

    private func verifiedCookies(for identity: Identity?) async throws -> [HTTPCookie] {
        try Task.checkCancellation()
        guard isCurrent(identity) else { throw NativeStreamError.verification }
        // A prepared song may outlive the web process. A missing cookie
        // callback must neither grant access nor stall Play indefinitely.
        let (answers, continuation) = AsyncStream<[HTTPCookie]>.makeStream()
        let reader = Task { [readCookies] in
            guard !Task.isCancelled else { return }
            let cookies = await readCookies()
            continuation.yield(cookies)
            continuation.finish()
        }
        let timer = Task {
            do { try await Task.sleep(nanoseconds: min(timeout, 3_000_000_000)) } catch { return }
            continuation.finish()
        }
        defer { reader.cancel(); timer.cancel(); continuation.finish() }
        var iterator = answers.makeAsyncIterator()
        let cookies = await iterator.next()
        try Task.checkCancellation()
        guard isCurrent(identity) else { throw NativeStreamError.verification }
        guard let cookies else { throw NativeStreamError.transient }
        observe(cookies)
        guard isCurrent(identity) else { throw NativeStreamError.verification }
        return cookies
    }

    private struct Key: Hashable {
        let videoId: String
        let identity: Identity?
    }

    private final class Lookup {
        var subscribers: [UUID: CheckedContinuation<NativeStreamSource, Error>] = [:]
        var work: Task<Void, Never>?
        var deadline: Task<Void, Never>?
    }
    private var pending: [Key: Lookup] = [:]

    /// A tap on an item being prepared shares that request. Cancel just this
    /// caller unless it was the last one. Never reuse a completed stream URL.
    func resolveSource(videoId: String, signed: Bool, identity: Identity? = nil) async throws -> NativeStreamSource {
        try Task.checkCancellation()
        guard NativeQueueEntry.validVideo(videoId) else { throw NativeStreamError.unavailable }
        guard !signed || isCurrent(identity) else { throw NativeStreamError.verification }
        let key = Key(videoId: videoId, identity: signed ? identity : nil)
        let token = UUID()
        let source: NativeStreamSource = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let lookup = pending[key] ?? Lookup()
                lookup.subscribers[token] = continuation
                guard pending[key] == nil else { return }
                pending[key] = lookup
                lookup.deadline = Task { [weak lookup] in
                    do { try await Task.sleep(nanoseconds: timeout) } catch { return }
                    if let lookup { finish(key, lookup, .failure(NativeStreamError.transient)) }
                }
                lookup.work = Task { [weak lookup] in
                    guard let lookup, !Task.isCancelled else { return }
                    do {
                        let source = try await resolve(key)
                        // The last cookie read can stall if WebKit is being
                        // restarted. Keep it inside the shared lookup deadline.
                        if let identity = key.identity { try await validate(identity) }
                        finish(key, lookup, .success(source))
                    } catch {
                        finish(key, lookup, .failure(error))
                    }
                }
            }
        } onCancel: {
            Task { @MainActor in
                guard let lookup = self.pending[key], let caller = lookup.subscribers.removeValue(forKey: token) else { return }
                caller.resume(throwing: CancellationError())
                if lookup.subscribers.isEmpty { self.finish(key, lookup, .failure(CancellationError())) }
            }
        }
        try Task.checkCancellation()
        if signed, !isCurrent(identity) { throw NativeStreamError.verification }
        return source
    }

    private func finish(_ key: Key, _ lookup: Lookup, _ result: Result<NativeStreamSource, Error>) {
        guard pending[key] === lookup else { return }
        pending[key] = nil
        lookup.deadline?.cancel()
        lookup.work?.cancel()
        for caller in lookup.subscribers.values { caller.resume(with: result) }
        lookup.subscribers.removeAll()
    }

    private func resolve(_ key: Key) async throws -> NativeStreamSource {
        let response = try await youtube(player: true, body: [
            "videoId": key.videoId, "playbackContext": ["contentPlaybackContext": Object()]
        ], identity: key.identity)
        guard let status = response["playabilityStatus"] as? Object, let code = status["status"] as? String else {
            throw NativeStreamError.transient
        }
        guard code == "OK" else { throw NativeStreamError.unavailable }
        let details = response["videoDetails"] as? Object ?? [:]
        if let id = details["videoId"] as? String, id != key.videoId { throw NativeStreamError.unavailable }
        guard let streams = response["streamingData"] as? Object else { throw NativeStreamError.unsupportedFormat }
        let media = try await mediaURL(streams)
        let seconds = Double(details["lengthSeconds"] as? String ?? "") ?? 0
        return NativeStreamSource(url: media, title: details["title"] as? String ?? "",
                                  artist: details["author"] as? String ?? "", artwork: Self.artwork(details["thumbnail"]),
                                  duration: seconds.isFinite && seconds > 0 ? seconds : 0)
    }

    static func artwork(_ thumbnail: Any?) -> String? {
        let rows = (thumbnail as? Object)?["thumbnails"] as? [Object] ?? []
        for row in rows.reversed() {
            if let url = NativeNowPlaying.artworkURL(row["url"] as? String) { return url.absoluteString }
        }
        return nil
    }

    private func mediaURL(_ streams: Object) async throws -> URL {
        let files = streams["adaptiveFormats"] as? [Object] ?? []
        let audio = files.compactMap { file -> (URL, Bool, Int)? in
            guard let mime = file["mimeType"] as? String, mime.hasPrefix("audio/mp4"), mime.contains("mp4a"),
                  file["isDrc"] as? Bool != true, !(file["xtags"] as? String ?? "").lowercased().contains("drc"),
                  let url = NativeAudioPlayer.mediaURL(file["url"] as? String) else { return nil }
            let original = (file["audioTrack"] as? Object)?["audioIsDefault"] as? Bool ?? (file["audioTrack"] == nil)
            return (url, original, file["bitrate"] as? Int ?? 0)
        }
        let chosen = audio.max(by: { a, b in a.1 == b.1 ? a.2 < b.2 : !a.1 })
        // HLS remains preferred. Limit a stalled master request only when
        // this same response already offers the original AAC track.
        var playlistFailed = false
        if let master = NativeAudioPlayer.mediaURL(streams["hlsManifestUrl"] as? String) {
            do {
                let request = URLRequest(url: master, timeoutInterval: chosen?.1 == true ? 2.5 : 5)
                let (data, http) = try await load(request, step: .playlist)
                if let base = NativeAudioPlayer.mediaURL(http.url?.absoluteString),
                   let text = String(data: data, encoding: .utf8), let url = Self.audioPlaylist(text, base: base) {
                    return url
                }
            } catch NativeStreamError.transient {
                playlistFailed = true
                // A missing playlist can still have a direct AAC file in this
                // response. A server refusal or cancellation must never fall through.
                try Task.checkCancellation()
            }
        }
        guard let chosen else {
            throw playlistFailed ? NativeStreamError.transient : NativeStreamError.unsupportedFormat
        }
        return chosen.0
    }

    /// Match only the default audio group advertised by an AAC variant.
    /// A quoted HLS attribute can itself contain commas.
    static func audioPlaylist(_ text: String, base: URL) -> URL? {
        guard text.hasPrefix("#EXTM3U") else { return nil }
        let pattern = #"(?:^|,)([A-Z0-9-]+)=("[^"]*"|[^,]*)"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        var audio: [(String, URL)] = []
        var codecs: [String: Set<String>] = [:]
        for line in text.split(whereSeparator: \.isNewline) {
            let media = line.hasPrefix("#EXT-X-MEDIA:")
            guard media || line.hasPrefix("#EXT-X-STREAM-INF:"), let colon = line.firstIndex(of: ":") else { continue }
            let raw = String(line[line.index(after: colon)...])
            let ns = raw as NSString
            var fields: [String: String] = [:]
            for match in regex.matches(in: raw, range: NSRange(location: 0, length: ns.length)) {
                fields[ns.substring(with: match.range(at: 1))] = ns.substring(with: match.range(at: 2))
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\""))
            }
            if media {
                guard fields["TYPE"] == "AUDIO", fields["DEFAULT"] == "YES", let group = fields["GROUP-ID"],
                      !group.isEmpty, let uri = fields["URI"], !uri.isEmpty,
                      let url = NativeAudioPlayer.mediaURL(URL(string: uri, relativeTo: base)?.absoluteString) else { continue }
                audio.append((group, url))
            } else if let group = fields["AUDIO"], let values = fields["CODECS"] {
                codecs[group, default: []].formUnion(values.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) })
            }
        }
        for codec in ["mp4a.40.2", "mp4a.40.5"] {
            if let pair = audio.first(where: { codecs[$0.0]?.contains(codec) == true }) { return pair.1 }
        }
        return nil
    }

    /// Only the public session metadata. Never start a player, read an
    /// account or request a song just because the app came to the foreground.
    func warmSession() async {
        guard !warmed else { return }
        warmed = true
        _ = try? await session()
    }

    // A tap, a second selection and a radio lookup can all arrive during
    // startup. The bootstrap belongs to the resolver, not the first song.
    private func session() async throws -> Visitor {
        if let visitor { return visitor }
        if let bootstrap { return try await bootstrap.value }
        let task = Task {
            defer { bootstrap = nil }
            let value = try await fetchVisitor()
            visitor = value
            return value
        }
        bootstrap = task
        return try await task.value
    }

    private func fetchVisitor() async throws -> Visitor {
        var request = URLRequest(url: URL(string: "https://www.youtube.com/sw.js_data")!, timeoutInterval: 5)
        request.setValue("en-US", forHTTPHeaderField: "Accept-Language")
        let (data, _) = try await load(request, step: .session)
        guard data.starts(with: ")]}'".utf8),
              let root = try? JSONSerialization.jsonObject(with: data.dropFirst(4)) as? [[Any]],
              let row = root.first, row.count > 2, let config = row[2] as? [Any],
              let info = (config.first as? [Any])?.first as? [Any], info.count > 16,
              let visitorData = info[13] as? String, !visitorData.isEmpty,
              let version = info[16] as? String, !version.isEmpty else { throw NativeStreamError.transient }
        return (visitorData, version)
    }

    /// Disconnect keeps the browser cookies. Respect it and any change to
    /// the selected channel even if the previous page's queue is still alive.
    func permitsChannel(_ id: String?) -> Bool {
        let prefs = store?.get(["yt.prefs"])["yt.prefs"] as? Object
        return Self.permitsChannel(id, prefs: prefs)
    }

    static func permitsChannel(_ id: String?, prefs: Object?) -> Bool {
        guard let id, prefs?["connected"] as? Bool != false,
              id.range(of: #"^[0-9]:[A-Za-z0-9_-]{1,128}\z"#, options: .regularExpression) != nil else { return false }
        if let selected = prefs?["selectedChannelId"] as? String { return selected == id }
        // No explicit override. Use the active channel returned by authState.
        return true
    }

    /// First-party endpoints only. Only the selected account's player and
    /// watch requests may carry cookies. Never send them to a media host.
    func youtube(player: Bool, body: Object, identity: Identity?) async throws -> Object {
        let session = try await session()
        try Task.checkCancellation()
        let origin = "https://www.youtube.com"
        let endpoint = player ? "player" : "next"
        let url = URL(string: "\(origin)/youtubei/v1/\(endpoint)?prettyPrint=false&alt=json")!
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue(origin + "/", forHTTPHeaderField: "Referer")
        request.setValue(origin, forHTTPHeaderField: "X-Origin")
        var client = [
            "clientName": "WEB", "clientVersion": session.webVersion, "hl": "en",
            "visitorData": session.data, "timeZone": TimeZone.current.identifier
        ]
        if player {
            // Keep in sync with youtubei.js VISIONOS, the existing iOS audio client.
            client.merge([
                "clientName": "VISIONOS", "clientVersion": "1.02", "platform": "MOBILE",
                "deviceMake": "Apple", "deviceModel": "RealityDevice17,1",
                "osName": "visionOS", "osVersion": "26.5.23O471",
                "userAgent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"
            ]) { _, new in new }
        }
        var payload = body
        payload["context"] = ["client": client]
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)
        if let identity {
            // Validate the exact cookie snapshot used to build this request.
            let cookies = try await verifiedCookies(for: identity)
            try Task.checkCancellation()
            guard isCurrent(identity) else { throw NativeStreamError.verification }
            try Self.authorize(&request, channel: identity.channel,
                               cookies: cookies.filter { CookieJar.matches($0, url: url) })
        }
        let (data, response) = try await load(request, step: player ? .player : .radio)
        guard let object = try? JSONSerialization.jsonObject(with: data) as? Object else { throw NativeStreamError.transient }
        // A slow second cookie check must not turn a refusal into a retry.
        try Self.checkAccess(object)
        if let identity {
            try await validate(identity)
            try Task.checkCancellation()
            await cookieJar.keep(from: response, for: url)
            try Task.checkCancellation()
        }
        return object
    }

    /// Both /player and /next can carry a refusal in an HTTP 200 response.
    /// Inspect only error fields, never titles or recommended video text.
    private static func checkAccess(_ object: Object) throws {
        let error = object["error"] as? Object
        for raw in [error?["code"], error?["status"]] {
            if let status = raw as? Int ?? Int(raw as? String ?? ""), [401, 403, 429].contains(status) {
                throw NativeStreamError.refused(status)
            }
        }
        switch error?["status"] as? String {
        case "UNAUTHENTICATED": throw NativeStreamError.refused(401)
        case "PERMISSION_DENIED": throw NativeStreamError.refused(403)
        case "RESOURCE_EXHAUSTED": throw NativeStreamError.refused(429)
        default: break
        }
        let status = object["playabilityStatus"] as? Object
        let code = status?["status"] as? String ?? ""
        guard error != nil || (status != nil && code != "OK") else { return }
        let reason = (status?["reason"] as? String ?? "").lowercased()
        let message = (error?["message"] as? String ?? "").lowercased()
        if reason.contains("not a bot") || message.contains("not a bot") { throw NativeStreamError.botCheck }
        // A rejected client is not an unavailable song. Skipping to the
        // next item would only repeat the refusal for the entire queue.
        if code == "UNPLAYABLE" || code == "ERROR" {
            if reason.contains("the page needs to be reloaded") || reason.contains("not available on this app") {
                throw NativeStreamError.clientRejected
            }
        }
        if code == "AGE_CHECK_REQUIRED" || code == "AGE_VERIFICATION_REQUIRED" ||
            reason.range(of: "(confirm|verify) your age|age[- ]restricted|inappropriate for some users",
                         options: .regularExpression) != nil { throw NativeStreamError.ageRestricted }
        if reason.range(of: "private|country|region|premium", options: .regularExpression) != nil {
            throw NativeStreamError.unavailable
        }
        if code == "LOGIN_REQUIRED" || (reason + " " + message).range(of: "sign in to confirm|verify it[’']s you",
                                                                    options: .regularExpression) != nil {
            throw NativeStreamError.verification
        }
    }

    /// Same account and brand channel as extension/lib/ytAuth.ts. Never
    /// downgrade a rejected authenticated request to anonymous playback.
    static func authorize(_ request: inout URLRequest, channel: String, cookies: [HTTPCookie]) throws {
        let origin = "https://www.youtube.com"
        let keys = ["SAPISID", "__Secure-3PAPISID", "__Secure-1PAPISID"]
        guard let url = request.url, url.scheme == "https", url.host == "www.youtube.com",
              url.port == nil, url.user == nil, url.password == nil, url.path.hasPrefix("/youtubei/v1/"),
              permitsChannel(channel, prefs: nil),
              let secret = keys.lazy.compactMap({ key in cookies.first(where: { $0.name == key && !$0.value.isEmpty })?.value }).first
        else { throw NativeStreamError.verification }
        let timestamp = Int(Date().timeIntervalSince1970)
        let hash = Insecure.SHA1.hash(data: Data("\(timestamp) \(secret) \(origin)".utf8))
        let digest = hash.map { String(format: "%02x", $0) }.joined()
        request.setValue(HTTPCookie.requestHeaderFields(with: cookies)["Cookie"], forHTTPHeaderField: "Cookie")
        request.setValue("SAPISIDHASH \(timestamp)_\(digest)", forHTTPHeaderField: "Authorization")
        request.setValue(String(channel.prefix(1)), forHTTPHeaderField: "X-Goog-AuthUser")
        let page = String(channel.dropFirst(2))
        request.setValue(page == "own" ? nil : page, forHTTPHeaderField: "X-Goog-PageId")
    }

    private func load(_ original: URLRequest, step: PlaybackDiagnostics.Lookup) async throws -> (Data, HTTPURLResponse) {
        try Task.checkCancellation()
        var request = original
        request.setValue(NetProxy.desktopUserAgent, forHTTPHeaderField: "User-Agent")
        let response: (Data, HTTPURLResponse)
        let start = ProcessInfo.processInfo.systemUptime
        do { response = try await fetch(request) }
        catch {
            try Task.checkCancellation()
            PlaybackDiagnostics.shared.lookupFailure(step, since: start, code: (error as NSError).code)
            throw NativeStreamError.transient // NSURL errors can include the signed URL.
        }
        try Task.checkCancellation()
        let status = response.1.statusCode
        if !(200..<300).contains(status) || response.0.count >= 8_000_000 || response.1.mimeType == "text/html" {
            PlaybackDiagnostics.shared.lookupFailure(step, since: start, status: status)
        }
        if [401, 403, 429].contains(status) { throw NativeStreamError.refused(status) }
        if [402, 410, 451].contains(status) { throw NativeStreamError.unavailable }
        if (300..<400).contains(status) { throw NativeStreamError.verification }
        guard (200..<300).contains(status), response.0.count < 8_000_000 else { throw NativeStreamError.transient }
        // None of the session, player or playlist requests expects an HTML
        // landing page. Never interpret a sign-in screen as missing media.
        if response.1.mimeType == "text/html" { throw NativeStreamError.verification }
        return response
    }
}

private final class StreamTransport: NSObject, URLSessionTaskDelegate {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 12
        return URLSession(configuration: config)
    }()

    static func load(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request, delegate: StreamTransport())
        guard let http = response as? HTTPURLResponse else { throw NativeStreamError.transient }
        return (data, http)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? {
        let from = task.originalRequest?.url?.absoluteString
        let to = request.url?.absoluteString
        return await MainActor.run {
            guard NativeAudioPlayer.mediaURL(from) != nil, NativeAudioPlayer.mediaURL(to) != nil else { return nil }
            return request
        }
    }
}
