import Foundation

/// Makes the page's cross-origin requests (web/ios-bridge/src/net.ts) with
/// URLSession, where any header can be set and CORS doesn't exist.
///
/// The page sends `bitchord://app/__bc/net?u=<url>` with its own headers plus
/// these instructions, which become the headers a page can't set:
/// - `X-Bc-Origin`, `X-Bc-Referer`: the value to send, or `-` for none;
/// - `X-Bc-Credentials: include`: attach the app's cookies for the URL and
///   keep the ones the answer sets (the extension's signed-in requests);
/// - `X-Bc-UA`: a User-Agent the code asked for;
/// - `X-Bc-Cookie`: a Cookie header a rule set (Spotify's `sp_dc`).
///
/// Cookies are the user's sign-ins, so `X-Bc-Credentials` and `X-Bc-Cookie`
/// count only with `X-Bc-Key`, the key this proxy was made with, which the
/// app gives to the bridge's content world alone. Any other request (the
/// page's world, whatever runs there) goes out without cookies, and not to
/// this device or its local network.
///
/// The answer is the remote one, with `X-Bc-Url` naming where it came from
/// after redirects.
final class NetProxy {
    /// What the requests look like by default: the desktop browser the web
    /// player was measured in (web/docs/youtube-playback.md). Discord's go out
    /// as the web view instead, which its gateway socket can't avoid
    /// (web/ios-bridge/src/shim.ts).
    static let desktopUserAgent =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"

    /// Headers WebKit adds for the app's own origin, or that only the proxy may decide.
    private static let droppedRequestHeaders: Set<String> = [
        "origin", "referer", "cookie", "user-agent", "host", "connection", "content-length", "accept-encoding",
        "x-bc-origin", "x-bc-referer", "x-bc-credentials", "x-bc-ua", "x-bc-cookie", "x-bc-key",
    ]

    /// Headers of the answer that are about the hop the proxy already made.
    private static let droppedResponseHeaders: Set<String> = [
        "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie",
        "access-control-allow-origin", "access-control-allow-credentials", "access-control-expose-headers",
        "strict-transport-security", "alt-svc", "content-security-policy",
    ]

    private let cookieJar: CookieJar
    private let key: String
    private let session: URLSession

    init(cookieJar: CookieJar, key: String) {
        self.cookieJar = cookieJar
        self.key = key
        let configuration = URLSessionConfiguration.ephemeral
        // Cookies are attached by hand, only to requests that ask for them.
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 600
        configuration.httpMaximumConnectionsPerHost = 8
        session = URLSession(configuration: configuration)
    }

    enum ProxyError: LocalizedError {
        case badTarget
        case localTarget
        case notHTTP

        var errorDescription: String? {
            switch self {
            case .badTarget: return "The proxy only fetches http and https URLs."
            case .localTarget: return "The page can't reach this device or its local network through the proxy."
            case .notHTTP: return "The answer wasn't HTTP."
            }
        }
    }

    func perform(_ incoming: URLRequest) async throws -> (HTTPURLResponse, Data) {
        guard let incomingURL = incoming.url,
              let raw = URLComponents(url: incomingURL, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "u" })?.value,
              let target = URL(string: raw),
              let scheme = target.scheme?.lowercased(), scheme == "https" || scheme == "http"
        else { throw ProxyError.badTarget }

        var request = URLRequest(url: target)
        request.httpMethod = incoming.httpMethod ?? "GET"
        request.httpBody = Self.body(of: incoming)
        request.httpShouldHandleCookies = false

        var origin: String?
        var referer: String?
        var credentials = false
        var userAgent: String?
        var cookie: String?
        var trusted = false
        for (name, value) in incoming.allHTTPHeaderFields ?? [:] {
            switch name.lowercased() {
            case "x-bc-origin": origin = value == "-" ? nil : value
            case "x-bc-referer": referer = value == "-" ? nil : value
            case "x-bc-credentials": credentials = value == "include"
            case "x-bc-ua": userAgent = value
            case "x-bc-cookie": cookie = value
            case "x-bc-key": trusted = Self.constantTimeEqual(value, key)
            default:
                if !Self.droppedRequestHeaders.contains(name.lowercased()) {
                    request.setValue(value, forHTTPHeaderField: name)
                }
            }
        }
        if !trusted {
            credentials = false
            cookie = nil
            if Self.isLocal(target) { throw ProxyError.localTarget }
        }
        if let origin { request.setValue(origin, forHTTPHeaderField: "Origin") }
        if let referer { request.setValue(referer, forHTTPHeaderField: "Referer") }
        request.setValue(userAgent ?? Self.desktopUserAgent, forHTTPHeaderField: "User-Agent")
        // A rule's Cookie replaces the browser's, as declarativeNetRequest's `set` does.
        if let cookie {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
        } else if credentials, let jar = await cookieJar.cookieHeader(for: target) {
            request.setValue(jar, forHTTPHeaderField: "Cookie")
        }

        let guardian = RedirectGuard(original: target, trusted: trusted, cookieJar: credentials ? cookieJar : nil, ruleCookie: cookie != nil)
        let (data, response) = try await session.data(for: request, delegate: guardian)
        guard let http = response as? HTTPURLResponse else { throw ProxyError.notHTTP }
        let finalURL = http.url ?? target
        if credentials { await cookieJar.keep(from: http, for: finalURL) }

        var headers: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
            let name = String(describing: key)
            if Self.droppedResponseHeaders.contains(name.lowercased()) { continue }
            headers[name] = String(describing: value)
        }
        headers["Content-Length"] = String(data.count)
        headers["X-Bc-Url"] = finalURL.absoluteString
        headers["Cache-Control"] = "no-store"
        let answer = HTTPURLResponse(url: incomingURL, statusCode: http.statusCode, httpVersion: "HTTP/1.1", headerFields: headers)!
        return (answer, data)
    }

    private static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        return zip(x, y).reduce(0) { $0 | ($1.0 ^ $1.1) } == 0
    }

    /// This device, or an address only its local network reaches (by name or
    /// literal; a public name that resolves to one isn't caught). Every hop of
    /// a redirect is asked too (RedirectGuard).
    static func isLocal(_ url: URL) -> Bool {
        guard let raw = url.host?.lowercased(), !raw.isEmpty else { return true }
        var host = raw.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        // "localhost." is localhost; "fe80::1%en0" is fe80::1 on an interface.
        while host.hasSuffix(".") { host.removeLast() }
        if let zone = host.firstIndex(of: "%") { host = String(host[..<zone]) }
        if host.isEmpty || host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local") { return true }
        // inet_aton, not inet_pton: it reads the short and numeric forms a
        // resolver also accepts (127.1, 0x7f000001, 2130706433).
        var v4 = in_addr()
        if inet_aton(host, &v4) == 1 {
            return isLocalIPv4(withUnsafeBytes(of: v4.s_addr) { Array($0) })
        }
        var v6 = in6_addr()
        if inet_pton(AF_INET6, host, &v6) == 1 {
            let b = withUnsafeBytes(of: v6) { Array($0) }
            if b[0..<15].allSatisfy({ $0 == 0 }) { return true } // :: and ::1
            if b[0] & 0xfe == 0xfc { return true } // fc00::/7, unique local
            if b[0] == 0xfe && b[1] & 0xc0 == 0x80 { return true } // fe80::/10, link local
            if b[0..<10].allSatisfy({ $0 == 0 }) && b[10] == 0xff && b[11] == 0xff { return isLocalIPv4(Array(b[12..<16])) }
            return false
        }
        return false
    }

    private static func isLocalIPv4(_ b: [UInt8]) -> Bool {
        switch (b[0], b[1]) {
        case (0, _), (10, _), (127, _), (169, 254), (192, 168): return true
        case (172, 16...31), (100, 64...127): return true
        default: return false
        }
    }

    /// The page's body. WebKit gives a scheme handler `httpBody` for an
    /// in-memory body (net.ts sends an ArrayBuffer), a stream otherwise.
    private static func body(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let size = 64 * 1024
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: size)
        defer { buffer.deallocate() }
        while stream.hasBytesAvailable {
            let read = stream.read(buffer, maxLength: size)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }
}

/// Follows redirects under the first request's rules, on every hop:
/// - http and https only, and a request without the proxy key never reaches
///   this device or its local network (NetProxy.isLocal);
/// - a signed-in request keeps the cookies each hop sets and sends each hop
///   the jar's cookies for it, as a browser would;
/// - a Cookie a rule set (Spotify's `sp_dc`) and Authorization go no further
///   than the origin (scheme, host, port) they were meant for.
/// A hop it won't follow ends the request with the redirect itself.
private final class RedirectGuard: NSObject, URLSessionTaskDelegate {
    private let original: URL
    private let trusted: Bool
    private let cookieJar: CookieJar?
    private let ruleCookie: Bool

    init(original: URL, trusted: Bool, cookieJar: CookieJar?, ruleCookie: Bool) {
        self.original = original
        self.trusted = trusted
        self.cookieJar = cookieJar
        self.ruleCookie = ruleCookie
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let target = request.url, let scheme = target.scheme?.lowercased(), scheme == "https" || scheme == "http"
        else { return completionHandler(nil) }
        if !trusted && NetProxy.isLocal(target) { return completionHandler(nil) }

        var next = request
        let sameOrigin = Self.origin(of: target) == Self.origin(of: original)
        if !sameOrigin { next.setValue(nil, forHTTPHeaderField: "Authorization") }
        if ruleCookie {
            if !sameOrigin { next.setValue(nil, forHTTPHeaderField: "Cookie") }
            return completionHandler(next)
        }
        guard let cookieJar else {
            next.setValue(nil, forHTTPHeaderField: "Cookie")
            return completionHandler(next)
        }
        let hop = response.url ?? task.currentRequest?.url ?? original
        let base = next
        Task {
            await cookieJar.keep(from: response, for: hop)
            let header = await cookieJar.cookieHeader(for: target)
            var redirect = base
            redirect.setValue(header, forHTTPHeaderField: "Cookie")
            completionHandler(redirect)
        }
    }

    private static func origin(of url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? ""
        let port = url.port ?? (scheme == "https" ? 443 : scheme == "http" ? 80 : -1)
        return "\(scheme)://\(url.host?.lowercased() ?? ""):\(port)"
    }
}
