import AVFoundation
import MediaPlayer
import XCTest
@testable import BitChord

/// No page callbacks drive these tests. The resolver and media bytes are
/// local so they also run on CI when the online playback smoke test skips.
@MainActor
final class NativeQueueTests: XCTestCase {
    private struct Entry {
        let id: String
        let video: String
        let tier: String

        init(_ id: String, _ video: String, tier: String = "context") {
            self.id = id
            self.video = video
            self.tier = tier
        }

        var fields: [String: Any] {
            ["entryId": id, "videoId": video, "title": id, "artist": "Fixture", "duration": 30.0, "tier": tier]
        }
    }

    private let first = Entry("first", "aaaaaaaaaaa")
    private let second = Entry("second", "bbbbbbbbbbb")
    private let third = Entry("third", "ccccccccccc")

    /// Make the result arrive even if the requester cancelled its task.
    @MainActor private final class Gate {
        private var continuations: [CheckedContinuation<Void, Never>] = []
        private var open = false
        private(set) var returned = false
        var pending: Bool { !continuations.isEmpty }

        func wait() async {
            guard !open else { return }
            await withCheckedContinuation { continuations.append($0) }
            returned = true
        }

        func release() {
            open = true
            continuations.forEach { $0.resume() }
            continuations.removeAll()
        }
    }

    @MainActor private final class Fixture {
        let center = NotificationCenter()
        let audio: URL
        var events: [[String: Any]] = []
        var items: [AVPlayerItem] = []
        var requests: [String] = []
        var beforeAnswer: (String) async throws -> Void = { _ in }
        var transitions: [[String: Any]] { events.filter { $0["event"] as? String == "transition" } }

        init() throws {
            audio = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".wav")
            let file = try AVAudioFile(forWriting: audio, settings: [
                AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
            ])
            let samples = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 16000 * 30))
            samples.frameLength = samples.frameCapacity
            samples.floatChannelData?[0].initialize(repeating: 0, count: Int(samples.frameLength))
            try file.write(from: samples)
        }

        deinit { try? FileManager.default.removeItem(at: audio) }

        func player(short: [Entry] = [], radio: NativeAudioPlayer.Radio? = nil) -> NativeAudioPlayer {
            NativeAudioPlayer(hold: BackgroundHold(), center: center, makeItem: { [self] url in
                let item = AVPlayerItem(url: audio)
                if short.contains(where: { $0.video == url.lastPathComponent }) {
                    // AVFoundation itself reaches the boundary and posts the end.
                    item.forwardPlaybackEndTime = CMTime(value: 3, timescale: 2)
                }
                items.append(item)
                return item
            }, resolve: { [self] video, _ in
                requests.append(video)
                try await beforeAnswer(video)
                return try XCTUnwrap(URL(string: "https://rr1.example.googlevideo.com/\(video)"))
            }, radio: radio) { [self] in events.append($0) }
        }

        func queue(_ player: NativeAudioPlayer, _ entries: [Entry], index: Int = 0, mode: String = "off",
                   allowRadio: Bool = false) throws {
            try player.handle(["action": "queue", "id": "session", "sequence": 0, "entryId": entries[index].id,
                               "entries": entries.map(\.fields), "repeat": mode, "autoplay": allowRadio, "allowRadio": allowRadio])
        }

        func start(_ player: NativeAudioPlayer, _ entries: [Entry], index: Int = 0, mode: String = "off",
                   position: Double = 0) async throws {
            let entry = entries[index]
            try player.handle(["action": "load", "id": "session", "entryId": entry.id, "videoId": entry.video,
                               "autoplay": true, "signed": false, "position": position, "title": entry.id, "duration": 30.0])
            try queue(player, entries, index: index, mode: mode)
            try await playing(entry, sequence: 0)
        }

        func playing(_ entry: Entry, sequence: Int) async throws {
            try await waitFor {
                self.events.contains { $0["event"] as? String == "playing" &&
                    $0["sequence"] as? Int == sequence && $0["entryId"] as? String == entry.id }
            }
        }

        func waitFor(file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async throws {
            let deadline = Date().addingTimeInterval(15)
            while !condition() {
                guard Date() < deadline else {
                    let trace = events.suffix(8).map { "\($0["event"] ?? "-") \($0["entryId"] ?? "-") \($0["sequence"] ?? "-")" }
                    XCTFail("Timed out waiting for native playback. Last events \(trace)", file: file, line: line)
                    throw CancellationError()
                }
                try await Task.sleep(nanoseconds: 25_000_000)
            }
        }
    }

    func testRejectsAmbiguousAndStaleQueueSnapshots() {
        let duplicate: [String: Any] = ["entryId": first.id, "entries": [first.fields, first.fields]]
        XCTAssertNil(NativeQueue(duplicate, videoId: first.video))
        let stale: [String: Any] = ["entryId": first.id, "entries": [first.fields, second.fields]]
        XCTAssertNil(NativeQueue(stale, videoId: second.video))
        let invalid = Entry("bad", "not a video")
        let malformed: [String: Any] = ["entryId": first.id, "entries": [first.fields, invalid.fields]]
        XCTAssertNil(NativeQueue(malformed, videoId: first.video))
    }

    func testPlaylistContinuationTakesPriorityOverRepeatAndRadio() throws {
        var options: [String: Any] = ["entryId": first.id, "entries": [first.fields, second.fields],
                                      "repeat": "all", "hasContinuation": true, "autoplay": true, "allowRadio": true]
        var queue = try XCTUnwrap(NativeQueue(options, videoId: first.video))
        XCTAssertEqual(queue.next(automatic: true), 1)
        _ = queue.move(to: 1, forward: true)
        XCTAssertNil(queue.next(automatic: true))
        XCTAssertNil(queue.next(automatic: false))

        options["entryId"] = second.id
        options["repeat"] = "one"
        let single = try XCTUnwrap(NativeQueue(options, videoId: second.video))
        XCTAssertEqual(single.next(automatic: true), 1)
        XCTAssertNil(single.next(automatic: false))
        options["repeat"] = "off"
        var partial = try XCTUnwrap(NativeQueue(options, videoId: second.video))
        XCTAssertTrue(partial.appendRadio([third.fields]).isEmpty)

        options["hasContinuation"] = false
        options["repeat"] = "all"
        let complete = try XCTUnwrap(NativeQueue(options, videoId: second.video))
        XCTAssertEqual(complete.next(automatic: true), 0)
    }

    func testConsumesOnlyEarlierUserEntriesWhenPlaybackReturnsToContextOrAutoplay() throws {
        let added = Entry("added", second.video, tier: "user")
        let duplicate = Entry("duplicate", second.video, tier: "user")
        let upcoming = Entry("upcoming", second.video, tier: "user")
        for tier in ["context", "autoplay"] {
            let resumed = Entry(third.id, third.video, tier: tier)
            let rows = [first, added, duplicate, resumed, upcoming]
            let data: [String: Any] = ["entryId": duplicate.id, "entries": rows.map(\.fields)]
            var queue = try XCTUnwrap(NativeQueue(data, videoId: duplicate.video))
            XCTAssertTrue(queue.consumePlayedUserEntries().isEmpty)
            _ = queue.move(to: 3, forward: true)
            XCTAssertEqual(queue.consumePlayedUserEntries(), [added.id, duplicate.id])
            XCTAssertEqual(queue.entries.map(\.id), [first.id, resumed.id, upcoming.id])
            XCTAssertEqual(queue.current.id, resumed.id)
            XCTAssertEqual(queue.previous, 0)
            XCTAssertEqual(queue.next(automatic: true), 2)
            XCTAssertTrue(queue.consumePlayedUserEntries().isEmpty)
        }
    }

    func testRadioRespectsMusicOnlyAndRepeatAndDoesNotInsertDuplicates() throws {
        var options: [String: Any] = ["entryId": first.id, "entries": [first.fields], "autoplay": true,
                                      "repeat": "off", "allowRadio": true, "musicOnly": true]
        let video = second.fields.merging(["isVideo": true]) { _, value in value }
        let rows = [first.fields, video, third.fields, third.fields]
        var queue = try XCTUnwrap(NativeQueue(options, videoId: first.video))
        let extra = queue.appendRadio(rows)
        XCTAssertEqual(extra.map(\.videoId), [third.video])
        XCTAssertEqual(extra.first?.tier, "autoplay")
        XCTAssertEqual(queue.current.id, first.id)
        XCTAssertEqual(queue.upcoming, 1)
        options["repeat"] = "all"
        var repeating = try XCTUnwrap(NativeQueue(options, videoId: first.video))
        XCTAssertTrue(repeating.appendRadio(rows).isEmpty)
        options["repeat"] = "off"
        options["autoplay"] = false
        var disabled = try XCTUnwrap(NativeQueue(options, videoId: first.video))
        XCTAssertTrue(disabled.appendRadio(rows).isEmpty)
    }

    private func checkLateRadio(stop: ((NativeAudioPlayer, NotificationCenter) -> Void)? = nil) async throws {
        let fixture = try Fixture()
        let gate = Gate()
        let player = fixture.player(short: [first], radio: { [first, second] video, _ in
            guard video == first.video else { return [] }
            await gate.wait()
            return [second.fields]
        })
        defer { gate.release(); player.reset() }
        try await fixture.start(player, [first])
        let item = try XCTUnwrap(fixture.items.first)
        let end = expectation(forNotification: AVPlayerItem.didPlayToEndTimeNotification, object: item)
        fixture.events.removeAll()
        try fixture.queue(player, [first], allowRadio: true)
        player.pageTerminated()
        try await fixture.waitFor { gate.pending }
        await fulfillment(of: [end], timeout: 10)
        try await fixture.waitFor {
            fixture.events.last(where: { $0["event"] as? String != "time" })?["event"] as? String == "waiting"
        }
        stop?(player, fixture.center)
        gate.release()
        try await fixture.waitFor { gate.returned }
        if stop == nil {
            try await fixture.waitFor {
                fixture.events.contains { $0["event"] as? String == "playing" && $0["videoId"] as? String == self.second.video }
            }
            XCTAssertEqual(player.detachedAudio()?["videoId"] as? String, second.video)
            XCTAssertEqual(fixture.transitions.count, 1)
        } else {
            XCTAssertTrue(fixture.transitions.isEmpty)
            let snapshot = try XCTUnwrap(player.detachedAudio())
            XCTAssertEqual(snapshot["sequence"] as? Int, 0)
            XCTAssertEqual(snapshot["videoId"] as? String, first.video)
            XCTAssertEqual(snapshot["paused"] as? Bool, true)
        }
    }

    func testLateRadioAdvancesAfterTheLastItemEndsWhileDetached() async throws {
        try await checkLateRadio()
    }

    func testLateRadioDoesNotOverridePauseOrUnplugAfterTheLastItemEnds() async throws {
        try await checkLateRadio { player, _ in player.remote("pause", nil) }
        try await checkLateRadio { _, center in
            center.post(name: AVAudioSession.routeChangeNotification, object: nil, userInfo: [
                AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
            ])
        }
    }

    func testHistoryProfileIsReturnedOnlyInDetachedSnapshot() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try player.handle(["action": "load", "id": "session", "entryId": first.id, "videoId": first.video,
                           "historyProfile": "profile-a", "autoplay": true])
        try fixture.queue(player, [first, second])
        try await fixture.playing(first, sequence: 0)
        XCTAssertNil(player.detachedAudio())
        player.pageTerminated()
        player.remote("next", nil)
        try await fixture.playing(second, sequence: 1)
        XCTAssertEqual(player.detachedAudio()?["historyProfile"] as? String, "profile-a")
        try player.handle(["action": "attach", "id": "session"])
        XCTAssertNil(player.detachedAudio())
        XCTAssertTrue(fixture.events.allSatisfy { $0["historyProfile"] == nil })
    }

    func testImmediatePagePauseAfterNextAppliesBeforeThePageSeesTheTransition() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first, second])
        try player.handle(["id": "session", "sequence": 0, "action": "next"])
        try player.handle(["id": "session", "sequence": 0, "action": "pause", "revision": 1])
        try await fixture.waitFor {
            fixture.events.contains { $0["event"] as? String == "ready" && $0["sequence"] as? Int == 1 }
        }
        player.sync()
        let state = try XCTUnwrap(fixture.events.last)
        XCTAssertEqual(state["entryId"] as? String, second.id)
        XCTAssertEqual(state["paused"] as? Bool, true)
        XCTAssertEqual(state["revision"] as? Int, 1)
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "playing" && $0["sequence"] as? Int == 1 })
    }

    func testTwoNaturalEndsAdvanceWhileDetachedAndReattachToThePlayingSong() async throws {
        let fixture = try Fixture()
        let player = fixture.player(short: [first, second])
        defer { player.reset() }
        try await fixture.start(player, [first, second, third])
        player.pageTerminated()

        try await fixture.playing(third, sequence: 2)
        try await fixture.waitFor { (player.detachedAudio()?["position"] as? Double ?? 0) > 0.2 }
        let snapshot = try XCTUnwrap(player.detachedAudio())
        XCTAssertEqual(snapshot["entryId"] as? String, third.id)
        XCTAssertEqual(snapshot["videoId"] as? String, third.video)
        XCTAssertEqual(snapshot["paused"] as? Bool, false)
        XCTAssertEqual(snapshot["sequence"] as? Int, 2)
        XCTAssertEqual(snapshot["playedEntryIds"] as? [String], [first.id, second.id])
        XCTAssertNil(snapshot["url"])
        XCTAssertEqual(fixture.transitions.compactMap { $0["entryId"] as? String }, [second.id, third.id])
        XCTAssertEqual(fixture.transitions.compactMap { $0["reason"] as? String }, ["ended", "ended"])
        XCTAssertTrue(fixture.events.allSatisfy { $0["url"] == nil })

        let count = fixture.items.count
        try player.handle(["action": "attach", "id": "session"])
        XCTAssertNil(player.detachedAudio())
        XCTAssertEqual(fixture.events.last?["entryId"] as? String, third.id)
        XCTAssertEqual(fixture.events.last?["event"] as? String, "playing")
        XCTAssertEqual(fixture.items.count, count)
    }

    func testDetachedRemoteControlsDistinguishTwoCopiesOfOneSong() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        let duplicate = Entry("duplicate", first.video)
        try await fixture.start(player, [first, duplicate, third])
        player.pageTerminated()
        XCTAssertTrue(MPRemoteCommandCenter.shared().nextTrackCommand.isEnabled)
        player.remote("next", nil)
        try await fixture.playing(duplicate, sequence: 1)
        XCTAssertEqual(player.detachedAudio()?["entryId"] as? String, duplicate.id)
        XCTAssertTrue(MPRemoteCommandCenter.shared().previousTrackCommand.isEnabled)
        player.remote("previous", nil)
        try await fixture.playing(first, sequence: 2)
        XCTAssertEqual(player.detachedAudio()?["entryId"] as? String, first.id)
        XCTAssertEqual(fixture.transitions.compactMap { $0["reason"] as? String }, ["next", "previous"])
    }

    func testPreviousRestartsTheSameTrackAfterTenSeconds() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first, second], index: 1, position: 15)
        player.pageTerminated()
        player.remote("previous", nil)
        try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "seeked" } }
        XCTAssertEqual(player.detachedAudio()?["entryId"] as? String, second.id)
        XCTAssertLessThan(try XCTUnwrap(player.detachedAudio()?["position"] as? Double), 1)
        XCTAssertTrue(fixture.transitions.isEmpty)
    }

    func testQueueEditDiscardsAnOldPendingPrefetch() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        let gate = Gate()
        defer { gate.release(); player.reset() }
        fixture.beforeAnswer = { [second] video in
            if video == second.video { await gate.wait() }
        }
        try await fixture.start(player, [first, second, third])
        try await fixture.waitFor { gate.pending }
        try fixture.queue(player, [first, third])
        gate.release()
        try await fixture.waitFor { gate.returned }
        player.pageTerminated()
        player.remote("next", nil)
        try await fixture.playing(third, sequence: 1)
        XCTAssertEqual(fixture.transitions.compactMap { $0["entryId"] as? String }, [third.id])
    }

    func testRapidRemoteSkipsOutrunASlowSuccessorAndIgnoreStalePageCommands() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        let gate = Gate()
        defer { gate.release(); player.reset() }
        fixture.beforeAnswer = { [second] video in
            if video == second.video { await gate.wait() }
        }
        try await fixture.start(player, [first, second, third])
        try await fixture.waitFor { gate.pending }
        player.pageTerminated()
        player.remote("next", nil)
        player.remote("next", nil)
        gate.release()
        try await fixture.waitFor { gate.returned }
        try await fixture.playing(third, sequence: 2)
        try player.handle(["id": "session", "sequence": 0, "action": "pause", "revision": 2])
        let snapshot = try XCTUnwrap(player.detachedAudio())
        XCTAssertEqual(snapshot["entryId"] as? String, third.id)
        XCTAssertEqual(snapshot["paused"] as? Bool, false)
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "playing" && $0["entryId"] as? String == second.id })
    }

    func testRepeatOneLoopsOnEndButRemoteNextMovesOn() async throws {
        let fixture = try Fixture()
        let player = fixture.player(short: [first])
        defer { player.reset() }
        try await fixture.start(player, [first, second], mode: "one")
        player.pageTerminated()
        try await fixture.playing(first, sequence: 1)
        player.remote("next", nil)
        try await fixture.playing(second, sequence: 2)
        XCTAssertEqual(fixture.transitions.compactMap { $0["reason"] as? String }, ["repeat", "next"])
    }

    func testRepeatAllDoesNotReinsertPlayedUserEntries() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        let added = Entry("queued", second.video, tier: "user")
        try await fixture.start(player, [first, added, third], index: 2, mode: "all")
        player.pageTerminated()
        player.remote("next", nil)
        try await fixture.playing(first, sequence: 1)
        player.remote("next", nil)
        try await fixture.playing(third, sequence: 2)
        XCTAssertEqual(fixture.transitions.compactMap { $0["entryId"] as? String }, [first.id, third.id])
    }

    func testSleepAfterTrackWinsOverPreparedSuccessor() async throws {
        let fixture = try Fixture()
        let player = fixture.player(short: [first])
        defer { player.reset() }
        try await fixture.start(player, [first, second])
        try await fixture.waitFor { fixture.items.count == 2 }
        _ = try player.sleepTimer(["endsAt": NSNull(), "afterTrack": true])
        player.pageTerminated()
        try await fixture.waitFor { player.detachedAudio()?["paused"] as? Bool == true }
        XCTAssertEqual(try player.sleepTimer()["afterTrack"] as? Bool, false)
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "playing" && $0["entryId"] as? String == second.id })
    }

    func testItemFailureRenewsURLAtTheSamePositionWithoutWebKit() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first], position: 7)
        player.pageTerminated()
        let failed = try XCTUnwrap(fixture.items.first)
        fixture.events.removeAll()
        NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification, object: failed)
        try await fixture.waitFor { fixture.items.count == 2 }
        try await fixture.playing(first, sequence: 0)
        XCTAssertEqual(fixture.requests, [first.video, first.video])
        XCTAssertFalse(fixture.items.last === failed)
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(player.detachedAudio()?["position"] as? Double), 6.9)
        XCTAssertTrue(fixture.transitions.isEmpty)
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "error" })
    }

    func testUnplugDuringURLRenewalPreventsSpeakerPlayback() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        let gate = Gate()
        defer { gate.release(); player.reset() }
        try await fixture.start(player, [first], position: 5)
        player.pageTerminated()
        fixture.beforeAnswer = { _ in await gate.wait() }
        fixture.events.removeAll()
        NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification,
                                        object: try XCTUnwrap(fixture.items.first))
        try await fixture.waitFor { gate.pending }
        fixture.center.post(name: AVAudioSession.routeChangeNotification, object: nil, userInfo: [
            AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
        ])
        gate.release()
        try await fixture.waitFor { gate.returned && fixture.events.contains { $0["event"] as? String == "ready" } }
        player.sync()
        XCTAssertEqual(player.detachedAudio()?["paused"] as? Bool, true)
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "playing" })
    }

    func testExplicitPauseDuringInterruptionAndPendingSkipWinsOverSystemResume() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        let gate = Gate()
        defer { gate.release(); player.reset() }
        fixture.beforeAnswer = { [second] video in
            if video == second.video { await gate.wait() }
        }
        try await fixture.start(player, [first, second])
        try await fixture.waitFor { gate.pending }
        player.pageTerminated()
        player.remote("next", nil)
        fixture.center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue,
        ])
        player.remote("pause", nil)
        fixture.center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.ended.rawValue,
            AVAudioSessionInterruptionOptionKey: AVAudioSession.InterruptionOptions.shouldResume.rawValue,
        ])
        gate.release()
        try await fixture.waitFor {
            fixture.events.contains { $0["event"] as? String == "ready" && $0["entryId"] as? String == self.second.id }
        }
        XCTAssertEqual(player.detachedAudio()?["paused"] as? Bool, true)
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "playing" && $0["entryId"] as? String == second.id })
    }

    func testNaturalAdvanceSkipsAnUnavailableEntryExactlyOnce() async throws {
        let fixture = try Fixture()
        let player = fixture.player(short: [first])
        defer { player.reset() }
        fixture.beforeAnswer = { [second] video in
            if video == second.video { throw NativeStreamError.unavailable }
        }
        try await fixture.start(player, [first, second, third])
        player.pageTerminated()
        try await fixture.playing(third, sequence: 2)
        XCTAssertEqual(fixture.requests, [first.video, second.video, third.video])
        XCTAssertEqual(fixture.transitions.compactMap { $0["reason"] as? String }, ["ended", "skip"])
        XCTAssertEqual(player.detachedAudio()?["playedEntryIds"] as? [String], [first.id])
    }

    func testPrefetchedRefusalDoesNotRetryOrSilentlyAdvance() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        fixture.beforeAnswer = { [second] video in
            if video == second.video { throw NativeStreamError.refused(403) }
        }
        try await fixture.start(player, [first, second, third])
        try await fixture.waitFor { fixture.requests.contains(second.video) }
        player.pageTerminated()
        player.remote("next", nil)
        try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "error" } }
        let refusal = try XCTUnwrap(fixture.events.last { $0["event"] as? String == "error" })
        XCTAssertEqual(refusal["entryId"] as? String, second.id)
        XCTAssertEqual(refusal["status"] as? Int, 403)
        XCTAssertEqual(refusal["terminal"] as? Bool, true)
        XCTAssertEqual(fixture.requests, [first.video, second.video])
        XCTAssertEqual(fixture.items.count, 1)
    }

    func testServerRefusalAndVerificationDoNotRetryOrCreateAnItem() async throws {
        for failure in [NativeStreamError.refused(403), .verification] {
            let fixture = try Fixture()
            let player = fixture.player()
            defer { player.reset() }
            fixture.beforeAnswer = { _ in throw failure }
            try player.handle(["action": "load", "id": "denied", "videoId": first.video, "autoplay": true, "signed": false])
            try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "error" && $0["terminal"] as? Bool == true } }
            XCTAssertEqual(fixture.requests, [first.video])
            XCTAssertTrue(fixture.items.isEmpty)
        }
    }

    func testBufferProgressAllowsSlowSegmentsAndDetectsASilentHang() {
        var progress = BufferProgress()
        XCTAssertFalse(progress.isStuck(position: 29.91, loadedEnd: 30, now: 12))
        XCTAssertFalse(progress.isStuck(position: 29.91, loadedEnd: 30, now: 23, after: 12))
        XCTAssertTrue(progress.isStuck(position: 29.91, loadedEnd: 30, now: 24, after: 12))
        XCTAssertFalse(progress.isStuck(position: 29.91, loadedEnd: 30, now: 54))
        XCTAssertFalse(progress.isStuck(position: 29.91, loadedEnd: 40, now: 60))
        XCTAssertFalse(progress.isStuck(position: 30.45, loadedEnd: 40, now: 118))
        XCTAssertTrue(progress.isStuck(position: 30.45, loadedEnd: 40, now: 178))
    }

    func testReconnectAfterFailureUsesSavedPositionWithoutWebKit() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first], position: 8)
        player.pageTerminated()
        player.networkChanged(available: false, metered: false)
        fixture.events.removeAll()
        NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification,
                                        object: try XCTUnwrap(fixture.items.first))
        try await fixture.waitFor { fixture.events.last?["event"] as? String == "waiting" }
        XCTAssertEqual(fixture.requests, [first.video])
        player.networkChanged(available: true, metered: true)
        try await fixture.playing(first, sequence: 0)
        XCTAssertEqual(fixture.requests, [first.video, first.video])
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(player.detachedAudio()?["position"] as? Double), 7.9)
    }

    func testRepeatedPathChangesShareTheSameRetryBudget() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first])
        player.pageTerminated()
        for attempt in 1...3 {
            player.networkChanged(available: false, metered: false)
            fixture.events.removeAll()
            NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification,
                                            object: try XCTUnwrap(fixture.items.last))
            player.networkChanged(available: true, metered: true)
            if attempt < 3 {
                try await fixture.playing(first, sequence: 0)
            } else {
                try await fixture.waitFor { fixture.events.last?["event"] as? String == "error" }
            }
        }
        XCTAssertEqual(fixture.requests.count, 3)
    }

    func testUnplugBeforeReconnectDoesNotStartOnSpeakers() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first])
        player.pageTerminated()
        player.networkChanged(available: false, metered: false)
        NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification,
                                        object: try XCTUnwrap(fixture.items.first))
        fixture.center.post(name: AVAudioSession.routeChangeNotification, object: nil, userInfo: [
            AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
        ])
        fixture.events.removeAll()
        player.networkChanged(available: true, metered: false)
        player.sync()
        XCTAssertEqual(player.detachedAudio()?["paused"] as? Bool, true)
        XCTAssertEqual(fixture.requests, [first.video])
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "playing" })
        player.remote("play", nil)
        try await fixture.playing(first, sequence: 0)
        XCTAssertEqual(fixture.requests, [first.video, first.video])
    }

    func testMeteredConnectionUsesNativeQueueWithoutSpeculativeMedia() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        player.networkChanged(available: true, metered: true)
        try await fixture.start(player, [first, second])
        player.pageTerminated()
        XCTAssertEqual(fixture.requests, [first.video])
        XCTAssertTrue(player.remote("next", nil))
        try await fixture.playing(second, sequence: 1)
        XCTAssertEqual(fixture.requests, [first.video, second.video])
        XCTAssertFalse(player.remote("next", nil))
    }
}
