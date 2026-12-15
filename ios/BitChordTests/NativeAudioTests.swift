import AVFoundation
import XCTest
@testable import BitChord

@MainActor
final class NativeAudioTests: XCTestCase {
    private let media = "https://rr1.example.googlevideo.com/videoplayback"

    func testMediaAndArtworkOrigins() {
        XCTAssertNotNil(NativeAudioPlayer.mediaURL(media))
        XCTAssertNotNil(NativeNowPlaying.artworkURL("https://i.ytimg.com/vi/example/default.jpg"))
        for raw in ["file:///var/mobile/track", "https://localhost/", "http://fake.googlevideo.com/",
                    "https://example.com@r.googlevideo.com/", "https://r.googlevideo.com:88/",
                    "https://r.googlevideo.com.example.com/", "https://googlevideo.com/",
                    "https://badgooglevideo.com/", "https://example.com/i.ytimg.com"] {
            XCTAssertNil(NativeAudioPlayer.mediaURL(raw), raw)
            XCTAssertNil(NativeNowPlaying.artworkURL(raw), raw)
        }
    }

    /// Exercise real AVPlayer decoding and seeks even on runners where YouTube
    /// asks for verification. Only the test's item factory knows this file.
    private func makeAudio() throws -> URL {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
        let file = try AVAudioFile(forWriting: path, settings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
        ])
        let samples = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 16000 * 30))
        samples.frameLength = samples.frameCapacity
        samples.floatChannelData?[0].initialize(repeating: 0, count: Int(samples.frameLength))
        try file.write(from: samples)
        return path
    }

    private func waitFor(file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(15)
        while !condition() {
            guard Date() < deadline else {
                XCTFail("No expected AVPlayer event", file: file, line: line)
                throw CancellationError()
            }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    func testRestoreAndSeekBeforePlay() async throws {
        let path = try makeAudio()
        var events: [[String: Any]] = []
        let player = NativeAudioPlayer(hold: BackgroundHold(), makeItem: { _ in AVPlayerItem(url: path) }) { events.append($0) }
        defer { player.reset(); try? FileManager.default.removeItem(at: path) }
        try player.handle(["id": "first", "action": "load", "url": media, "position": 8.0, "autoplay": false])
        try await waitFor { events.contains { $0["event"] as? String == "ready" } }
        XCTAssertEqual(events.last?["paused"] as? Bool, true)
        XCTAssertEqual(try XCTUnwrap(events.last?["position"] as? Double), 8, accuracy: 0.2)

        try player.handle(["id": "first", "action": "seek", "position": 3.0])
        try player.handle(["id": "first", "action": "seek", "position": 11.0])
        try await waitFor { events.last?["event"] as? String == "seeked" }
        XCTAssertEqual(try XCTUnwrap(events.last?["position"] as? Double), 11, accuracy: 0.2)
        XCTAssertFalse(events.contains { $0["event"] as? String == "playing" })

        try player.handle(["id": "first", "action": "play"])
        try await waitFor { events.contains { $0["event"] as? String == "playing" } }
        // No page callbacks are needed to advance. sync returns the real clock.
        try await Task.sleep(nanoseconds: 1_200_000_000)
        player.sync()
        XCTAssertGreaterThan(try XCTUnwrap(events.last?["position"] as? Double), 11.5)
        try player.handle(["id": "first", "action": "pause"])
        let stopped = try XCTUnwrap(events.last?["position"] as? Double)
        try await Task.sleep(nanoseconds: 400_000_000)
        player.sync()
        XCTAssertEqual(events.last?["event"] as? String, "pause")
        XCTAssertEqual(try XCTUnwrap(events.last?["position"] as? Double), stopped, accuracy: 0.12)
    }

    func testRouteLossDuringLookupAndWebProcessRestart() async throws {
        let path = try makeAudio()
        let center = NotificationCenter()
        var events: [[String: Any]] = []
        let player = NativeAudioPlayer(hold: BackgroundHold(), center: center, makeItem: { _ in AVPlayerItem(url: path) }) {
            events.append($0)
        }
        defer { player.reset(); try? FileManager.default.removeItem(at: path) }
        let route = player.routeRevision
        center.post(name: AVAudioSession.routeChangeNotification, object: nil, userInfo: [
            AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
        ])
        try player.handle(["id": "pending", "action": "load", "url": media, "videoId": "fixture",
                           "autoplay": true, "routeRevision": route])
        try await waitFor { events.last?["event"] as? String == "ready" }
        XCTAssertEqual(events.last?["paused"] as? Bool, true)
        try player.handle(["id": "pending", "action": "play", "revision": 3])
        try await waitFor { events.contains { $0["event"] as? String == "playing" } }
        XCTAssertNil(player.detachedAudio())
        player.pageTerminated()
        let snapshot = try XCTUnwrap(player.detachedAudio())
        XCTAssertEqual(snapshot["videoId"] as? String, "fixture")
        XCTAssertEqual(snapshot["revision"] as? Int, 3)
        XCTAssertNil(snapshot["url"])
        try player.handle(["id": "pending", "action": "pause", "revision": 4])
        try player.handle(["id": "pending", "action": "attach"])
        XCTAssertNil(player.detachedAudio())
        XCTAssertEqual(events.last?["event"] as? String, "pause")
        XCTAssertEqual(events.last?["revision"] as? Int, 4)
    }

    func testStandbyAndStaleControls() async throws {
        let path = try makeAudio()
        var events: [[String: Any]] = []
        let player = NativeAudioPlayer(hold: BackgroundHold(), makeItem: { _ in AVPlayerItem(url: path) }) { events.append($0) }
        defer { player.reset(); try? FileManager.default.removeItem(at: path) }
        try player.handle(["id": "main", "action": "load", "url": media, "autoplay": true])
        try await waitFor { events.contains { $0["event"] as? String == "playing" } }
        try player.handle(["id": "other", "action": "load", "url": media, "autoplay": false])
        try await waitFor { events.contains { $0["id"] as? String == "other" && $0["event"] as? String == "ready" } }
        player.sync()
        XCTAssertEqual(events.last?["id"] as? String, "main")
        XCTAssertEqual(events.last?["paused"] as? Bool, false)

        try player.handle(["id": "other", "action": "play"])
        try player.handle(["id": "main", "action": "stop"])
        try player.handle(["id": "main", "action": "pause"])
        try await waitFor { events.contains { $0["id"] as? String == "other" && $0["event"] as? String == "playing" } }
        player.sync()
        XCTAssertEqual(events.last?["id"] as? String, "other")
        XCTAssertEqual(events.last?["event"] as? String, "playing")

        player.reset()
        let count = events.count
        try player.handle(["id": "other", "action": "play"])
        player.sync()
        XCTAssertEqual(events.count, count)
    }

    func testInterruptionResumesOnlyWhenRecommendedAndStillWanted() async throws {
        let path = try makeAudio()
        var events: [[String: Any]] = []
        let center = NotificationCenter()
        let player = NativeAudioPlayer(hold: BackgroundHold(), center: center, makeItem: { _ in AVPlayerItem(url: path) }) {
            events.append($0)
        }
        defer { player.reset(); try? FileManager.default.removeItem(at: path) }
        func interrupt(_ type: AVAudioSession.InterruptionType, _ options: AVAudioSession.InterruptionOptions = []) {
            center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
                AVAudioSessionInterruptionTypeKey: type.rawValue,
                AVAudioSessionInterruptionOptionKey: options.rawValue,
            ])
        }
        try player.handle(["id": "song", "action": "load", "url": media, "autoplay": true])
        try await waitFor { events.contains { $0["event"] as? String == "playing" } }
        interrupt(.began)
        XCTAssertEqual(events.last?["event"] as? String, "pause")
        events.removeAll()
        interrupt(.ended, .shouldResume)
        try await waitFor { events.contains { $0["event"] as? String == "playing" } }

        interrupt(.began)
        try player.handle(["id": "song", "action": "pause"])
        interrupt(.ended, .shouldResume)
        player.sync()
        XCTAssertEqual(events.last?["paused"] as? Bool, true)

        try player.handle(["id": "song", "action": "play"])
        interrupt(.began)
        interrupt(.ended)
        player.sync()
        XCTAssertEqual(events.last?["paused"] as? Bool, true)
    }

    func testResumeAfterEndAndPauseOnRouteLossOrMediaReset() async throws {
        let path = try makeAudio()
        var events: [[String: Any]] = []
        let center = NotificationCenter()
        let player = NativeAudioPlayer(hold: BackgroundHold(), center: center, makeItem: { _ in AVPlayerItem(url: path) }) {
            events.append($0)
        }
        defer { player.reset(); try? FileManager.default.removeItem(at: path) }
        try player.handle(["id": "song", "action": "load", "url": media, "position": 29.0, "autoplay": true])
        try await waitFor { events.contains { $0["event"] as? String == "ended" } }
        XCTAssertEqual(events.last?["paused"] as? Bool, true)
        events.removeAll()
        try player.handle(["id": "song", "action": "play"])
        try await waitFor { events.contains { $0["event"] as? String == "playing" } }
        XCTAssertLessThan(try XCTUnwrap(events.first?["position"] as? Double), 1)

        center.post(name: AVAudioSession.routeChangeNotification, object: nil, userInfo: [
            AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
        ])
        player.sync()
        XCTAssertEqual(events.last?["event"] as? String, "pause")

        try player.handle(["id": "song", "action": "seek", "position": 5.0])
        try await waitFor { events.last?["event"] as? String == "seeked" }
        try player.handle(["id": "song", "action": "play"])
        events.removeAll()
        center.post(name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        try await waitFor { events.contains { $0["event"] as? String == "ready" } }
        player.sync()
        XCTAssertEqual(events.last?["event"] as? String, "pause")
        XCTAssertEqual(try XCTUnwrap(events.last?["position"] as? Double), 5, accuracy: 0.5)
        XCTAssertFalse(events.contains { $0["event"] as? String == "playing" })
    }

    func testPauseDuringRecoveryDoesNotRestartFailedItem() async throws {
        let path = try makeAudio()
        var events: [[String: Any]] = []
        let center = NotificationCenter()
        let item = AVPlayerItem(url: path)
        let player = NativeAudioPlayer(hold: BackgroundHold(), center: center, makeItem: { _ in item }) { events.append($0) }
        defer { player.reset(); try? FileManager.default.removeItem(at: path) }
        try player.handle(["id": "stalled", "action": "load", "url": media, "autoplay": true])
        try await waitFor { events.contains { $0["event"] as? String == "playing" } }
        NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification, object: item)
        XCTAssertEqual(events.last?["event"] as? String, "error")
        XCTAssertEqual(events.last?["paused"] as? Bool, false)

        center.post(name: AVAudioSession.routeChangeNotification, object: nil, userInfo: [
            AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
        ])
        XCTAssertEqual(events.last?["event"] as? String, "pause")
        XCTAssertEqual(events.last?["paused"] as? Bool, true)
        events.removeAll()
        try player.handle(["id": "stalled", "action": "pause"])
        XCTAssertEqual(events.last?["event"] as? String, "pause")
        try player.handle(["id": "stalled", "action": "play"])
        XCTAssertEqual(events.last?["event"] as? String, "resume")
        XCTAssertEqual(events.last?["paused"] as? Bool, false)
        player.sync()
        XCTAssertEqual(events.last?["event"] as? String, "error")
        XCTAssertEqual(events.last?["paused"] as? Bool, false)
        XCTAssertFalse(events.contains { $0["event"] as? String == "playing" })
    }
}
