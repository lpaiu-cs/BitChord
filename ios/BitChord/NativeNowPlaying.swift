import ImageIO
import MediaPlayer
import UIKit

/// Control Center, headsets and the lock screen must work while the page is asleep.
@MainActor
final class NativeNowPlaying {
    private let command: (String, Double?) -> Bool
    private var targets: [(MPRemoteCommand, Any)] = []
    private var registration = UUID()
    private var id: String?
    private var info: [String: Any] = [:]
    private var elapsed: (position: Double, started: TimeInterval?) = (0, nil)
    private var coverURL: URL?
    private var coverTask: Task<Void, Never>?

    init(command: @escaping (String, Double?) -> Bool) {
        self.command = command
    }

    deinit {
        coverTask?.cancel()
        for (remote, token) in targets { remote.removeTarget(token) }
    }

    func enableQueue(next: Bool, previous: Bool) {
        let center = MPRemoteCommandCenter.shared()
        center.nextTrackCommand.isEnabled = next
        center.previousTrackCommand.isEnabled = previous
    }

    func reset() {
        coverTask?.cancel()
        coverTask = nil
        coverURL = nil
        id = nil
        info.removeAll()
        guard !targets.isEmpty else { return }
        registration = UUID()
        for (remote, token) in targets { remote.removeTarget(token) }
        targets.removeAll()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    func update(id: String, title: String, artist: String, artwork: String?, duration: Double, position: Double, playing: Bool) {
        if targets.isEmpty {
            let center = MPRemoteCommandCenter.shared()
            bind(center.playCommand, "play")
            bind(center.pauseCommand, "pause")
            bind(center.togglePlayPauseCommand, "toggle")
            bind(center.nextTrackCommand, "next")
            bind(center.previousTrackCommand, "previous")
            bind(center.changePlaybackPositionCommand, "seek")
        }
        let url = Self.artworkURL(artwork)
        if self.id != id || coverURL != url {
            self.id = id
            coverURL = url
            coverTask?.cancel()
            info[MPMediaItemPropertyArtwork] = nil
            if let url {
                coverTask = Task { [weak self] in
                    guard let image = await Cover.load(url), !Task.isCancelled,
                          let self, self.id == id, self.coverURL == url else { return }
                    self.info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                    self.publish()
                }
            }
        }
        info[MPMediaItemPropertyTitle] = title
        info[MPMediaItemPropertyArtist] = artist
        info[MPMediaItemPropertyPlaybackDuration] = duration.isFinite && duration > 0 ? duration : nil
        elapsed = (position.isFinite ? max(0, position) : 0, playing ? ProcessInfo.processInfo.systemUptime : nil)
        publish()
    }

    private func publish() {
        // iOS advances the clock between updates. A late cover mustn't rewind it.
        let delta = elapsed.started.map { ProcessInfo.processInfo.systemUptime - $0 } ?? 0
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = elapsed.position + delta
        info[MPNowPlayingInfoPropertyPlaybackRate] = elapsed.started == nil ? 0.0 : 1.0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func bind(_ remote: MPRemoteCommand, _ action: String) {
        remote.isEnabled = true
        let token = remote.addTarget { @Sendable [weak self, registration] event in
            let position = (event as? MPChangePlaybackPositionCommandEvent)?.positionTime
            if action == "seek", position?.isFinite != true { return .commandFailed }
            guard self != nil, event.command.isEnabled else { return .noSuchContent }
            if Thread.isMainThread {
                return MainActor.assumeIsolated {
                    guard let self, self.registration == registration else { return .commandFailed }
                    return self.command(action, position) ? .success : .noSuchContent
                }
            }
            // Do not block a MediaPlayer callback queue waiting on the main
            // thread, which may itself be publishing Now Playing information.
            Task { @MainActor [weak self] in
                guard let self, self.registration == registration else { return }
                _ = self.command(action, position)
            }
            return .success
        }
        targets.append((remote, token))
    }

    static func artworkURL(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw), url.scheme == "https",
              url.user == nil, url.password == nil, url.port == nil,
              let host = url.host?.lowercased(),
              host == "i.scdn.co" || [".ytimg.com", ".googleusercontent.com", ".ggpht.com", ".mzstatic.com"].contains(where: host.hasSuffix)
        else { return nil }
        return url
    }
}

/// Public thumbnails only. Never forward credentials or follow an off-site redirect.
private final class Cover: NSObject, URLSessionTaskDelegate {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpCookieStorage = nil
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 12
        return URLSession(configuration: config)
    }()

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    static func load(_ url: URL) async -> UIImage? {
        guard let (data, response) = try? await session.data(from: url, delegate: Cover()),
              (response as? HTTPURLResponse)?.statusCode == 200, response.mimeType?.hasPrefix("image/") == true,
              !Task.isCancelled, data.count <= 5_000_000,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceThumbnailMaxPixelSize: 544,
                kCGImageSourceCreateThumbnailWithTransform: true,
              ] as CFDictionary)
        else { return nil }
        return UIImage(cgImage: image)
    }
}
