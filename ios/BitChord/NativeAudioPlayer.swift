import AVFoundation
import UIKit

/// WebKit may suspend the page while the app is playing. AVPlayer owns the
/// stream, clock and controls throughout playback, including while buffering.
/// The page owns the queue and resolves fresh URLs after a terminal failure.
@MainActor
final class NativeAudioPlayer {
    /// One load, not one song. A new load always gets a new identifier, even
    /// when refreshing the URL of the song already on the lock screen.
    @MainActor private final class Track {
        let id: String
        let player: AVPlayer
        let item: AVPlayerItem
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
        var seeking = false
        var seekSerial = 0
        var revision = 0
        var state = "waiting"
        var heldAhead = false
        var started = false
        // Keep the decision on the ended item for a page reattaching later.
        var stoppedForSleep = false
        var endedRouteRevision: Int?
        var extendedWait = false

        init(id: String, item: AVPlayerItem, position: Double, autoplay: Bool) {
            self.id = id
            self.item = item
            self.position = position
            self.wantsPlay = autoplay
            player = AVPlayer(playerItem: item)
        }

        var duration: Double {
            let sec = item.duration.seconds
            // AVFoundation may report double the duration for a plain AAC file.
            guard sec.isFinite, sec > 0 else { return knownDuration }
            return knownDuration > 0 ? min(knownDuration, sec) : sec
        }

        var refusalStatus: Int? {
            item.errorLog()?.events.reversed().map(\.errorStatusCode).first { [401, 403, 429].contains($0) }
        }

        func sample() {
            guard ready, !seeking else { return }
            let sec = player.currentTime().seconds
            if sec.isFinite, sec >= 0 { position = sec }
        }

        deinit {
            deadline?.invalidate()
            observations.forEach { $0.invalidate() }
            notifications.forEach(NotificationCenter.default.removeObserver)
            if let clock { player.removeTimeObserver(clock) }
            player.pause()
        }
    }

    private let hold: BackgroundHold
    private let emit: ([String: Any]) -> Void
    private let makeItem: (URL) -> AVPlayerItem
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
    private lazy var controls = NativeNowPlaying { [weak self] in self?.remote($0, $1) }

    init(hold: BackgroundHold, center: NotificationCenter = .default, makeItem: @escaping (URL) -> AVPlayerItem = { AVPlayerItem(url: $0) },
         emit: @escaping ([String: Any]) -> Void) {
        self.hold = hold
        self.makeItem = makeItem
        self.emit = emit
        self.center = center
        for name in [AVAudioSession.interruptionNotification, AVAudioSession.routeChangeNotification,
                     AVAudioSession.mediaServicesWereResetNotification, UIApplication.didEnterBackgroundNotification,
                     UIApplication.significantTimeChangeNotification] {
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

    // A web process can go away independently of the app and AVPlayer.
    // Only keep a song which actually started. A partially prepared second
    // deck has no owner after the page disappears.
    func pageTerminated() {
        guard let track = active, track.started, !track.videoId.isEmpty else { return resetDecks() }
        spare = nil
        detachedID = track.id
        controls.enableQueue(false)
    }

    func detachedAudio() -> [String: Any]? {
        expireSleepTimer()
        guard let track = active, track.id == detachedID else { return nil }
        track.sample()
        return ["id": track.id, "videoId": track.videoId, "revision": track.revision,
                "client": track.client, "signed": track.signed, "position": track.position,
                "duration": track.duration, "paused": !track.wantsPlay]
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
        guard let track = active, track.ready || track.state == "error" else { return }
        if track.state == "error" {
            send(track, "error")
            if !track.wantsPlay { send(track, "pause") }
            return
        }
        if track.extendedWait && track.state == "waiting" {
            // A suspended app can return before its timer or KVO callbacks.
            // Hand a real stall to the page now that it can refresh the URL.
            if track.player.timeControlStatus == .playing { updateState(track) }
            else { fail(track) }
            return
        }
        track.sample()
        send(track, track.state)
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
            guard let url = Self.mediaURL(params["url"] as? String) else { throw invalid }
            let position = params["position"] as? Double ?? 0
            guard position.isFinite, position >= 0 else { throw invalid }
            // Headphones may have been removed between selecting the song
            // and receiving its URL, when there was no player to pause.
            let routeUnchanged = (params["routeRevision"] as? Int ?? routeGeneration) == routeGeneration
            let autoplay = routeUnchanged && params["autoplay"] as? Bool == true
            let track = Track(id: id, item: makeItem(url), position: position, autoplay: autoplay)
            if detachedID != nil { resetDecks() }
            track.videoId = params["videoId"] as? String ?? ""
            track.client = params["client"] as? String ?? ""
            track.signed = params["signed"] as? Bool ?? false
            metadata(track, params)
            if active == nil || track.wantsPlay || active?.id == id {
                active = track
                spare = nil
                interruptionID = nil
                if track.wantsPlay { hold.hold(seconds: 25) }
            } else {
                spare = track
            }
            observe(track)
            return NSNull()
        }
        guard let track = active?.id == id ? active : spare, track.id == id else { return NSNull() }
        if (action == "play" || action == "pause"), let revision = params["revision"] as? Int {
            guard revision > track.revision else { return NSNull() }
            track.revision = revision
        }
        switch action {
        case "attach":
            if track === active, detachedID == id {
                detachedID = nil
                controls.enableQueue(true)
                sync()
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
            if track.state == "ended" { seek(track, 0) }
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
        if let title = params["title"] as? String { track.title = title }
        if let artist = params["artist"] as? String { track.artist = artist }
        if let artwork = params["artwork"] as? String { track.artwork = artwork }
        if let duration = params["duration"] as? Double, duration.isFinite, duration > 0 { track.knownDuration = duration }
    }

    private func observe(_ track: Track) {
        track.observations = [
            track.item.observe(\.status, options: [.initial, .new]) { [weak self, weak track] _, _ in
                Task { @MainActor in
                    guard let self, let track, track.state != "error" else { return }
                    if track.item.status == .failed { self.fail(track) }
                    else if track.item.status == .readyToPlay && !track.ready && !track.seeking {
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
        for name in [AVPlayerItem.didPlayToEndTimeNotification, AVPlayerItem.failedToPlayToEndTimeNotification] {
            track.notifications.append(NotificationCenter.default.addObserver(forName: name, object: track.item, queue: .main) { [weak self, weak track] _ in
                guard let self, let track else { return }
                MainActor.assumeIsolated {
                    if name == AVPlayerItem.didPlayToEndTimeNotification { self.finish(track) }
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

    private func play(_ track: Track) {
        expireSleepTimer()
        guard track === active, track.wantsPlay, track.state != "error" else { return }
        do {
            let session = AVAudioSession.sharedInstance()
            if session.category != .playback { try session.setCategory(.playback, mode: .default) }
            try session.setActive(true)
        } catch {
            fail(track, message: "The iOS audio session could not start.")
            return
        }
        track.player.play()
        updateState(track)
    }

    private func updateState(_ track: Track) {
        guard track === active, track.wantsPlay, track.ready, !track.seeking, track.state != "error" else { return }
        let state = track.player.timeControlStatus == .playing ? "playing" : "waiting"
        guard track.state != state else {
            if state == "waiting", track.deadline?.isValid != true { watch(track) }
            return
        }
        track.state = state
        track.sample()
        if state == "playing" {
            track.started = true
            track.extendedWait = false
            hold.release()
            track.heldAhead = false
            track.deadline?.invalidate()
        } else {
            hold.hold(seconds: 25)
            watch(track)
        }
        send(track, state)
    }

    private func pause(_ track: Track) {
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
        track.position = track.duration > 0 ? min(seconds, track.duration) : seconds
        guard track.item.status == .readyToPlay, track.state != "error" else { return }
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

    /// AVPlayer resumes a stalled HLS stream without JavaScript. Only a load,
    /// seek or wait that never completes needs the page's bounded URL recovery.
    private func watch(_ track: Track, extended: Bool = false) {
        track.deadline?.invalidate()
        track.extendedWait = extended
        track.deadline = Timer.scheduledTimer(withTimeInterval: extended ? 24 : 12, repeats: false) { [weak self, weak track] _ in
            MainActor.assumeIsolated {
                guard let self, let track else { return }
                // A queued timeout can be delivered before the KVO callback on wake.
                if track.ready, !track.seeking, track.player.timeControlStatus == .playing {
                    self.updateState(track)
                    return
                }
                // The web process may be sleeping. Give a previously playing
                // stream one extra interval to recover natively. Never renew
                // the background task or defer an explicit refusal.
                if !extended, track.started, track.wantsPlay, !track.seeking,
                   UIApplication.shared.applicationState == .background,
                   track.player.timeControlStatus == .waitingToPlayAtSpecifiedRate,
                   track.item.status == .readyToPlay, track.refusalStatus == nil {
                    self.watch(track, extended: true)
                    return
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
        track.wantsPlay = false
        track.player.pause()
        track.state = "ended"
        track.deadline?.invalidate()
        hold.hold(seconds: 25)
        send(track, "ended")
    }

    private func fail(_ track: Track, message: String? = nil) {
        guard track.state != "error", track.state != "ended" else { return }
        track.sample()
        track.state = "error"
        track.deadline?.invalidate()
        track.player.pause()
        if track === active && track.wantsPlay { hold.hold(seconds: 25) }
        send(track, "error", message: message)
    }

    private func publish(_ track: Track) {
        controls.update(id: track.id, title: track.title, artist: track.artist, artwork: track.artwork,
                        duration: track.duration, position: track.position, playing: track.state == "playing")
    }

    private func send(_ track: Track, _ event: String, message: String? = nil) {
        var data: [String: Any] = ["id": track.id, "event": event, "revision": track.revision, "position": track.position,
                                   "duration": track.duration, "paused": !track.wantsPlay]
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
            data["message"] = message ?? (status == nil ? "The audio stream stopped responding." : "The server declined this audio request.")
        }
        if track === active && event != "time" { publish(track) }
        emit(data)
    }

    private func remote(_ action: String, _ position: Double?) {
        guard let track = active else { return }
        if action == "next" || action == "previous" {
            hold.hold(seconds: 25)
            track.sample()
            send(track, action)
            return
        }
        let operation = action == "toggle" ? (track.wantsPlay ? "pause" : "play") : action
        var params: [String: Any] = ["action": operation, "id": track.id]
        params["position"] = position
        _ = try? handle(params)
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
            if let active { pause(active) }
            return
        }
        guard let track = active else { return }
        switch note.name {
        case UIApplication.didEnterBackgroundNotification:
            if track.wantsPlay && track.state == "waiting" { hold.hold(seconds: 25) }
        case AVAudioSession.interruptionNotification:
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
            guard track.state != "error", let asset = track.item.asset as? AVURLAsset else { return }
            let replacement = Track(id: track.id, item: makeItem(asset.url), position: track.position, autoplay: false)
            replacement.videoId = track.videoId
            replacement.client = track.client
            replacement.signed = track.signed
            replacement.revision = track.revision
            replacement.title = track.title
            replacement.artist = track.artist
            replacement.artwork = track.artwork
            replacement.knownDuration = track.knownDuration
            active = replacement
            observe(replacement)
        default: break
        }
    }
}
