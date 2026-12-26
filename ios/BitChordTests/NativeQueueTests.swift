import AVFoundation
import MediaPlayer
import UIKit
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
        let hold = BackgroundHold()
        let audio: URL
        var events: [[String: Any]] = []
        var items: [AVPlayerItem] = []
        var requests: [String] = []
        var signatures: [Bool] = []
        var beforeAnswer: (String) async throws -> Void = { _ in }
        var beforeActivation: () throws -> Void = {}
        var activations = 0
        var transitions: [[String: Any]] { events.filter { $0["event"] as? String == "transition" } }

        init() throws {
            audio = try makeSilentAudioFixture()
        }

        deinit { try? FileManager.default.removeItem(at: audio) }

        func player(short: [Entry] = [], radio: NativeAudioPlayer.Radio? = nil) -> NativeAudioPlayer {
            NativeAudioPlayer(hold: hold, center: center, makeItem: { [self] url in
                let item = AVPlayerItem(url: audio)
                if short.contains(where: { $0.video == url.lastPathComponent }) {
                    // AVFoundation itself reaches the boundary and posts the end.
                    item.forwardPlaybackEndTime = CMTime(value: 3, timescale: 2)
                }
                items.append(item)
                return item
            }, resolve: { [self] video, signed in
                signatures.append(signed)
                requests.append(video)
                try await beforeAnswer(video)
                return try XCTUnwrap(URL(string: "https://rr1.example.googlevideo.com/\(video)"))
            }, radio: radio, activateSession: { [self] in
                activations += 1
                try beforeActivation()
                try AVAudioSession.sharedInstance().setActive(true)
            }) { [self] in events.append($0) }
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

    func testLockDuringFirstLookupPreparesOnlyAnIntendedStart() async throws {
        let fixture = try Fixture()
        let gate = Gate()
        let player = fixture.player()
        defer { gate.release(); player.reset() }
        fixture.beforeAnswer = { _ in await gate.wait() }
        try player.handle(["action": "load", "id": "session", "entryId": first.id,
                           "videoId": first.video, "autoplay": true])
        try await fixture.waitFor { gate.pending }
        XCTAssertEqual(fixture.activations, 0)
        fixture.center.post(name: UIApplication.willResignActiveNotification, object: nil)
        fixture.center.post(name: UIApplication.willResignActiveNotification, object: nil)
        XCTAssertEqual(fixture.activations, 1)
        gate.release()
        try await fixture.playing(first, sequence: 0)
        XCTAssertEqual(fixture.activations, 1, "Don't reacquire audio focus from the background")
        try player.handle(["action": "pause", "id": "session"])
        try player.handle(["action": "load", "id": "paused", "videoId": second.video, "autoplay": false])
        fixture.center.post(name: UIApplication.willResignActiveNotification, object: nil)
        XCTAssertEqual(fixture.activations, 1)
    }

    func testAudioSessionRetryReusesReadyItemAndStopsAfterOneFailure() async throws {
        for succeeds in [true, false] {
            let fixture = try Fixture()
            let player = fixture.player()
            defer { player.reset() }
            var firstTry = true
            fixture.beforeActivation = {
                defer { firstTry = false }
                if firstTry || !succeeds { throw NSError(domain: "test", code: 42) }
            }
            try player.handle(["action": "load", "id": "session", "entryId": first.id,
                               "videoId": first.video, "autoplay": true])
            // A clock tick can immediately follow the playing event.
            try await fixture.waitFor {
                fixture.events.contains { $0["event"] as? String == (succeeds ? "playing" : "error") }
            }
            XCTAssertFalse(fixture.events.contains { $0["event"] as? String == (succeeds ? "error" : "playing") })
            XCTAssertEqual(fixture.requests, [first.video])
            XCTAssertEqual(fixture.activations, 2)
            XCTAssertEqual(fixture.items.count, 1)
        }
    }

    func testUnplugCancelsAudioSessionRetry() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        fixture.beforeActivation = { throw NSError(domain: "test", code: 42) }
        try player.handle(["action": "load", "id": "session", "videoId": first.video, "autoplay": true])
        try await fixture.waitFor { fixture.activations == 1 }
        fixture.center.post(name: AVAudioSession.routeChangeNotification, object: nil, userInfo: [
            AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
        ])
        try await Task.sleep(nanoseconds: 650_000_000)
        XCTAssertEqual(fixture.activations, 1)
        XCTAssertEqual(fixture.events.last?["event"] as? String, "pause")
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "playing" })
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

    func testRadioDenialSurvivesReattachmentAndAdvanceButKeepsQueuedSongs() async throws {
        let fixture = try Fixture()
        let gate = Gate()
        var seeds: [String] = []
        let player = fixture.player(radio: { video, _ in
            seeds.append(video)
            await gate.wait()
            throw NativeStreamError.refused(429)
        })
        defer { gate.release(); player.reset() }
        try await fixture.start(player, [first, second])
        try fixture.queue(player, [first, second], allowRadio: true)
        player.pageTerminated()
        try await fixture.waitFor { gate.pending }
        try player.handle(["id": "session", "action": "attach"])
        gate.release()
        try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "radioDenied" } }
        XCTAssertTrue(fixture.transitions.isEmpty)
        player.pageTerminated()
        XCTAssertEqual(player.detachedAudio()?["radioDenied"] as? Bool, true)
        XCTAssertEqual(player.detachedAudio()?["autoplay"] as? Bool, true)
        NotificationCenter.default.post(name: AVPlayerItem.didPlayToEndTimeNotification,
                                        object: try XCTUnwrap(fixture.items.first))
        try await fixture.playing(second, sequence: 1)
        NotificationCenter.default.post(name: AVPlayerItem.didPlayToEndTimeNotification,
                                        object: try XCTUnwrap(fixture.items.last))
        try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "ended" } }
        XCTAssertEqual(seeds, [first.video])
        XCTAssertEqual(fixture.requests, [first.video, second.video])
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "error" })

        fixture.events.removeAll()
        try await fixture.start(player, [third])
        try fixture.queue(player, [third], allowRadio: true)
        player.pageTerminated()
        try await fixture.waitFor { player.detachedAudio()?["radioDenied"] as? Bool == true }
        XCTAssertEqual(seeds, [first.video, third.video])
    }

    func testSuccessfulManualStationReopensRadioForTheSameSong() async throws {
        let fixture = try Fixture()
        var seeds: [String] = []
        let player = fixture.player(radio: { video, _ in
            seeds.append(video)
            return []
        })
        defer { player.reset() }
        try await fixture.start(player, [first])
        let denied: [String: Any] = ["action": "queue", "id": "session", "sequence": 0, "entryId": first.id,
                                     "entries": [first.fields], "autoplay": true, "allowRadio": false, "radioDenied": true]
        try player.handle(denied)
        try player.handle(["action": "queue", "id": "session", "sequence": 0, "entryId": first.id,
                           "entries": [first.fields, second.fields], "autoplay": true, "allowRadio": true, "radioRevision": 1])
        try player.handle(denied)
        player.pageTerminated()
        try await fixture.waitFor { !seeds.isEmpty }
        XCTAssertEqual(seeds, [first.video])
        XCTAssertNil(player.detachedAudio()?["radioDenied"])
        XCTAssertEqual(player.detachedAudio()?["radioRevision"] as? Int, 1)
        XCTAssertEqual((player.detachedAudio()?["entries"] as? [[String: Any]])?.count, 2)
    }

    func testWebRadioDenialCancelsNativeRefillAndSurvivesQueueUpdates() async throws {
        let fixture = try Fixture()
        let gate = Gate()
        var calls = 0
        let player = fixture.player(radio: { [second] _, _ in
            calls += 1
            await gate.wait()
            return [second.fields]
        })
        defer { gate.release(); player.reset() }
        try await fixture.start(player, [first])
        try fixture.queue(player, [first], allowRadio: true)
        player.pageTerminated()
        try await fixture.waitFor { gate.pending }
        try player.handle(["action": "attach", "id": "session"])
        try player.handle(["action": "queue", "id": "session", "sequence": 0, "entryId": first.id,
                           "entries": [first.fields], "autoplay": true, "allowRadio": false, "radioDenied": true])
        try fixture.queue(player, [first], allowRadio: true)
        player.pageTerminated()
        gate.release()
        try await fixture.waitFor { gate.returned }
        XCTAssertEqual(player.detachedAudio()?["radioDenied"] as? Bool, true)
        NotificationCenter.default.post(name: AVPlayerItem.didPlayToEndTimeNotification,
                                        object: try XCTUnwrap(fixture.items.first))
        try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "ended" } }
        XCTAssertEqual(calls, 1)
        XCTAssertTrue(fixture.transitions.isEmpty)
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
        XCTAssertEqual(snapshot["playedEntryIds"] as? [String], [first.id, second.id, third.id])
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

    func testRepeatingAnAcknowledgedEntryDoesNotRestoreDeletedHistory() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first, second], mode: "one")
        try player.handle(["action": "heard", "id": "session", "sequence": 0, "entryId": first.id])
        NotificationCenter.default.post(name: AVPlayerItem.didPlayToEndTimeNotification,
                                        object: try XCTUnwrap(fixture.items.first))
        try await fixture.playing(first, sequence: 1)
        player.pageTerminated()
        XCTAssertEqual(player.detachedAudio()?["playedEntryIds"] as? [String], [])
        XCTAssertEqual(player.detachedAudio()?["heardCurrent"] as? Bool, true)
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
        XCTAssertEqual(player.detachedAudio()?["playedEntryIds"] as? [String], [first.id, third.id])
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

    func testTapBetweenConnectionsKeepsBothRetriesForTheNewNetwork() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        player.networkChanged(available: false, metered: false)
        try player.handle(["action": "load", "id": "session", "entryId": first.id, "videoId": first.video, "autoplay": true])
        try await fixture.waitFor { fixture.events.last?["event"] as? String == "waiting" }
        XCTAssertTrue(fixture.requests.isEmpty)
        var failures = 2
        fixture.beforeAnswer = { _ in
            if failures > 0 {
                failures -= 1
                throw NativeStreamError.transient
            }
        }
        player.networkChanged(available: true, metered: true)
        try await fixture.playing(first, sequence: 0)
        XCTAssertEqual(fixture.requests, Array(repeating: first.video, count: 3))
        XCTAssertEqual(fixture.items.count, 1)
    }

    func testReplacingAndPausingAnOfflineSelectionDoesNotPlayOnReconnect() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        player.networkChanged(available: false, metered: false)
        for entry in [first, second] {
            try player.handle(["action": "load", "id": entry.id, "entryId": entry.id, "videoId": entry.video, "autoplay": true])
        }
        try player.handle(["action": "pause", "id": second.id])
        player.networkChanged(available: true, metered: false)
        await Task.yield()
        XCTAssertTrue(fixture.requests.isEmpty)
        XCTAssertEqual(fixture.events.last?["event"] as? String, "pause")
        try player.handle(["action": "play", "id": second.id])
        try await fixture.playing(second, sequence: 0)
        XCTAssertEqual(fixture.requests, [second.video])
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
        XCTAssertEqual(fixture.hold.task, .invalid)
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

    func testPrefetchDenialSurvivesNetworkChangeBeforeNaturalEnd() async throws {
        let fixture = try Fixture()
        let player = fixture.player(short: [first])
        defer { player.reset() }
        fixture.beforeAnswer = { [second] video in
            if video == second.video { throw NativeStreamError.refused(403) }
        }
        try await fixture.start(player, [first, second, third])
        try await fixture.waitFor { fixture.requests.contains(second.video) }
        player.pageTerminated()
        player.networkChanged(available: true, metered: true)
        try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "error" } }
        XCTAssertEqual(fixture.events.last?["status"] as? Int, 403)
        XCTAssertEqual(fixture.requests, [first.video, second.video])
    }

    func testReconnectionDoesNotRepeatVerificationOrRateLimitedPrefetch() async throws {
        for error in [NativeStreamError.botCheck, .verification, .refused(429), .clientRejected] {
            let fixture = try Fixture()
            let player = fixture.player()
            defer { player.reset() }
            fixture.beforeAnswer = { [second] video in
                if video == second.video { throw error }
            }
            try await fixture.start(player, [first, second])
            try await fixture.waitFor { fixture.requests.contains(second.video) }
            player.networkChanged(available: false, metered: false)
            player.networkChanged(available: true, metered: false)
            XCTAssertTrue(player.remote("next", nil))
            try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "error" } }
            XCTAssertEqual(fixture.requests, [first.video, second.video])
            XCTAssertEqual(fixture.events.last?["accessDenied"] as? Bool, true)
            XCTAssertEqual(fixture.events.last?["verification"] as? Bool, error == .botCheck || error == .verification)
        }
    }

    func testReturningToWiFiDoesNotPrefetchADeniedDirectSelection() async throws {
        for denial in [NativeStreamError.refused(403), .refused(429), .botCheck, .verification, .ageRestricted] {
            let fixture = try Fixture()
            let player = fixture.player()
            defer { player.reset() }
            fixture.beforeAnswer = { [second] video in
                if video == second.video { throw denial }
            }
            // Metered playback asks for B only when the listener selects it.
            player.networkChanged(available: true, metered: true)
            try await fixture.start(player, [first, second])
            XCTAssertEqual(fixture.requests, [first.video])
            XCTAssertTrue(player.remote("next", nil))
            try await fixture.waitFor {
                fixture.events.contains { $0["event"] as? String == "error" && $0["sequence"] as? Int == 1 }
            }
            XCTAssertTrue(player.remote("previous", nil))
            try await fixture.playing(first, sequence: 2)
            player.networkChanged(available: true, metered: false)
            // Consume the prefetch at the boundary so this assertion cannot
            // pass just because a second lookup has not run yet.
            NotificationCenter.default.post(name: AVPlayerItem.didPlayToEndTimeNotification,
                                            object: try XCTUnwrap(fixture.items.last))
            try await fixture.waitFor {
                fixture.events.contains { $0["event"] as? String == "error" && $0["sequence"] as? Int == 3 }
            }
            XCTAssertEqual(fixture.requests, [first.video, second.video, first.video])

            // A fresh explicit selection after verification is still allowed.
            fixture.beforeAnswer = { _ in }
            try await fixture.start(player, [second])
            XCTAssertEqual(fixture.requests, [first.video, second.video, first.video, second.video])
        }
    }

    func testQueuedWebSkipsCannotResumeAfterUnplugOrSleepExpiry() async throws {
        for sleep in [false, true] {
            let fixture = try Fixture()
            let player = fixture.player()
            defer { player.reset() }
            try await fixture.start(player, [first, second, third], index: 1)
            let original = player.routeRevision
            if sleep {
                _ = try player.sleepTimer(["endsAt": Date().addingTimeInterval(-1).timeIntervalSince1970 * 1000,
                                           "afterTrack": false])
            } else {
                fixture.center.post(name: AVAudioSession.routeChangeNotification, object: nil, userInfo: [
                    AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
                ])
            }
            for action in ["next", "previous"] {
                try player.handle(["id": "session", "action": action, "routeRevision": original])
            }
            player.sync()
            XCTAssertTrue(fixture.transitions.isEmpty)
            XCTAssertEqual(fixture.events.last?["entryId"] as? String, second.id)
            XCTAssertEqual(fixture.events.last?["paused"] as? Bool, true)
            XCTAssertNotEqual(original, player.routeRevision)
            try player.handle(["id": "session", "action": "next", "routeRevision": player.routeRevision])
            try await fixture.playing(third, sequence: 1)
        }
    }

    func testPreviousRestartsButCanLeaveAFailedItemAfterTenSeconds() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        player.networkChanged(available: true, metered: true)
        try await fixture.start(player, [first, second], index: 1, position: 15)
        XCTAssertTrue(player.remote("previous", nil))
        XCTAssertTrue(fixture.events.contains { $0["event"] as? String == "restart" })
        try await fixture.waitFor { fixture.events.contains { $0["event"] as? String == "seeked" } }
        try await fixture.start(player, [first, second], index: 1, position: 15)
        try await fixture.waitFor { fixture.items.count == 2 && (fixture.events.last?["position"] as? Double ?? 0) > 10 }
        fixture.beforeAnswer = { [second] video in
            if video == second.video { throw NativeStreamError.refused(403) }
        }
        NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification,
                                        object: try XCTUnwrap(fixture.items.last))
        try await fixture.waitFor { fixture.events.last?["event"] as? String == "error" }
        XCTAssertTrue(player.remote("previous", nil))
        try await fixture.playing(first, sequence: 1)
    }

    func testConsumedManualRowsSurviveMissedEventsUntilQueueAcknowledgement() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        let manual = Entry("manual", first.video, tier: "user")
        try await fixture.start(player, [first, manual, second, third])
        for (i, row) in [manual, second, third].enumerated() {
            XCTAssertTrue(player.remote("next", nil))
            try await fixture.playing(row, sequence: i + 1)
        }
        XCTAssertEqual(fixture.transitions.last?["dropped"] as? [String], [manual.id])
        XCTAssertEqual(fixture.transitions.last?["previousEntryId"] as? String, second.id)
        try player.handle(["id": "session", "sequence": 3, "action": "queue", "entryId": third.id,
                           "entries": [first, second, third].map(\.fields)])
        player.sync()
        XCTAssertEqual(fixture.events.last?["dropped"] as? [String], [])
    }

    func testHistoryAcknowledgementSurvivesDeletionAndProfileSwitch() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first, second, third])
        try player.handle(["action": "heard", "id": "session", "sequence": 0, "entryId": first.id])
        // Clearing history now must not be undone by a page restart or a pause.
        player.pageTerminated()
        player.remote("pause", nil)
        XCTAssertEqual(player.detachedAudio()?["heardCurrent"] as? Bool, true)
        XCTAssertEqual(player.detachedAudio()?["playedEntryIds"] as? [String], [])
        try player.handle(["action": "attach", "id": "session", "sequence": 0])
        try player.handle(["action": "profile", "id": "session", "profile": "b"])
        player.remote("next", nil)
        try await fixture.playing(second, sequence: 1)
        try player.handle(["action": "profile", "id": "session", "profile": "a"])
        player.pageTerminated()
        XCTAssertEqual(player.detachedAudio()?["historyProfile"] as? String, "b")
        XCTAssertEqual(player.detachedAudio()?["playedEntryIds"] as? [String], [second.id])
        // WebKit has read this snapshot. A remote skip and pause happen
        // before the engine finishes loading and sends its attach command.
        player.remote("next", nil)
        try await fixture.playing(third, sequence: 2)
        player.remote("pause", nil)
        let reply = try player.handle(["action": "attach", "id": "session", "sequence": 1]) as? [String: Any]
        XCTAssertEqual(reply?["historyProfile"] as? String, "a")
        XCTAssertEqual(reply?["playedEntryIds"] as? [String], [third.id])
        XCTAssertEqual(reply?["paused"] as? Bool, true)
        XCTAssertEqual(reply?["sequence"] as? Int, 2)
        XCTAssertNil(player.detachedAudio())
    }

    func testPauseAfterTwoImmediateSkipsStillAppliesToTheLiveDeck() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first, second, third])
        try player.handle(["id": "session", "action": "next"])
        try player.handle(["id": "session", "action": "next"])
        try player.handle(["id": "session", "sequence": 0, "action": "pause", "revision": 1])
        try await fixture.waitFor {
            fixture.events.contains { $0["event"] as? String == "ready" && $0["sequence"] as? Int == 2 }
        }
        player.sync()
        let state = try XCTUnwrap(fixture.events.last)
        XCTAssertEqual(state["entryId"] as? String, third.id)
        XCTAssertEqual(state["paused"] as? Bool, true)
        XCTAssertEqual(state["revision"] as? Int, 1)
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "playing" && $0["sequence"] as? Int == 2 })
        player.pageTerminated()
        try player.handle(["id": "session", "action": "attach", "sequence": 2])
        try player.handle(["id": "session", "action": "play", "sequence": 2, "revision": 2])
        try await fixture.playing(third, sequence: 2)
        try player.handle(["id": "session", "sequence": 0, "action": "pause", "revision": 3])
        player.sync()
        XCTAssertEqual(fixture.events.last?["paused"] as? Bool, false)
    }

    func testSignedRetryStaysWithOneEntryIncludingARepeatedVideo() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        let duplicate = Entry("repeat", first.video)
        try player.handle(["action": "load", "id": "session", "entryId": first.id, "videoId": first.video,
                           "autoplay": true, "signed": true, "hasAccount": true, "duration": 30.0])
        try fixture.queue(player, [first, second, duplicate])
        try await fixture.playing(first, sequence: 0)
        try await fixture.waitFor { fixture.requests.contains(second.video) }
        XCTAssertEqual(fixture.signatures, [true, false])
        try fixture.queue(player, [first, duplicate])
        try await fixture.waitFor { fixture.requests.count >= 3 }
        XCTAssertEqual(fixture.signatures, [true, false, false])
        let failed = try XCTUnwrap(fixture.items.first)
        fixture.events.removeAll()
        NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification, object: failed)
        try await fixture.playing(first, sequence: 0)
        XCTAssertEqual(fixture.signatures[3], true)
    }

    func testDuplicateOfflineFailureWaitsForOneReconnection() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first], position: 8)
        player.pageTerminated()
        player.networkChanged(available: false, metered: false)
        fixture.events.removeAll()
        let item = try XCTUnwrap(fixture.items.first)
        XCTAssertEqual(fixture.hold.task, .invalid)
        for _ in 0..<2 {
            NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification, object: item)
            XCTAssertNotEqual(fixture.hold.task, .invalid)
        }
        XCTAssertEqual(fixture.events.last?["event"] as? String, "waiting")
        player.networkChanged(available: true, metered: true)
        try await fixture.playing(first, sequence: 0)
        XCTAssertEqual(fixture.hold.task, .invalid)
        XCTAssertEqual(fixture.requests, [first.video, first.video])
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(player.detachedAudio()?["position"] as? Double), 7.9)
        XCTAssertEqual(player.detachedAudio()?["paused"] as? Bool, false)
    }

    func testDetachedHistoryIncludesLastSongEvenAfterQueueEnds() async throws {
        let fixture = try Fixture()
        let player = fixture.player(short: [first, second])
        defer { player.reset() }
        try await fixture.start(player, [first, second])
        player.pageTerminated()
        try await fixture.playing(second, sequence: 1)
        try await fixture.waitFor {
            fixture.events.contains { $0["event"] as? String == "ended" && $0["entryId"] as? String == self.second.id }
        }
        XCTAssertEqual(player.detachedAudio()?["playedEntryIds"] as? [String], [first.id, second.id])
    }

    func testPlayingReportsConsumedRowsAndKeepsRemovedHistoryOffTheLiveQueue() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        let manual = Entry("manual", second.video, tier: "user")
        let radio = Entry("mix", third.video, tier: "autoplay")
        try await fixture.start(player, [first, manual, radio])
        player.pageTerminated()
        player.remote("next", nil)
        try await fixture.playing(manual, sequence: 1)
        player.remote("next", nil)
        try await fixture.playing(radio, sequence: 2)
        let event = fixture.events.last { $0["event"] as? String == "playing" }
        XCTAssertEqual(fixture.transitions.last?["priorUserIds"] as? [String], [manual.id])
        XCTAssertEqual(event?["dropped"] as? [String], [manual.id])
        player.remote("pause", nil)
        let snapshot = try XCTUnwrap(player.detachedAudio())
        XCTAssertEqual(snapshot["playedEntryIds"] as? [String], [first.id, manual.id, radio.id])
        let consumed = try XCTUnwrap(snapshot["playedEntries"] as? [[String: Any]])
        XCTAssertEqual(consumed.compactMap { $0["videoId"] as? String }, [second.video])
        let live = try XCTUnwrap(snapshot["entries"] as? [[String: Any]])
        XCTAssertEqual(live.compactMap { $0["entryId"] as? String }, [first.id, radio.id])
    }

    func testResumeAfterPauseCrossesATransitionWithoutReusingRevision() async throws {
        let fixture = try Fixture()
        let player = fixture.player()
        defer { player.reset() }
        try await fixture.start(player, [first, second])
        try player.handle(["id": "session", "action": "next"])
        try player.handle(["id": "session", "action": "pause", "sequence": 0, "revision": 1])
        try await fixture.waitFor {
            fixture.events.contains { $0["event"] as? String == "ready" && $0["sequence"] as? Int == 1 }
        }
        player.sync()
        let revision = try XCTUnwrap(fixture.events.last?["revision"] as? Int)
        XCTAssertEqual(revision, 1)
        // An old command is still rejected. The live page uses the acknowledged revision plus one.
        try player.handle(["id": "session", "action": "play", "sequence": 1, "revision": revision])
        player.sync()
        XCTAssertEqual(fixture.events.last?["paused"] as? Bool, true)
        try player.handle(["id": "session", "action": "play", "sequence": 1, "revision": revision + 1])
        try await fixture.playing(second, sequence: 1)
    }

    func testSignOutInvalidatesSignedStandbyAndPausedInitialSelection() async throws {
        for hasPlayingSong in [true, false] {
            let fixture = try Fixture()
            let profile = String(repeating: "b", count: 64)
            var jar = [try XCTUnwrap(HTTPCookie(properties: [
                .name: "SAPISID", .value: "fixture-only", .domain: ".youtube.com", .path: "/"
            ]))]
            let resolver = NativeStreamResolver(cookieJar: CookieJar(), cookies: { jar })
            let session = await resolver.sessionToken()
            let confirmed = await resolver.confirm(session: try XCTUnwrap(session), channel: "0:own", profile: profile)
            XCTAssertTrue(confirmed)
            let player = NativeAudioPlayer(hold: fixture.hold, center: fixture.center,
                makeItem: { _ in AVPlayerItem(url: fixture.audio) }, resolver: resolver) { fixture.events.append($0) }
            defer { player.reset() }
            if hasPlayingSong {
                try player.handle(["action": "load", "id": "public", "entryId": first.id, "videoId": first.video,
                                   "autoplay": true, "url": "https://rr1.googlevideo.com/public"])
                try await fixture.playing(first, sequence: 0)
            }
            try player.handle(["action": "load", "id": "protected", "entryId": second.id, "videoId": second.video,
                               "url": "https://rr1.googlevideo.com/protected", "signed": true, "autoplay": false,
                               "hasAccount": true, "channelId": "0:own", "playbackProfile": profile])
            try await fixture.waitFor {
                fixture.events.contains { $0["event"] as? String == "ready" && $0["id"] as? String == "protected" }
            }
            jar = []
            _ = await resolver.sessionToken()
            let error = try XCTUnwrap(fixture.events.last { $0["event"] as? String == "error" })
            XCTAssertEqual(error["id"] as? String, "protected")
            XCTAssertEqual(error["verification"] as? Bool, true)
            XCTAssertEqual(error["terminal"] as? Bool, true)
            try player.handle(["action": "play", "id": "protected", "revision": 1])
            player.sync()
            XCTAssertEqual(fixture.events.last?["id"] as? String, hasPlayingSong ? "public" : "protected")
            XCTAssertEqual(fixture.events.last?["event"] as? String, hasPlayingSong ? "playing" : "error")
            XCTAssertFalse(fixture.events.contains { $0["id"] as? String == "protected" && $0["event"] as? String == "playing" })
        }
    }

    func testSignedLookupRetriesASlowCookieReadWithoutUsingTheUncheckedItem() async throws {
        let fixture = try Fixture()
        let gate = Gate()
        let profile = String(repeating: "a", count: 64)
        let jar = [try XCTUnwrap(HTTPCookie(properties: [
            .name: "SAPISID", .value: "fixture-only", .domain: ".youtube.com", .path: "/"
        ]))]
        var stallAfterResponse = false
        let resolver = NativeStreamResolver(cookieJar: CookieJar(), cookies: {
            if stallAfterResponse {
                stallAfterResponse = false
                await gate.wait()
            }
            return jar
        }, fetch: { request in
            let url = try XCTUnwrap(request.url)
            let ok = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            if url.path == "/sw.js_data" { return (try NativeStreamResolverTests.session(), ok) }
            fixture.signatures.append(request.value(forHTTPHeaderField: "Authorization") != nil)
            stallAfterResponse = fixture.signatures.count == 1
            let file = ["url": "https://rr1.googlevideo.com/file", "mimeType": "audio/mp4; codecs=mp4a"]
            let content: [String: Any] = ["playabilityStatus": ["status": "OK"], "streamingData": ["adaptiveFormats": [file]]]
            return (try JSONSerialization.data(withJSONObject: content), ok)
        })
        let session = await resolver.sessionToken()
        let confirmed = await resolver.confirm(session: try XCTUnwrap(session), channel: "0:own", profile: profile)
        XCTAssertTrue(confirmed)
        let player = NativeAudioPlayer(hold: fixture.hold, center: fixture.center, makeItem: { _ in
            let item = AVPlayerItem(url: fixture.audio)
            fixture.items.append(item)
            return item
        }, resolver: resolver) { fixture.events.append($0) }
        defer { gate.release(); player.reset() }
        try player.handle(["action": "load", "id": "session", "entryId": first.id, "videoId": first.video,
                           "autoplay": true, "signed": true, "hasAccount": true, "channelId": "0:own",
                           "playbackProfile": profile])
        try await fixture.waitFor { gate.pending }
        XCTAssertTrue(fixture.items.isEmpty)
        try await fixture.playing(first, sequence: 0)
        XCTAssertEqual(fixture.signatures, [true, true])
        XCTAssertEqual(fixture.items.count, 1)
        XCTAssertFalse(fixture.events.contains { $0["event"] as? String == "error" })
    }

    func testSignOutAfterSingleSignedRetryStillAllowsNextPublicSong() async throws {
        let profile = String(repeating: "a", count: 64)
        let channel = "0:own"
        var jar = [try XCTUnwrap(HTTPCookie(properties: [
            .name: "SAPISID", .value: "fixture-only", .domain: ".youtube.com", .path: "/"
        ]))]
        let fixture = try Fixture()
        let resolver = NativeStreamResolver(cookieJar: CookieJar(), cookies: { jar }) { request in
            let url = try XCTUnwrap(request.url)
            let ok = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            if url.path == "/sw.js_data" { return (try NativeStreamResolverTests.session(), ok) }
            let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(request.httpBody)) as? [String: Any]
            fixture.requests.append(try XCTUnwrap(body?["videoId"] as? String))
            fixture.signatures.append(request.value(forHTTPHeaderField: "Authorization") != nil)
            let file = ["url": "https://rr1.googlevideo.com/file", "mimeType": "audio/mp4; codecs=mp4a"]
            let content: [String: Any] = ["playabilityStatus": ["status": "OK"], "streamingData": ["adaptiveFormats": [file]]]
            return (try JSONSerialization.data(withJSONObject: content), ok)
        }
        let session = await resolver.sessionToken()
        let confirmed = await resolver.confirm(session: try XCTUnwrap(session), channel: channel, profile: profile)
        XCTAssertTrue(confirmed)
        let player = NativeAudioPlayer(hold: BackgroundHold(), center: fixture.center,
            makeItem: { _ in AVPlayerItem(url: fixture.audio) }, resolver: resolver) { fixture.events.append($0) }
        defer { player.reset() }
        player.networkChanged(available: true, metered: true)
        try player.handle(["action": "load", "id": "session", "entryId": first.id, "videoId": first.video,
                           "autoplay": true, "signed": true, "hasAccount": true, "channelId": channel,
                           "playbackProfile": profile, "duration": 30.0])
        try fixture.queue(player, [first, second])
        try await fixture.playing(first, sequence: 0)
        jar = []
        _ = await resolver.sessionToken()
        player.pageTerminated()
        XCTAssertTrue(player.remote("next", nil))
        try await fixture.playing(second, sequence: 1)
        XCTAssertEqual(fixture.requests, [first.video, second.video])
        XCTAssertEqual(fixture.signatures, [true, false])
    }
}
