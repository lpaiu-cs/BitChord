import AVFoundation
import UIKit

/// WebKit may suspend the page while the app is playing. AVPlayer owns the
/// stream, clock and controls throughout playback, including while buffering.
/// Each deck owns an ordered queue, an in-flight selection and at most one
/// prepared successor. WebKit can reconnect without starting another stream.
@MainActor
final class NativeAudioPlayer {
    /// An explicit web selection creates a deck ID. The monotonic sequence
    /// distinguishes native transitions within that deck, including repeats.
    @MainActor private final class Track {
        let id: String
        var player = AVQueuePlayer()
        var item: AVPlayerItem? { player.currentItem }
        var queue: NativeQueue?
        var entryId = ""
        var sequence = 0
        var reason = ""
        var dropped: [String] = []
        var priorUserIds: [String] = []
        var previousEntryId: String?
        var appended: [NativeQueueEntry] = []
        // The page can miss the last song, a manual skip, or a track which
        // disappears from the queue before the page returns.
        var played: [NativeQueueEntry] = []
        var heardSequence: Int?
        var nextProfile: String?
        var nextIdentity: NativeStreamResolver.Identity?
        var nextHasAccount = false
        // Capture ownership once per actual start. Pause, sync and reattach
        // must never create another occurrence after a listener deletes it.
        func rememberPlaying() {
            guard heardSequence != sequence, let entry = queue?.current else { return }
            if historyProfile != nextProfile { played.removeAll() }
            historyProfile = nextProfile
            heardSequence = sequence
            if played.last?.id != entry.id { played.append(entry) }
            if played.count > 100 { played.removeFirst() }
        }
        var failures: Set<String> = []
        var lookup: Task<Void, Never>?
        var ahead: Preparation?
        // Revisiting a row or discarding a prefetch must not retry a refusal.
        // A new explicit load creates a new Track, so a manual retry is possible.
        var denials: [String: (videoId: String, error: NativeStreamError)] = [:]
        var radio: Task<Void, Never>?
        var radioSeed: String?
        // A refusal stops automatic recommendations for this queue, including
        // transitions between the page and native background playback.
        var radioDenied = false
        var radioRevision = 0
        var pendingEndRoute: Int?
        var stall = BufferProgress()
        var rescue: Task<Void, Never>?
        var bufferedAhead: Double { item?.ahead(at: player.currentTime()) ?? 0 }
        var loadedEnd: Double { item?.loadedTimeRanges.map { $0.timeRangeValue.end.seconds }.filter(\.isFinite).max() ?? 0 }

        func resetBufferWatch() {
            rescue?.cancel()
            rescue = nil
            stall = BufferProgress()
        }

        var historyProfile: String?
        var errorWhilePlaying = false
        enum NetworkWait { case initial, recovery }
        var networkWait: NetworkWait?
        var awaitingNetwork: Bool { networkWait != nil }
        var sourceError: NativeStreamError?
        var errorMessage: String?
        var hasAccount = false
        var identity: NativeStreamResolver.Identity?
        var channelId: String?
        // Earliest sequence known by the connected document. Old commands
        // from a discarded document must not affect its replacement.
        var pageStartSequence = 0
        var format = "file"
        var retries: [TimeInterval] = []
        func beginRetry() -> Bool {
            let now = ProcessInfo.processInfo.systemUptime
            retries.removeAll { now - $0 > 90 }
            guard retries.count < 2 else { return false }
            retries.append(now)
            return true
        }
        var resumedPausedState = false
        var observations: [NSKeyValueObservation] = []
        var notifications: [NSObjectProtocol] = []
        var clock: Any?
        var deadline: Timer?
        var videoId = ""
        var client = ""
        var signed = false
        var title = "BitChord"
        var artist = ""
        var artwork: String?
        var knownDuration = 0.0
        var position: Double
        var lastClock = 0.0
        var wantsPlay: Bool
        var ready = false
        var sessionPrepared = false
        var seeking = false
        var seekSerial = 0
        var revision = 0
        var state = "waiting"
        var heldAhead = false
        var started = false
        // Keep the decision on the ended item for a page reattaching later.
        var stoppedForSleep = false
        var endedRouteRevision: Int?
        init(id: String, position: Double, autoplay: Bool) {
            self.id = id
            self.position = position
            self.wantsPlay = autoplay
            // Check sleep, route and the latest edited order at the boundary.
            // AVQueuePlayer can still prepare the following item while playing.
            player.actionAtItemEnd = .pause
        }

        func unobserve() {
            resetBufferWatch()
            deadline?.invalidate()
            observations.forEach { $0.invalidate() }
            observations.removeAll()
            notifications.forEach(NotificationCenter.default.removeObserver)
            notifications.removeAll()
            if let clock { player.removeTimeObserver(clock) }
            clock = nil
            seeking = false
            seekSerial += 1
            ready = false
        }

        var duration: Double {
            guard ready || lookup == nil else { return knownDuration }
            let sec = item?.duration.seconds ?? 0
            // AVFoundation may report double the duration for a plain AAC file.
            guard sec.isFinite, sec > 0 else { return knownDuration }
            return knownDuration > 0 ? min(knownDuration, sec) : sec
        }

        var refusalStatus: Int? {
            if case let .refused(status) = sourceError { return status }
            return item?.refusalStatus
        }

        func sample() {
            guard ready, !seeking else { return }
            let sec = player.currentTime().seconds
            if sec.isFinite, sec >= 0 { position = sec }
        }

        deinit {
            lookup?.cancel()
            rescue?.cancel()
            radio?.cancel()
            ahead?.task.cancel()
            deadline?.invalidate()
            observations.forEach { $0.invalidate() }
            notifications.forEach(NotificationCenter.default.removeObserver)
            if let clock { player.removeTimeObserver(clock) }
            player.pause()
        }
    }

    typealias Resolver = @MainActor (String, Bool) async throws -> URL
    typealias Radio = @MainActor (String, NativeStreamResolver.Identity?) async throws -> [[String: Any]]
    private let radio: Radio?
    private typealias Source = (media: NativeStreamSource, signed: Bool)

    /// Retain the task even if the song ends before the request completes.
    /// The next selection consumes its answer, including a refusal, exactly once.
    private final class Preparation {
        let entry: NativeQueueEntry
        let task: Task<Source, Error>
        var item: AVPlayerItem?
        init(_ entry: NativeQueueEntry, task: Task<Source, Error>) {
            self.entry = entry
            self.task = task
        }
    }

    private let resolver: NativeStreamResolver?
    private let resolve: Resolver?
    private let hold: BackgroundHold
    private let emit: ([String: Any]) -> Void
    private let makeItem: (URL) -> AVPlayerItem
    private let activateSession: () throws -> Void
    private var networkAvailable = true
    private var metered = false
    private var active: Track?
    // Version switching prepares one paused deck while the first still plays.
    private var spare: Track?
    private var interruptionID: String?
    private var detachedID: String?
    private var routeGeneration = 0
    var routeRevision: Int {
        // A new selection can arrive before a delayed alarm on wake.
        expireSleepTimer()
        return routeGeneration
    }
    private var sleepDeadline: Date?
    private var sleepAlarm: Timer?
    private var sleepAfterTrack = false
    private let center: NotificationCenter
    private var observers: [NSObjectProtocol] = []
    private lazy var controls = NativeNowPlaying { [weak self] in self?.remote($0, $1) ?? false }

    init(hold: BackgroundHold, center: NotificationCenter = .default, makeItem: @escaping (URL) -> AVPlayerItem = { AVPlayerItem(url: $0) },
         resolve: Resolver? = nil, radio: Radio? = nil, resolver: NativeStreamResolver? = nil,
         activateSession: @escaping () throws -> Void = {
             let session = AVAudioSession.sharedInstance()
             if session.category != .playback { try session.setCategory(.playback, mode: .default) }
             try session.setActive(true)
         },
         emit: @escaping ([String: Any]) -> Void) {
        self.activateSession = activateSession
        self.resolve = resolve
        self.resolver = resolver
        if let resolver {
            self.radio = { try await resolver.radio(videoId: $0, identity: $1) }
        } else {
            self.radio = radio
        }
        self.hold = hold
        self.makeItem = makeItem
        self.emit = emit
        self.center = center
        resolver?.identityDidChange = { [weak self] in
            guard let self else { return }
            for track in [self.active, self.spare].compactMap({ $0 }) where track.identity != nil || track.nextIdentity != nil || track.signed {
                track.nextIdentity = nil
                track.nextProfile = nil
                track.nextHasAccount = true
                track.radioSeed = nil
                self.discardAhead(track)
                track.rescue?.cancel()
                track.radio?.cancel()
                track.radio = nil
                // An already prepared, paused item won't pass through
                // selectSource's identity check again on its first Play.
                if track.signed, !track.started, track.item != nil {
                    track.unobserve()
                    track.player.removeAllItems()
                    track.sourceError = .verification
                    self.fail(track)
                    if track === self.spare { self.spare = nil }
                }
                self.completePendingEnd(track)
            }
        }
        for name in [AVAudioSession.interruptionNotification, AVAudioSession.routeChangeNotification,
                     AVAudioSession.mediaServicesWereResetNotification, UIApplication.didEnterBackgroundNotification,
                     UIApplication.willResignActiveNotification, UIApplication.significantTimeChangeNotification] {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated { self?.sessionChanged(note) }
            })
        }
    }

    deinit {
        sleepAlarm?.invalidate()
        observers.forEach(center.removeObserver)
    }

    // The WebKit process can be suspended or replaced while AVPlayer keeps
    // playing. One timer belongs to this listening session, across URL
    // refreshes and deck changes. A fresh app launch has no active timer.
    func sleepTimer(_ params: [String: Any] = [:]) throws -> [String: Any] {
        if !params.isEmpty {
            guard let afterTrack = params["afterTrack"] as? Bool,
                  params["endsAt"] is NSNull || params["endsAt"] is Double else { throw BridgeError.badParams("sleepTimer") }
            let milliseconds = params["endsAt"] as? Double
            if let milliseconds {
                guard !afterTrack, milliseconds.isFinite, milliseconds > 0,
                      milliseconds <= Date().addingTimeInterval(240 * 60).timeIntervalSince1970 * 1000
                else { throw BridgeError.badParams("sleepTimer") }
            }
            clearSleepTimer()
            sleepAfterTrack = afterTrack
            if let milliseconds {
                sleepDeadline = Date(timeIntervalSince1970: milliseconds / 1000)
                scheduleSleepAlarm()
            }
        }
        expireSleepTimer()
        let milliseconds = sleepDeadline.map { ($0.timeIntervalSince1970 * 1000).rounded() }
        return ["afterTrack": sleepAfterTrack, "endsAt": milliseconds as Any? ?? NSNull()]
    }

    private func scheduleSleepAlarm() {
        sleepAlarm?.invalidate()
        guard let sleepDeadline else { return }
        let alarm = Timer(fire: sleepDeadline, interval: 0, repeats: false) { [weak self] alarm in
            MainActor.assumeIsolated {
                guard let self, self.sleepAlarm === alarm else { return }
                self.expireSleepTimer()
                // The wall clock may have moved backwards.
                if self.sleepDeadline != nil { self.scheduleSleepAlarm() }
            }
        }
        sleepAlarm = alarm
        RunLoop.main.add(alarm, forMode: .common)
    }

    private func clearSleepTimer() {
        sleepAlarm?.invalidate()
        sleepAlarm = nil
        sleepDeadline = nil
        sleepAfterTrack = false
    }

    private func expireSleepTimer() {
        guard let sleepDeadline, sleepDeadline <= Date() else { return }
        clearSleepTimer()
        // A URL selected before the deadline can arrive after it. As on
        // headphone removal, only a new play request can start that load.
        routeGeneration += 1
        interruptionID = nil
        if let active {
            if active.state == "ended" { active.stoppedForSleep = true }
            pause(active)
        }
    }

    func pageTerminated() {
        guard let track = active, (track.started || track.queue != nil), !track.videoId.isEmpty else { return resetDecks() }
        spare = nil
        detachedID = track.id
        trace("webDetached", track)
        updateControls(track)
        refillRadio(track)
    }

    func detachedAudio() -> [String: Any]? {
        expireSleepTimer()
        guard let track = active, track.id == detachedID else { return nil }
        track.sample()
        var data = snapshot(track)
        data["channelId"] = track.channelId
        data["hasAccount"] = track.hasAccount
        data["historyProfile"] = track.historyProfile
        data["heardCurrent"] = track.heardSequence == track.sequence
        data["entries"] = track.queue?.entries.map(\.payload)
        data["playedEntryIds"] = track.played.map(\.id)
        if !track.played.isEmpty {
            let live = Set(track.queue?.entries.map(\.id) ?? [])
            data["playedEntries"] = track.played.filter { !live.contains($0.id) }.map(\.payload)
        }
        data["repeat"] = track.queue?.mode
        data["autoplay"] = track.queue?.autoplay
        return data
    }

    func reset() {
        clearSleepTimer()
        resetDecks()
    }

    private func resetDecks() {
        detachedID = nil
        active = nil
        spare = nil
        interruptionID = nil
        hold.release()
        controls.reset()
    }

    func sync() {
        expireSleepTimer()
        guard let track = active else { return }
        track.sample()
        if track.sequence > 0 || !track.appended.isEmpty { send(track, "transition") }
        if track.ready && track.wantsPlay && track.state == "waiting" && track.player.timeControlStatus == .playing {
            updateState(track)
        } else {
            send(track, track.state)
        }
        if track.state == "error" && !track.wantsPlay && !canResolve(track) { send(track, "pause") }
    }

    /// The unprivileged page bridge accepts only the same HTTPS media hosts
    /// as iosAudio.ts. A URL never appears in a playback event or error.
    static func mediaURL(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw), url.scheme == "https",
              url.user == nil, url.password == nil, url.port == nil,
              let host = url.host?.lowercased(), host.hasSuffix(".googlevideo.com"),
              !host.hasPrefix("."), !host.contains(".."),
              host.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 46 })
        else { return nil }
        return url
    }

    @discardableResult
    func handle(_ params: [String: Any]) throws -> Any {
        let invalid = NSError(domain: "BitChord.Audio", code: 1,
                              userInfo: [NSLocalizedDescriptionKey: "Invalid audio command."])
        guard let action = params["action"] as? String, let id = params["id"] as? String,
              !id.isEmpty, id.utf8.count <= 256 else { throw invalid }
        expireSleepTimer()
        if action == "load" {
            let videoId = params["videoId"] as? String ?? ""
            let url = Self.mediaURL(params["url"] as? String)
            guard url != nil || (params["url"] == nil && NativeQueueEntry.validVideo(videoId) &&
                (resolver != nil || resolve != nil)) else { throw invalid }
            let position = params["position"] as? Double ?? 0
            guard position.isFinite, position >= 0 else { throw invalid }
            // Headphones may have been removed between selecting the song
            // and receiving its URL, when there was no player to pause.
            let routeUnchanged = (params["routeRevision"] as? Int ?? routeGeneration) == routeGeneration
            let autoplay = routeUnchanged && params["autoplay"] as? Bool == true
            let track = Track(id: id, position: position, autoplay: autoplay)
            if detachedID != nil { resetDecks() }
            track.videoId = videoId
            track.entryId = params["entryId"] as? String ?? ""
            track.channelId = params["channelId"] as? String
            track.hasAccount = params["hasAccount"] as? Bool == true
            track.historyProfile = params["historyProfile"] as? String
            // History can be disabled or still loading during an auth refresh.
            // The account binding comes from the isolated bridge, never a slot alone.
            track.identity = resolver?.identity(channel: track.channelId, profile: params["playbackProfile"] as? String)
            track.nextProfile = track.historyProfile
            track.nextIdentity = track.identity
            track.nextHasAccount = track.hasAccount
            track.client = params["client"] as? String ?? ""
            track.signed = params["signed"] as? Bool ?? false
            metadata(track, params)
            if active == nil || track.wantsPlay || active?.id == id {
                active = track
                spare = nil
                interruptionID = nil
                trace("load", track)
                if track.wantsPlay { hold.hold(seconds: 25) }
            } else {
                spare = track
            }
            if let url {
                track.format = url.absoluteString.contains("m3u8") ? "HLS AAC" : "file"
                track.player.replaceCurrentItem(with: makeItem(url))
                observe(track)
            } else {
                selectSource(track)
            }
            return NSNull()
        }
        guard let track = active?.id == id ? active : spare, track.id == id else { return NSNull() }
        if let sequence = params["sequence"] as? Int, sequence != track.sequence,
           action != "stop", action != "attach" {
            // Next and pause can be tapped before the transition event
            // reaches the UI. Only a newer pause from that live page wins.
            guard action == "pause", detachedID == nil,
                  sequence >= track.pageStartSequence, sequence < track.sequence,
                  params["revision"] is Int else { return NSNull() }
        }
        if (action == "play" || action == "pause"), let revision = params["revision"] as? Int {
            guard revision > track.revision else { return NSNull() }
            track.revision = revision
        }
        switch action {
        case "queue":
            guard let queue = NativeQueue(params, videoId: track.videoId),
                  track.entryId.isEmpty || queue.current.id == track.entryId else { return NSNull() }
            // Only a successful manual station starts a new revision.
            // A delayed queue edit must not undo the new station or its verdict.
            let radioRevision = params["radioRevision"] as? Int ?? 0
            guard radioRevision >= track.radioRevision else { return NSNull() }
            if radioRevision > track.radioRevision {
                track.radioRevision = radioRevision
                track.radioDenied = false
                track.radio?.cancel()
                track.radio = nil
                track.radioSeed = nil
                track.appended.removeAll()
            }
            track.entryId = queue.current.id
            track.queue = queue
            if !track.denials.isEmpty {
                track.denials = track.denials.filter { id, denial in
                    queue.entries.contains { $0.id == id && $0.videoId == denial.videoId }
                }
            }
            // A live document may miss multiple transitions. Keep removals
            // until it sends back an order that no longer contains those IDs.
            if !track.dropped.isEmpty {
                let live = Set(queue.entries.map(\.id))
                track.dropped.removeAll { !live.contains($0) }
            }
            if track.state == "playing" {
                let removed = track.queue?.consumePlayedUserEntries() ?? []
                track.dropped += removed.filter { !track.dropped.contains($0) }
            }
            if params["radioDenied"] as? Bool == true { track.radioDenied = true }
            let allowRadio = queue.allowRadio && !track.radioDenied
            if !allowRadio {
                track.appended.removeAll()
                track.radio?.cancel()
                track.radio = nil
                track.radioSeed = nil
            } else if let last = track.appended.last, queue.entries.contains(where: { $0.id == last.id }) {
                track.appended.removeAll()
            }
            if track.pendingEndRoute != nil && (!allowRadio || queue.upcoming > 0) {
                completePendingEnd(track)
            } else {
                updateControls(track)
                prepareNext(track)
                refillRadio(track)
            }
        case "next", "previous":
            // Commands already in flight when a route disappears or a
            // sleep deadline fires must not restart playback on the speaker.
            guard track === active, detachedID == nil else { return NSNull() }
            guard (params["routeRevision"] as? Int ?? 0) == routeGeneration else {
                send(track, "restart")
                sync()
                return NSNull()
            }
            if !remote(action, nil) { send(track, "restart") }
        case "heard":
            guard detachedID == nil, track.heardSequence == track.sequence,
                  params["entryId"] as? String == track.entryId else { return NSNull() }
            track.played.removeAll()
        case "profile":
            // Only a separately confirmed identity can authorize future
            // signed lookups. Never rebind a URL renewal to a new account.
            guard detachedID == nil, let profile = params["profile"] as? String else { return NSNull() }
            let guest = profile == "anonymous"
            let identity = guest ? nil : resolver?.currentIdentity
            if let resolver, !guest, identity?.profile != profile || !resolver.isCurrent(identity) { return NSNull() }
            guard track.nextProfile != profile || track.nextIdentity != identity else { return NSNull() }
            track.nextProfile = profile
            track.nextIdentity = identity
            track.nextHasAccount = !guest
            discardAhead(track)
            track.radio?.cancel()
            track.radio = nil
            track.radioSeed = nil
            completePendingEnd(track)
            prepareNext(track)
            refillRadio(track)
        case "attach":
            if track === active, detachedID == id {
                // Capture any selections made while the page was loading its
                // playback engine. The reply and handoff share one actor turn.
                let latest = detachedAudio()
                track.pageStartSequence = track.sequence
                detachedID = nil
                track.played.removeAll()
                track.dropped.removeAll()
                track.appended.removeAll()
                trace("webAttached", track)
                updateControls(track)
                sync()
                return latest as Any? ?? NSNull()
            }
        case "metadata":
            metadata(track, params)
            if track === active, track.ready { publish(track) }
        case "play":
            // Only repeat-one supplies a route. Check it and rewind in the
            // same command, since WebKit may receive an old end after unplug.
            if let route = params["routeRevision"] as? Int {
                guard track === active else { return NSNull() }
                guard track.state == "ended" else {
                    // The listener may already have used Control Center.
                    sync()
                    return NSNull()
                }
                guard route == track.endedRouteRevision, route == routeGeneration, !track.stoppedForSleep else {
                    seek(track, 0)
                    pause(track)
                    return NSNull()
                }
            }
            if track.state == "error" {
                if track === active, canResolve(track), track.refusalStatus == nil,
                   track.sourceError == nil || track.sourceError == .transient {
                    track.wantsPlay = true
                    track.retries.removeAll()
                    selectSource(track)
                    return NSNull()
                }
                if canResolve(track) {
                    send(track, "error")
                    return NSNull()
                }
                // Only change the intent for the replacement URL. Never
                // restart a failed item or claim that audio has resumed.
                if track === active {
                    track.wantsPlay = true
                    interruptionID = nil
                    send(track, "resume")
                }
                return NSNull()
            }
            if track === spare {
                active = track
                spare = nil
            }
            interruptionID = nil
            track.wantsPlay = true
            if track.awaitingNetwork { selectSource(track) }
            else if track.state == "ended" { seek(track, 0) }
            else if track.ready && !track.seeking { play(track) }
        case "pause":
            pause(track)
        case "seek":
            guard track.state != "error" else { return NSNull() }
            guard let seconds = params["position"] as? Double, seconds.isFinite else { throw invalid }
            seek(track, max(0, seconds))
        case "stop":
            if detachedID == id { detachedID = nil }
            if track === spare { spare = nil }
            else {
                active = spare
                spare = nil
                interruptionID = nil
                if let active { publish(active) } else { controls.reset() }
            }
        default: throw invalid
        }
        return NSNull()
    }

    private func metadata(_ track: Track, _ params: [String: Any]) {
        if let title = params["title"] as? String, !title.isEmpty { track.title = title }
        if let artist = params["artist"] as? String, !artist.isEmpty { track.artist = artist }
        if let artwork = params["artwork"] as? String { track.artwork = artwork }
        if let duration = params["duration"] as? Double, duration.isFinite, duration > 0 { track.knownDuration = duration }
    }

    private func observe(_ track: Track) {
        guard let item = track.item else { return }
        track.observations = [
            item.observe(\.status, options: [.initial, .new]) { [weak self, weak track, weak item] _, _ in
                Task { @MainActor in
                    guard let self, let track, let item, track.item === item, track.state != "error" else { return }
                    if item.status == .failed { self.fail(track) }
                    else if item.status == .readyToPlay && !track.ready && !track.seeking {
                        if track.position > 0 { self.seek(track, track.position) }
                        else { self.prepared(track) }
                    }
                }
            },
            track.player.observe(\.timeControlStatus, options: [.new]) { [weak self, weak track] _, _ in
                Task { @MainActor in
                    guard let self, let track else { return }
                    self.updateState(track)
                }
            },
        ]
        for name in [AVPlayerItem.didPlayToEndTimeNotification, AVPlayerItem.failedToPlayToEndTimeNotification,
                     AVPlayerItem.playbackStalledNotification] {
            track.notifications.append(NotificationCenter.default.addObserver(forName: name, object: item, queue: .main) { [weak self, weak track, weak item] _ in
                guard let self, let track else { return }
                MainActor.assumeIsolated {
                    guard let item, track.item === item else { return }
                    if name == AVPlayerItem.playbackStalledNotification { self.trace("stalled", track) }
                    else if name == AVPlayerItem.didPlayToEndTimeNotification { self.finish(track) }
                    else { self.fail(track) }
                }
            })
        }
        track.clock = track.player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 2), queue: .main) { [weak self, weak track] _ in
            MainActor.assumeIsolated {
                guard let self, let track, track === self.active, track.state == "playing", !track.seeking, track.wantsPlay else { return }
                track.sample()
                if track.knownDuration > 0, track.position > track.knownDuration + 5 { return self.finish(track) }
                let left = track.duration - track.position
                if track.ahead == nil && left > 0 && left <= 120 { self.prepareNext(track) }
                if !track.heldAhead && left > 0 && left <= 12 {
                    track.heldAhead = true
                    self.hold.hold(seconds: 25)
                }
                // The web queue persists its place every five seconds.
                // While hidden, send just enough samples for that save.
                if self.detachedID == nil && (UIApplication.shared.applicationState != .background ||
                    abs(track.position - track.lastClock) >= 4.9) {
                    track.lastClock = track.position
                    self.send(track, "time")
                }
            }
        }
        watch(track)
    }

    private func prepared(_ track: Track) {
        track.ready = true
        track.state = track.wantsPlay ? "waiting" : "pause"
        track.sample()
        send(track, "ready")
        if track.wantsPlay { play(track) }
        else { track.deadline?.invalidate() }
    }

    private func play(_ track: Track, retrySession: Bool = true) {
        expireSleepTimer()
        guard track === active, track.wantsPlay, track.state != "error" else { return }
        do {
            if !track.sessionPrepared { try activateSession() }
            track.sessionPrepared = false
        } catch {
            trace("sessionFailed", track, code: (error as NSError).code)
            // A route handoff can briefly refuse audio focus. Keep the
            // ready item and retry activation once, with no network work.
            if retrySession, track.ready, !track.started {
                track.state = "waiting"
                track.deadline?.invalidate()
                track.deadline = Timer.scheduledTimer(withTimeInterval: 0.45, repeats: false) { [weak self, weak track] timer in
                    MainActor.assumeIsolated {
                        guard let self, let track, track.deadline === timer, track.ready,
                              !track.seeking, track.state == "waiting" else { return }
                        track.deadline = nil
                        self.play(track, retrySession: false)
                    }
                }
                send(track, "waiting")
                return
            }
            fail(track, message: "The iOS audio session could not start.")
            return
        }
        track.player.play()
        updateState(track)
    }

    private func updateState(_ track: Track) {
        guard track === active, track.wantsPlay, track.ready, !track.seeking, track.pendingEndRoute == nil, !track.awaitingNetwork, track.state != "error" else { return }
        let state = track.player.timeControlStatus == .playing ? "playing" : "waiting"
        guard track.state != state else {
            if state == "waiting", track.deadline?.isValid != true { watch(track) }
            return
        }
        track.state = state
        track.sample()
        if state == "playing" {
            track.started = true
            track.sourceError = nil
            track.resetBufferWatch()
            track.rememberPlaying()
            track.dropped += track.queue?.consumePlayedUserEntries() ?? []
            track.failures.removeAll()
            track.resumedPausedState = false
            hold.release()
            track.heldAhead = false
            track.deadline?.invalidate()
        } else {
            hold.hold(seconds: 25)
            _ = track.stall.isStuck(position: track.position, loadedEnd: track.loadedEnd,
                                    now: ProcessInfo.processInfo.systemUptime)
            watch(track)
        }
        send(track, state)
        if state == "playing" {
            prepareNext(track)
            refillRadio(track)
        }
    }

    private func pause(_ track: Track) {
        if track.awaitingNetwork { track.deadline?.invalidate() }
        track.pendingEndRoute = nil
        track.resetBufferWatch()
        track.errorWhilePlaying = false
        track.sessionPrepared = false
        track.wantsPlay = false
        track.player.pause()
        if track === active {
            interruptionID = nil
            hold.release()
        }
        guard track.state != "ended" else { return }
        // Keep a failed item terminal. A pause during URL refresh still
        // applies to its replacement, including when headphones disconnect.
        if track.state != "error" {
            track.state = "pause"
            if track.ready && !track.seeking { track.deadline?.invalidate() }
            track.sample()
        }
        send(track, "pause")
    }

    private func seek(_ track: Track, _ seconds: Double) {
        track.pendingEndRoute = nil
        track.resetBufferWatch()
        track.position = track.duration > 0 ? min(seconds, track.duration) : seconds
        guard track.lookup == nil, track.item?.status == .readyToPlay, track.state != "error" else { return }
        if track.state == "ended" {
            track.stoppedForSleep = false
            track.endedRouteRevision = nil
            track.state = track.wantsPlay ? "waiting" : "pause"
        }
        track.heldAhead = false
        track.seeking = true
        track.seekSerial += 1
        let serial = track.seekSerial
        let target = CMTime(seconds: track.position, preferredTimescale: 600)
        watch(track)
        track.player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak track] finished in
            Task { @MainActor in
                guard let self, let track, serial == track.seekSerial, track.state != "error" else { return }
                track.seeking = false
                guard finished else { return self.fail(track) }
                if !track.ready { return self.prepared(track) }
                track.sample()
                track.state = track.wantsPlay ? "waiting" : "pause"
                self.send(track, "seeked")
                if track.wantsPlay { self.play(track) }
                else { track.deadline?.invalidate() }
            }
        }
    }

    /// Never turn a buffering, recoverable HLS item into an explicit pause.
    /// A failed item, an unfinished initial load or seek, and an unexpected
    /// paused state need different treatment from AVPlayer's automatic wait.
    private func watch(_ track: Track) {
        track.deadline?.invalidate()
        track.deadline = Timer.scheduledTimer(withTimeInterval: 12, repeats: false) { [weak self, weak track] timer in
            MainActor.assumeIsolated {
                guard let self, let track, track.deadline === timer else { return }
                track.deadline = nil
                if track.ready, !track.seeking, track.wantsPlay, track.item?.status == .readyToPlay,
                   track.refusalStatus == nil {
                    switch track.player.timeControlStatus {
                    case .playing:
                        self.updateState(track)
                        return
                    case .waitingToPlayAtSpecifiedRate where track.started:
                        track.sample()
                        self.trace("buffering", track)
                        let end = track.loadedEnd
                        let now = ProcessInfo.processInfo.systemUptime
                        if !track.stall.isStuck(position: track.position, loadedEnd: end, now: now) {
                            if track.stall.isStuck(position: track.position, loadedEnd: end, now: now, after: 12) {
                                self.prepareRecovery(track)
                            }
                            self.watch(track)
                            return
                        }
                        // Only a full minute without new audio or clock
                        // progress can force replacement of the old item.
                    case .paused where !track.resumedPausedState:
                        track.resumedPausedState = true
                        self.play(track)
                        return
                    default: break
                    }
                }
                self.fail(track)
            }
        }
    }

    private func finish(_ track: Track) {
        guard track === active, track.wantsPlay, !track.seeking, track.state != "ended", track.state != "error" else { return }
        track.endedRouteRevision = routeGeneration
        if sleepAfterTrack || (sleepDeadline.map { $0 <= Date() } ?? false) {
            track.stoppedForSleep = true
            clearSleepTimer()
            routeGeneration += 1
        }
        track.sample()
        if !track.stoppedForSleep {
            if advance(track, reason: "ended") { return }
            // A short song can end before the mix request completes.
            // Keep this intent only for the current item and route.
            if track.radio != nil, track.queue?.allowRadio == true {
                guard track.pendingEndRoute == nil else { return }
                track.pendingEndRoute = routeGeneration
                track.state = "waiting"
                hold.hold(seconds: 20)
                track.deadline?.invalidate()
                track.deadline = Timer.scheduledTimer(withTimeInterval: 15, repeats: false) { [weak self, weak track] timer in
                    MainActor.assumeIsolated {
                        guard let self, let track, track.deadline === timer else { return }
                        track.radio?.cancel()
                        track.radio = nil
                        self.completePendingEnd(track)
                    }
                }
                send(track, "waiting")
                return
            }
        }
        track.wantsPlay = false
        track.player.pause()
        track.state = "ended"
        track.deadline?.invalidate()
        hold.hold(seconds: 25)
        send(track, "ended")
    }

    private func completePendingEnd(_ track: Track) {
        guard let route = track.pendingEndRoute else { return }
        track.pendingEndRoute = nil
        track.deadline?.invalidate()
        guard route == routeGeneration, track === active, track.wantsPlay else { return }
        finish(track)
    }

    private func waitForNetwork(_ track: Track, _ reason: Track.NetworkWait) {
        track.networkWait = reason
        track.state = "waiting"
        track.deadline?.invalidate()
        track.deadline = Timer.scheduledTimer(withTimeInterval: 30, repeats: false) { [weak self, weak track] timer in
            MainActor.assumeIsolated {
                guard let self, let track, track.deadline === timer, track.awaitingNetwork else { return }
                self.fail(track, networkWaitExpired: true)
            }
        }
        hold.hold(seconds: 30)
        send(track, "waiting")
    }

    private func fail(_ track: Track, message: String? = nil, networkWaitExpired: Bool = false) {
        guard track.state != "error", track.state != "ended" else { return }
        // The status observer and the end notification can describe the
        // same failed item. Only the original timer may end an offline wait.
        if track.awaitingNetwork && !networkAvailable && !networkWaitExpired && message == nil &&
            track.refusalStatus == nil && (track.sourceError == nil || track.sourceError == .transient) { return }
        track.sample()
        trace("failed", track)
        track.rescue?.cancel()
        track.deadline?.invalidate()
        // The media host can refuse a URL even after a successful lookup.
        if let status = track.refusalStatus, !track.entryId.isEmpty {
            track.denials[track.entryId] = (track.videoId, .refused(status))
        }
        if message == nil, track.refusalStatus == nil, canResolve(track), track.wantsPlay,
           track === active, track.sourceError == nil || track.sourceError == .transient {
            if !networkAvailable, !track.awaitingNetwork {
                waitForNetwork(track, .recovery)
                return
            }
            if networkAvailable, track.beginRetry() {
                selectSource(track, delay: track.retries.count == 1 ? 0.4 : 1.5)
                return
            }
        }
        let noPage = detachedID == track.id || UIApplication.shared.applicationState == .background
        if track.sourceError == .unavailable || (track.sourceError == .unsupportedFormat && noPage),
           track.reason == "ended" || track.reason == "skip",
           track.wantsPlay, track === active {
            track.failures.insert(track.entryId)
            if advance(track, reason: "skip") { return }
        }
        track.pendingEndRoute = nil
        track.networkWait = nil
        track.sessionPrepared = false
        track.errorWhilePlaying = track.wantsPlay
        track.state = "error"
        if canResolve(track) { track.wantsPlay = false }
        track.errorMessage = message
        track.player.pause()
        if track === active { hold.release() }
        send(track, "error")
    }

    private func publish(_ track: Track) {
        controls.update(id: track.id, title: track.title, artist: track.artist, artwork: track.artwork,
                        duration: track.duration, position: track.position, playing: track.state == "playing")
        updateControls(track)
    }

    private func snapshot(_ track: Track) -> [String: Any] {
        var data: [String: Any] = ["id": track.id, "revision": track.revision, "position": track.position,
                                   "duration": track.duration, "paused": !track.wantsPlay, "videoId": track.videoId,
                                   "entryId": track.entryId, "sequence": track.sequence, "client": track.client,
                                   "signed": track.signed, "title": track.title, "artist": track.artist, "format": track.format]
        data["artwork"] = track.artwork
        data["routeRevision"] = routeGeneration
        if track.radioDenied { data["radioDenied"] = true }
        if track.radioRevision > 0 { data["radioRevision"] = track.radioRevision }
        return data
    }

    private func send(_ track: Track, _ event: String) {
        var data = snapshot(track)
        data["event"] = event
        // A ready or playing event may be the first update the web process
        // receives after a skip. Avoid repeating queue data on clock ticks.
        if event != "time" {
            data["reason"] = track.reason
            data["tier"] = track.queue?.current.tier
            data["previousEntryId"] = track.previousEntryId
            data["priorUserIds"] = track.priorUserIds
            data["dropped"] = track.dropped
        }
        if event == "transition" {
            if !track.appended.isEmpty { data["appended"] = track.appended.map(\.payload) }
        }
        if event == "ended" {
            data["routeRevision"] = track.endedRouteRevision
            if track.stoppedForSleep { data["sleepAfterTrack"] = true }
            // An already queued event can reach a suspended page long
            // after the deadline, before the next foreground sync.
            if let sleepDeadline { data["sleepEndsAt"] = (sleepDeadline.timeIntervalSince1970 * 1000).rounded() }
        }
        if event == "error" {
            let status = track.refusalStatus
            data["status"] = status
            data["routeRevision"] = routeGeneration
            if canResolve(track) { data["paused"] = !track.errorWhilePlaying }
            data["terminal"] = canResolve(track)
            data["accessDenied"] = status != nil || track.sourceError?.isAccessDenied == true
            data["verification"] = track.sourceError == .verification || track.sourceError == .botCheck
            data["unsupportedFormat"] = track.sourceError == .unsupportedFormat
            data["message"] = track.errorMessage ?? errorMessage(track)
        }
        if track === active && event != "time" {
            trace(event, track)
            publish(track)
        }
        emit(data)
    }

    @discardableResult
    func remote(_ action: String, _ position: Double?) -> Bool {
        expireSleepTimer()
        guard let track = active else { return false }
        if action == "next" || action == "previous" {
            track.sample()
            trace(action, track)
            if action == "previous", track.state != "error", let queue = track.queue,
               track.position > 10 || queue.previous == nil {
                send(track, "restart")
                seek(track, 0)
                return true
            }
            if advance(track, reason: action) { return true }
            guard detachedID == nil, track.queue == nil || track.queue?.hasContinuation == true ||
                  track.queue?.autoplay == true else { return false }
            hold.hold(seconds: 25)
            send(track, action)
            return true
        }
        let operation = action == "toggle" ? (track.wantsPlay ? "pause" : "play") : action
        if track.state == "error", operation != "pause",
           operation != "play" || track.refusalStatus != nil || (track.sourceError != nil && track.sourceError != .transient) {
            return false
        }
        var params: [String: Any] = ["action": operation, "id": track.id]
        params["position"] = position
        do {
            try handle(params)
            return true
        } catch {
            return false
        }
    }

    private func sessionChanged(_ note: Notification) {
        expireSleepTimer()
        if note.name == UIApplication.significantTimeChangeNotification {
            scheduleSleepAlarm()
            return
        }
        if note.name == AVAudioSession.routeChangeNotification,
           note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
            routeGeneration += 1
            if let active {
                trace("unplug", active)
                pause(active)
            }
            return
        }
        guard let track = active else { return }
        switch note.name {
        case UIApplication.willResignActiveNotification:
            // A listener can lock the phone immediately after tapping Play.
            // Claim audio while still in the foreground, only for an actual
            // start in progress. An interruption or unplug clears this flag.
            guard track.wantsPlay, !track.started, !track.ready, !track.sessionPrepared,
                  track.state == "waiting", !track.awaitingNetwork else { return }
            do {
                try activateSession()
                track.sessionPrepared = true
                trace("sessionPrepared", track)
            } catch {
                trace("sessionDeferred", track, code: (error as NSError).code)
            }
        case UIApplication.didEnterBackgroundNotification:
            trace("background", track)
            refillRadio(track)
            if track.wantsPlay && track.state == "waiting" { hold.hold(seconds: 25) }
        case AVAudioSession.interruptionNotification:
            trace("interruption", track)
            if note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                if track.wantsPlay {
                    pause(track)
                    interruptionID = track.id
                }
            } else if interruptionID == track.id {
                interruptionID = nil
                let raw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
                if AVAudioSession.InterruptionOptions(rawValue: raw).contains(.shouldResume) {
                    remote("play", nil)
                }
            }
        case AVAudioSession.mediaServicesWereResetNotification:
            // AppDelegate restores .playback. Recreate the invalid audio objects
            // paused, at the saved place. A media reset requires a new Play.
            pause(track)
            guard track.state != "error", let asset = track.item?.asset as? AVURLAsset else { return }
            discardAhead(track)
            track.unobserve()
            track.player = AVQueuePlayer(playerItem: makeItem(asset.url))
            track.player.actionAtItemEnd = .pause
            observe(track)
        default: break
        }
    }
}

// MARK: - Native selection and preloading

extension NativeAudioPlayer {
    private func canResolve(_ track: Track) -> Bool {
        (resolver != nil || resolve != nil) && NativeQueueEntry.validVideo(track.videoId)
    }

    /// Capture the account choice when starting a request. An explicit refusal
    /// never causes a second lookup under a different identity.
    private func request(for track: Track, successor: NativeQueueEntry? = nil, delay: Double = 0) -> Task<Source, Error> {
        let identity = successor == nil ? track.identity : track.nextIdentity
        let videoId = successor?.videoId ?? track.videoId
        let entryId = successor?.id ?? track.entryId
        if let denial = track.denials[entryId], denial.videoId == videoId {
            return Task { throw denial.error }
        }
        let signed = successor == nil && track.signed
        let hasAccount = successor == nil ? track.hasAccount : track.nextHasAccount
        return Task { [weak track, resolve, resolver] in
            if delay > 0 { try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000)) }
            try Task.checkCancellation()
            do {
                if let resolve {
                    let url = try await resolve(videoId, signed)
                    return (NativeStreamSource(url: url, title: "", artist: "", artwork: nil, duration: 0), signed)
                }
                guard let resolver else { throw NativeStreamError.unavailable }
                do {
                    let media = try await resolver.resolveSource(videoId: videoId, signed: signed, identity: identity)
                    return (media, signed)
                } catch NativeStreamError.ageRestricted where !signed && hasAccount && identity != nil {
                    let media = try await resolver.resolveSource(videoId: videoId, signed: true, identity: identity)
                    return (media, true)
                }
            } catch let error as NativeStreamError {
                if !entryId.isEmpty, !Task.isCancelled {
                    switch error {
                    case .refused, .botCheck, .verification, .clientRejected, .ageRestricted:
                        track?.denials[entryId] = (videoId, error)
                    case .transient, .unavailable, .unsupportedFormat: break
                    }
                }
                throw error
            }
        }
    }

    /// iOS can suspend app code during a long period of silence. While we
    /// still have execution time, prepare a paused replacement without
    /// touching the automatically recovering item. Only switch if audio at
    /// the saved position is already available and the original is stuck.
    private func prepareRecovery(_ track: Track) {
        guard track === active, canResolve(track), networkAvailable, track.rescue == nil,
              track.started, track.wantsPlay, track.ready, !track.seeking,
              track.state == "waiting", track.player.timeControlStatus == .waitingToPlayAtSpecifiedRate,
              track.sourceError == nil, track.refusalStatus == nil, track.bufferedAhead < 0.5,
              track.duration == 0 || track.duration - track.position > 2,
              track.beginRetry() else { return }
        trace("prepareRecovery", track)
        let position = track.position
        let source = request(for: track)
        track.rescue = Task { [weak self, weak track, makeItem] in
            let result = await withTaskCancellationHandler {
                await source.result
            } onCancel: { source.cancel() }
            guard !Task.isCancelled else { return }
            guard case .success(let resolved) = result else {
                if case .failure(let error) = result, let refusal = error as? NativeStreamError, refusal != .transient {
                    track?.sourceError = refusal
                }
                return
            }
            guard let url = Self.mediaURL(resolved.media.url.absoluteString) else { return }
            let item = makeItem(url)
            let candidate = AVQueuePlayer(playerItem: item)
            candidate.actionAtItemEnd = .pause
            let target = CMTime(seconds: position, preferredTimescale: 600)
            var requestedSeek = false
            for _ in 0..<40 {
                do { try await Task.sleep(nanoseconds: 200_000_000) } catch { return }
                guard !Task.isCancelled, let self, let track, self.active === track,
                      track.wantsPlay, track.state == "waiting", !track.seeking, track.pendingEndRoute == nil,
                      track.player.timeControlStatus == .waitingToPlayAtSpecifiedRate, track.refusalStatus == nil,
                      track.bufferedAhead < 0.5, abs(track.player.currentTime().seconds - position) < 0.25,
                      !resolved.signed || self.resolver?.isCurrent(track.identity) != false else { return }
                if let status = item.refusalStatus {
                    track.sourceError = .refused(status)
                    return
                }
                guard item.status != .failed else { return }
                guard item.status == .readyToPlay else { continue }
                if !requestedSeek {
                    requestedSeek = true
                    candidate.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { _ in }
                    continue
                }
                guard abs(candidate.currentTime().seconds - position) < 0.25, item.ahead(at: target) >= 1 else { continue }
                self.expireSleepTimer()
                guard track.wantsPlay else { return }
                self.trace("switchRecovery", track)
                self.discardAhead(track)
                track.unobserve()
                candidate.volume = track.player.volume
                track.player.pause()
                track.player = candidate
                track.signed = resolved.signed
                track.format = url.absoluteString.contains("m3u8") ? "HLS AAC" : "file"
                self.observe(track)
                return
            }
        }
    }

    func networkChanged(available: Bool, metered: Bool) {
        let reconnected = !networkAvailable && available
        networkAvailable = available
        self.metered = metered
        guard let track = active else { return }
        discardAhead(track)
        if !available {
            // A stalled candidate belongs to the old network. Forget a
            // finished transient lookup too. Keep denials and the shared
            // retry budget, so a path change cannot bypass either.
            track.rescue?.cancel()
            track.rescue = nil
            return
        }
        if reconnected && track.awaitingNetwork && track.wantsPlay {
            if track.networkWait == .initial || track.beginRetry() { selectSource(track) } else { fail(track) }
        } else if reconnected && track.state == "waiting" && !track.awaitingNetwork {
            prepareRecovery(track)
        } else {
            prepareNext(track)
        }
    }

    private func discardAhead(_ track: Track) {
        guard let prepared = track.ahead else { return }
        track.ahead = nil
        prepared.task.cancel()
        if let item = prepared.item, item !== track.item {
            if let status = item.refusalStatus {
                track.denials[prepared.entry.id] = (prepared.entry.videoId, .refused(status))
            }
            track.player.remove(item)
        }
    }

    private func prepareNext(_ track: Track) {
        guard track === active, canResolve(track), let queue = track.queue, track.ready,
              track.state != "error", track.state != "ended",
              let next = queue.next(automatic: true), next != queue.index else {
            discardAhead(track)
            return
        }
        let entry = queue.entries[next]
        if track.ahead?.entry.id == entry.id && track.ahead?.entry.videoId == entry.videoId { return }
        discardAhead(track)
        // A multi-hour mix should not hold a signed URL until it expires.
        // Prepare it closer to the handoff instead.
        guard networkAvailable, !metered, track.duration - track.position <= 1800,
              !track.failures.contains(entry.id) else { return }
        let prepared = Preparation(entry, task: request(for: track, successor: entry))
        track.ahead = prepared
        Task { [weak self, weak track] in
            guard let source = try? await prepared.task.value,
                  let self, let track, track.ahead === prepared, track === self.active,
                  !source.signed || self.resolver?.isCurrent(track.nextIdentity) != false,
                  let current = track.item, let url = Self.mediaURL(source.media.url.absoluteString) else { return }
            let item = self.makeItem(url)
            if track.player.canInsert(item, after: current) {
                track.player.insert(item, after: current)
                prepared.item = item
            }
        }
    }

    private func selectSource(_ track: Track, prepared: Preparation? = nil, delay: Double = 0) {
        track.networkWait = nil
        track.lookup?.cancel()
        track.lookup = nil
        track.unobserve()
        track.player.pause()
        discardAhead(track)
        if prepared?.item == nil { track.player.removeAllItems() }
        track.state = "waiting"
        track.pendingEndRoute = nil
        track.resumedPausedState = false
        track.errorMessage = nil
        track.sourceError = nil
        // An explicit start between connections has not made a request yet.
        // Remain cancellable and keep both real retries for the new path.
        if !networkAvailable, track === active, track.wantsPlay, !track.started,
           track.retries.isEmpty, prepared == nil, track.denials[track.entryId] == nil {
            waitForNetwork(track, .initial)
            return
        }
        if track === active && track.wantsPlay { hold.hold(seconds: 25) }
        if delay > 0 { send(track, "waiting") }
        let pending = prepared?.task ?? request(for: track, delay: delay)
        track.lookup = Task { [weak self, weak track] in
            var result = await withTaskCancellationHandler {
                await pending.result
            } onCancel: {
                pending.cancel()
            }
            guard !Task.isCancelled, let self, let track else { return }
            // A prepared URL can be minutes old. Re-check the live jar
            // even when WebKit never reported that the user switched.
            if case .success(let source) = result, source.signed, let resolver = self.resolver {
                do {
                    try await resolver.validate(track.identity)
                } catch {
                    guard !Task.isCancelled, track === self.active || track === self.spare else { return }
                    // Never start the unchecked item. A retry after a slow
                    // cookie read must remain bound to this signed selection.
                    track.player.removeAllItems()
                    track.signed = true
                    result = .failure(error)
                }
            }
            guard !Task.isCancelled, track === self.active || track === self.spare else { return }
            track.lookup = nil
            self.expireSleepTimer()
            switch result {
            case .failure(let error):
                track.sourceError = error as? NativeStreamError ?? .transient
                self.trace(track.sourceError == .transient ? "lookupFailed" : "lookupRejected", track)
                self.fail(track)
            case .success(let source):
                guard let url = Self.mediaURL(source.media.url.absoluteString) else {
                    track.sourceError = .unavailable
                    return self.fail(track)
                }
                track.signed = source.signed
                track.client = "VISIONOS"
                track.format = url.absoluteString.contains("m3u8") ? "HLS AAC" : "file"
                self.trace("sourceReady", track)
                if track.title.isEmpty || track.title == "BitChord" { track.title = source.media.title }
                if track.artist.isEmpty { track.artist = source.media.artist }
                if track.artwork == nil { track.artwork = source.media.artwork }
                if source.media.duration > 0 { track.knownDuration = source.media.duration }
                if let next = prepared?.item, track.player.items().contains(where: { $0 === next }) {
                    if track.item !== next { track.player.advanceToNextItem() }
                } else {
                    track.player.replaceCurrentItem(with: self.makeItem(url))
                }
                self.observe(track)
            }
        }
    }

    @discardableResult
    private func advance(_ track: Track, reason: String) -> Bool {
        guard track === active, canResolve(track), var queue = track.queue else { return false }
        let forward = reason != "previous"
        let automatic = reason == "ended"
        let next = forward ? queue.next(automatic: automatic) : queue.previous
        guard let next, reason == "previous" || reason == "next" || !track.failures.contains(queue.entries[next].id) else { return false }
        let replay = next == queue.index && automatic && queue.mode == "one"
        track.previousEntryId = queue.current.id
        if !replay {
            track.dropped += queue.move(to: next, forward: forward)
            track.queue = queue
        }
        // Capture the order before the new page can send edits and before
        // playing consumes the manual rows that were already heard.
        track.priorUserIds = queue.entries.prefix(queue.index).compactMap { $0.tier == "user" ? $0.id : nil }
        track.pendingEndRoute = nil
        // The web history counts consecutive loops of one queue slot
        // once. Carry its receipt through repeat-one and a one-song list.
        if track.previousEntryId == queue.current.id, track.heardSequence == track.sequence {
            track.heardSequence = track.sequence + 1
        }
        track.sequence += 1
        track.reason = replay ? "repeat" : reason
        track.wantsPlay = true
        track.stoppedForSleep = false
        track.endedRouteRevision = nil
        track.position = 0
        track.lastClock = 0
        track.heldAhead = false
        track.retries.removeAll()
        track.radio?.cancel()
        track.radio = nil
        track.radioSeed = nil
        interruptionID = nil
        if replay {
            track.state = "waiting"
            send(track, "transition")
            seek(track, 0)
            return true
        }

        let entry = queue.current
        track.entryId = entry.id
        track.videoId = entry.videoId
        track.title = entry.title
        track.artist = entry.artist
        track.artwork = entry.artwork
        track.knownDuration = entry.duration
        track.started = false
        track.sessionPrepared = false
        track.identity = track.nextIdentity
        track.hasAccount = track.nextHasAccount
        track.channelId = track.identity?.channel
        // A signed retry belongs to one selection, even with duplicate videos.
        track.signed = false
        let prepared = track.ahead
        let matched = prepared?.entry.id == entry.id && prepared?.entry.videoId == entry.videoId
        if matched { track.ahead = nil }
        selectSource(track, prepared: matched ? prepared : nil)
        send(track, "transition")
        return true
    }

    private func refillRadio(_ track: Track) {
        guard let radio, track === active, track.state == "playing", !track.radioDenied,
              UIApplication.shared.applicationState == .background || detachedID == track.id,
              let queue = track.queue, queue.allowRadio, queue.upcoming <= 2,
              track.radioSeed != track.entryId, track.radio == nil else { return }
        let videoId = track.videoId
        let identity = track.nextIdentity
        guard !track.nextHasAccount || resolver == nil || resolver?.isCurrent(identity) == true else { return }
        track.radioSeed = track.entryId
        track.radio = Task { [weak self, weak track] in
            let result: Result<[[String: Any]], Error>
            do { result = .success(try await radio(videoId, identity)) }
            catch { result = .failure(error) }
            guard !Task.isCancelled, let self, let track, track === self.active else { return }
            track.radio = nil
            defer { self.completePendingEnd(track) }
            if case .failure(let error as NativeStreamError) = result, error.isAccessDenied {
                track.radioDenied = true
                if self.detachedID == nil {
                    var notice = self.snapshot(track)
                    notice["event"] = "radioDenied"
                    self.emit(notice)
                }
                return
            }
            guard case .success(let rows) = result else { return }
            guard track.queue?.allowRadio == true, (track.queue?.upcoming ?? 3) <= 2 else { return }
            let extra = track.queue?.appendRadio(rows) ?? []
            guard !extra.isEmpty else { return }
            track.appended += extra
            self.prepareNext(track)
            self.updateControls(track)
            if self.detachedID == nil { self.send(track, "transition") }
        }
    }

    private func updateControls(_ track: Track) {
        guard track === active else { return }
        let next = track.queue?.next(automatic: false) != nil || (detachedID == nil &&
            (track.queue == nil || track.queue?.autoplay == true || track.queue?.hasContinuation == true))
        controls.enableQueue(next: next, previous: track.queue != nil || detachedID == nil)
    }

    private func errorMessage(_ track: Track) -> String {
        if let status = track.refusalStatus {
            return "YouTube declined the audio request (HTTP \(status)). Try again later."
        }
        switch track.sourceError {
        case .verification: return "Check your YouTube sign-in and selected channel, then try again."
        case .clientRejected: return "YouTube declined playback in this app. Try again later."
        case .botCheck: return "YouTube asked for verification. Confirm you're not a bot in YouTube, then try again."
        case .ageRestricted: return "This track is age-restricted. Check your YouTube account."
        case .unavailable: return "This track is unavailable."
        case .unsupportedFormat: return "No compatible audio format is available."
        default: return "The audio stream stopped responding. Check your connection and try again."
        }
    }

    private func trace(_ event: String, _ track: Track, code: Int? = nil) {
        PlaybackDiagnostics.shared.record(event, sequence: track.sequence, position: track.position,
            buffered: track.bufferedAhead, rate: track.player.rate, reason: track.player.reasonForWaitingToPlay?.rawValue ?? "-",
            error: code ?? (track.item?.error as NSError?)?.code ?? 0, status: track.refusalStatus ?? 0,
            background: UIApplication.shared.applicationState == .background)
    }
}

// Compare actual media progress, including newly buffered segments, instead
// of assuming every slow HLS request is a failed playback session.
struct BufferProgress {
    private var lastProgress: TimeInterval?
    private var playhead = 0.0
    private var buffered = 0.0

    mutating func isStuck(position: Double, loadedEnd: Double, now: TimeInterval, after seconds: TimeInterval = 60) -> Bool {
        if lastProgress == nil || position > playhead + 0.1 || loadedEnd > buffered + 0.1 {
            lastProgress = now
            playhead = position
            buffered = loadedEnd
        }
        return now - (lastProgress ?? now) >= seconds
    }
}

private extension AVPlayerItem {
    var refusalStatus: Int? {
        errorLog()?.events.reversed().map(\.errorStatusCode).first { [401, 403, 429].contains($0) }
    }

    func ahead(at current: CMTime) -> Double {
        let range = loadedTimeRanges.lazy.map(\.timeRangeValue).first { $0.containsTime(current) }
        return range.map { max(0, $0.end.seconds - current.seconds) } ?? 0
    }
}
