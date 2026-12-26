import XCTest
@testable import BitChord

@MainActor
final class NativeStreamResolverTests: XCTestCase {
    typealias Object = [String: Any]
    private let video = "example_123"
    private let master = "https://manifest.googlevideo.com/playlist/master.m3u8"
    private let file = "https://rr1.googlevideo.com/file"

    /// Like the public /sw.js_data response, the session tuple contains
    /// nulls and unrelated fields alongside the device-info array.
    static func session() throws -> Data {
        var info = [Any](repeating: NSNull(), count: 17)
        info[13] = "fixture-visitor"
        info[16] = "fixture-web-version"
        let device: [Any] = [info, NSNull(), []]
        let config: [Any] = [device, "unused"]
        let row: [Any] = [0, 0, config]
        return try Data(")]}'\n".utf8) + JSONSerialization.data(withJSONObject: [row])
    }

    private func player(_ streams: Object) throws -> Data {
        try JSONSerialization.data(withJSONObject: [
            "playabilityStatus": ["status": "OK"], "streamingData": streams,
            "videoDetails": ["title": "긴 노래", "author": "아티스트", "lengthSeconds": "2484", "videoId": video,
                             "thumbnail": ["thumbnails": [["url": "https://i.ytimg.com/cover.jpg"]]]]
        ] as Object)
    }

    private func resolver(timeout: UInt64 = 15_000_000_000,
                          answer: @escaping @MainActor (URLRequest) async throws -> (Data, Int)) -> NativeStreamResolver {
        NativeStreamResolver(cookieJar: CookieJar(), timeout: timeout, fetch: { request in
            let url = try XCTUnwrap(request.url)
            let (data, status) = url.path == "/sw.js_data" ? (try Self.session(), 200) : try await answer(request)
            return (data, HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!)
        })
    }

    private func expect(_ error: NativeStreamError, from subject: NativeStreamResolver,
                        file: StaticString = #filePath, line: UInt = #line) async {
        do {
            _ = try await subject.resolveSource(videoId: video, signed: false)
            XCTFail("Expected the resolver to reject the request", file: file, line: line)
        } catch let actual {
            XCTAssertEqual(actual as? NativeStreamError, error, file: file, line: line)
        }
    }

    func testTemporaryPlaylistFailureKeepsHLSOnlyTrackRetryable() async throws {
        let response = try player(["hlsManifestUrl": master])
        let subject = resolver { request in
            if request.url?.host == "www.youtube.com" { return (response, 200) }
            XCTAssertEqual(request.timeoutInterval, 5)
            return (Data(), 503)
        }
        await expect(.transient, from: subject)
    }

    func testReusedSlotDoesNotInheritSignedPlaybackOrRadio() async throws {
        func cookie(_ name: String, _ value: String) throws -> HTTPCookie {
            try XCTUnwrap(HTTPCookie(properties: [
                .name: name, .value: value, .domain: ".youtube.com", .path: "/"
            ]))
        }
        let firstProfile = String(repeating: "a", count: 64)
        let secondProfile = String(repeating: "b", count: 64)
        let slot = "0:own"
        var jar = [try cookie("SAPISID", "first"), try cookie("SID", "a")]
        var sent = 0
        var switchDuringResponse = false
        let response = try player(["adaptiveFormats": [["url": file, "mimeType": "audio/mp4; codecs=mp4a"]]])
        let subject = NativeStreamResolver(cookieJar: CookieJar(), cookies: { jar }) { request in
            let url = try XCTUnwrap(request.url)
            let http = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            if url.path == "/sw.js_data" { return (try Self.session(), http) }
            sent += 1
            if switchDuringResponse { jar = [] }
            return (response, http)
        }
        let sessionA = await subject.sessionToken()
        let a = try XCTUnwrap(sessionA)
        XCTAssertNil(subject.identity(channel: slot, profile: firstProfile))
        let confirmed = await subject.confirm(session: a, channel: slot, profile: firstProfile)
        XCTAssertTrue(confirmed)
        let first = try XCTUnwrap(subject.identity(channel: slot, profile: firstProfile))
        jar.append(try cookie("SIDCC", "rotating"))
        jar.reverse()
        try await subject.validate(first)
        _ = try await subject.resolveSource(videoId: video, signed: true, identity: first)
        XCTAssertEqual(sent, 1)

        // No change callback has arrived. The exact jar used when sending
        // must reject the old profile even though the slot stayed 0:own.
        jar = [try cookie("SAPISID", "second"), try cookie("SID", "b")]
        do {
            _ = try await subject.resolveSource(videoId: video, signed: true, identity: first)
            XCTFail("Used a reassigned login slot")
        } catch { XCTAssertEqual(error as? NativeStreamError, .verification) }
        XCTAssertFalse(subject.isCurrent(first))
        XCTAssertEqual(sent, 1)
        let stale = await subject.confirm(session: a, channel: slot, profile: firstProfile)
        XCTAssertFalse(stale)
        let sessionB = await subject.sessionToken()
        let b = try XCTUnwrap(sessionB)
        XCTAssertNotEqual(a, b)
        let confirmedB = await subject.confirm(session: b, channel: slot, profile: secondProfile)
        XCTAssertTrue(confirmedB)
        let second = try XCTUnwrap(subject.identity(channel: slot, profile: secondProfile))
        do {
            _ = try await subject.radio(videoId: video, identity: first)
            XCTFail("Requested a mix as the wrong account")
        } catch { XCTAssertEqual(error as? NativeStreamError, .verification) }
        XCTAssertEqual(sent, 1)
        _ = try await subject.resolveSource(videoId: video, signed: true, identity: second)
        XCTAssertEqual(sent, 2)

        // Sign out between sending the request and processing the response.
        switchDuringResponse = true
        do {
            _ = try await subject.resolveSource(videoId: video, signed: true, identity: second)
            XCTFail("Accepted a stale response")
        } catch { XCTAssertEqual(error as? NativeStreamError, .verification) }
        XCTAssertFalse(subject.isCurrent(second))
        XCTAssertEqual(sent, 3)
    }

    func testPreparedSongCannotHangOrUseALateCookieSnapshot() async throws {
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .name: "SAPISID", .value: "fixture", .domain: ".youtube.com", .path: "/"
        ]))
        var delayed: CheckedContinuation<[HTTPCookie], Never>?
        var stall = false
        let subject = NativeStreamResolver(cookieJar: CookieJar(), timeout: 100_000_000, cookies: {
            if stall { return await withCheckedContinuation { delayed = $0 } }
            return [cookie]
        })
        let token = await subject.sessionToken()
        let confirmed = await subject.confirm(session: try XCTUnwrap(token), channel: "0:own",
                                              profile: String(repeating: "a", count: 64))
        XCTAssertTrue(confirmed)
        let identity = try XCTUnwrap(subject.currentIdentity)
        stall = true
        do {
            try await subject.validate(identity)
            XCTFail("Accepted an unchecked item")
        } catch { XCTAssertEqual(error as? NativeStreamError, .transient) }
        stall = false
        try await subject.validate(identity)
        // A late answer from the stalled read must not replace a new one.
        try XCTUnwrap(delayed).resume(returning: [])
        await Task.yield()
        XCTAssertTrue(subject.isCurrent(identity))
        delayed = nil
        stall = true
        let cancelled = Task { try await subject.validate(identity) }
        await Task.yield()
        cancelled.cancel()
        do {
            try await cancelled.value
            XCTFail("Used a cancelled cookie check")
        } catch { XCTAssertTrue(error is CancellationError) }
        delayed?.resume(returning: [])
        XCTAssertTrue(subject.isCurrent(identity))
    }

    func testSlowCookieBeforeRequestNeverSendsOrInvalidatesTheSignedSelection() async throws {
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .name: "SAPISID", .value: "fixture", .domain: ".youtube.com", .path: "/"
        ]))
        var stall = false
        var sent = 0
        let subject = NativeStreamResolver(cookieJar: CookieJar(), timeout: 100_000_000, cookies: {
            if stall {
                try? await Task.sleep(nanoseconds: 500_000_000)
                return []
            }
            return [cookie]
        }) { request in
            let url = try XCTUnwrap(request.url)
            let ok = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            if url.path == "/sw.js_data" { return (try Self.session(), ok) }
            sent += 1
            XCTAssertNotNil(request.value(forHTTPHeaderField: "Authorization"))
            return (Data("{}".utf8), ok)
        }
        let token = await subject.sessionToken()
        let confirmed = await subject.confirm(session: try XCTUnwrap(token), channel: "0:own",
                                              profile: String(repeating: "c", count: 64))
        XCTAssertTrue(confirmed)
        let identity = try XCTUnwrap(subject.currentIdentity)
        stall = true
        do {
            _ = try await subject.youtube(player: true, body: [:], identity: identity)
            XCTFail("Sent without a verified cookie snapshot")
        } catch { XCTAssertEqual(error as? NativeStreamError, .transient) }
        XCTAssertEqual(sent, 0)
        stall = false
        _ = try await subject.youtube(player: true, body: [:], identity: identity)
        XCTAssertEqual(sent, 1)
        XCTAssertTrue(subject.isCurrent(identity))
    }

    func testSignedHeadersStayOnYouTubeAndUseSelectedChannel() throws {
        XCTAssertFalse(NativeStreamResolver.permitsChannel("2:own", prefs: ["connected": false]))
        XCTAssertFalse(NativeStreamResolver.permitsChannel("2:own", prefs: ["selectedChannelId": "2:brand"]))
        XCTAssertTrue(NativeStreamResolver.permitsChannel("2:brand", prefs: ["selectedChannelId": "2:brand"]))
        XCTAssertTrue(NativeStreamResolver.permitsChannel("2:own", prefs: nil))
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .name: "SAPISID", .value: "fixture", .domain: ".youtube.com", .path: "/"
        ]))
        var request = URLRequest(url: URL(string: "https://www.youtube.com/youtubei/v1/player")!)
        XCTAssertThrowsError(try NativeStreamResolver.authorize(&request, channel: "0:own", cookies: []))
        XCTAssertThrowsError(try NativeStreamResolver.authorize(&request, channel: "2:bad\n", cookies: [cookie]))
        try NativeStreamResolver.authorize(&request, channel: "2:brand", cookies: [cookie])
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Goog-AuthUser"), "2")
        XCTAssertEqual(request.value(forHTTPHeaderField: "X-Goog-PageId"), "brand")
        XCTAssertTrue(request.value(forHTTPHeaderField: "Authorization")?.hasPrefix("SAPISIDHASH ") == true)
        try NativeStreamResolver.authorize(&request, channel: "2:own", cookies: [cookie])
        XCTAssertNil(request.value(forHTTPHeaderField: "X-Goog-PageId"))
        var media = URLRequest(url: URL(string: master)!)
        XCTAssertThrowsError(try NativeStreamResolver.authorize(&media, channel: "2:own", cookies: [cookie]))
        XCTAssertNil(media.value(forHTTPHeaderField: "Cookie"))
    }

    func testDefaultAACPlaylistAndPlayerMetadata() async throws {
        let data = try player(["hlsManifestUrl": master])
        let playlist = """
        #EXTM3U
        #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="low",DEFAULT=YES,URI="low.m3u8"
        #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="high",DEFAULT=NO,URI="dub.m3u8"
        #EXT-X-MEDIA:URI="audio.m3u8?x=1%2C2",TYPE=AUDIO,GROUP-ID="high",NAME="원곡, stereo",DEFAULT=YES
        #EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="avc1.123,mp4a.40.5",AUDIO="low"
        video.m3u8
        #EXT-X-STREAM-INF:BANDWIDTH=400000,CODECS="avc1.123,mp4a.40.2",AUDIO="high"
        video-hd.m3u8
        """.replacingOccurrences(of: "\n", with: "\r\n")
        let subject = resolver { request in
            XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            if request.url?.host == "www.youtube.com" {
                let body = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? Object
                let client = (body?["context"] as? Object)?["client"] as? Object
                XCTAssertEqual(body?["videoId"] as? String, self.video)
                XCTAssertEqual(client?["visitorData"] as? String, "fixture-visitor")
                XCTAssertEqual(client?["clientName"] as? String, "VISIONOS")
                return (data, 200)
            }
            XCTAssertEqual(request.url?.absoluteString, self.master)
            XCTAssertNil(request.value(forHTTPHeaderField: "Origin"))
            return (Data(playlist.utf8), 200)
        }
        let source = try await subject.resolveSource(videoId: video, signed: false)
        XCTAssertEqual(source.title, "긴 노래")
        XCTAssertEqual(source.artist, "아티스트")
        XCTAssertEqual(source.duration, 2484)
        XCTAssertEqual(source.artwork, "https://i.ytimg.com/cover.jpg")
        XCTAssertEqual(source.url.absoluteString, "https://manifest.googlevideo.com/playlist/audio.m3u8?x=1%2C2")
        let unsafe = playlist.replacingOccurrences(of: "audio.m3u8?x=1%2C2", with: "https://r.googlevideo.com.evil.invalid/bad")
        let safe = NativeStreamResolver.audioPlaylist(unsafe, base: URL(string: master)!)
        XCTAssertEqual(safe?.lastPathComponent, "low.m3u8")
        XCTAssertNil(NativeStreamResolver.audioPlaylist(unsafe.replacingOccurrences(of: "YES", with: "NO"), base: URL(string: master)!))
    }

    func testFailedPlaylistMayUseOnlyAnAllowedOriginalAACFile() async throws {
        let mime = "audio/mp4; codecs=\"mp4a.40.2\""
        let formats: [Object] = [
            ["mimeType": mime, "url": file, "bitrate": 128000, "audioTrack": ["audioIsDefault": true]],
            ["mimeType": mime, "url": file + "/drc", "bitrate": 192000, "isDrc": true],
            ["mimeType": mime, "url": file + "/dub", "bitrate": 192000, "audioTrack": ["audioIsDefault": false]],
            ["mimeType": mime, "url": "https://untrusted.invalid/a", "bitrate": 256000],
            ["mimeType": "audio/webm", "url": file + "/opus", "bitrate": 512000]
        ]
        let response = try player(["adaptiveFormats": formats, "hlsManifestUrl": master])
        let subject = resolver { request in
            if request.url?.host == "www.youtube.com" { return (response, 200) }
            XCTAssertEqual(request.timeoutInterval, 2.5)
            throw URLError(.timedOut)
        }
        let source = try await subject.resolveSource(videoId: video, signed: false)
        XCTAssertEqual(source.url.absoluteString, file)
        let encrypted = try player(["adaptiveFormats": [["mimeType": mime, "signatureCipher": "fixture"]]])
        await expect(.unsupportedFormat, from: resolver { _ in (encrypted, 200) })
    }

    func testRefusalsDoNotRetryOrFallBackToAnotherMediaURL() async throws {
        let response = try player(["hlsManifestUrl": master, "adaptiveFormats": [["url": file, "mimeType": "audio/mp4; codecs=mp4a"]]])
        for status in [401, 403, 429] {
            var count = 0
            let subject = resolver { request in
                count += 1
                return request.url?.host == "www.youtube.com" ? (response, 200) : (Data(), status)
            }
            await expect(.refused(status), from: subject)
            XCTAssertEqual(count, 2)
        }
        let reasons: [(String, String, NativeStreamError)] = [
            ("LOGIN_REQUIRED", "Sign in to confirm you’re not a bot", .botCheck),
            ("LOGIN_REQUIRED", "Sign in to continue", .verification),
            ("LOGIN_REQUIRED", "Sign in to confirm your age", .ageRestricted),
            ("LOGIN_REQUIRED", "This video is private", .unavailable),
            ("AGE_VERIFICATION_REQUIRED", "", .ageRestricted),
            ("UNPLAYABLE", "Unavailable in your country", .unavailable)
        ]
        for (status, reason, expected) in reasons {
            let object = ["playabilityStatus": ["status": status, "reason": reason]]
            let data = try JSONSerialization.data(withJSONObject: object)
            await expect(expected, from: resolver { _ in (data, 200) })
        }
    }

    func testPlayerAndRadioStopOnAccessErrorsInsideSuccessfulHTTPResponses() async throws {
        let cases: [(Object, NativeStreamError)] = [
            (["playabilityStatus": ["status": "UNPLAYABLE", "reason": "The page needs to be reloaded."]], .clientRejected),
            (["playabilityStatus": ["status": "ERROR", "reason": "The following content is not available on this app"]], .clientRejected),
            (["error": ["code": "401"]], .refused(401)),
            (["error": ["status": "PERMISSION_DENIED"]], .refused(403)),
            (["error": ["code": 429]], .refused(429)),
            (["error": ["message": "Verify it's you"]], .verification),
            (["playabilityStatus": ["status": "LOGIN_REQUIRED"]], .verification),
            (["playabilityStatus": ["status": "ERROR", "reason": "Confirm you're not a bot"]], .botCheck)
        ]
        for (var body, expected) in cases {
            // Without the refusal an empty mix would trigger a second /next.
            body["contents"] = ["twoColumnWatchNextResults": Object()]
            let data = try JSONSerialization.data(withJSONObject: body)
            var calls: [String] = []
            let subject = resolver { request in
                calls.append(try XCTUnwrap(request.url?.lastPathComponent))
                return (data, 200)
            }
            await expect(expected, from: subject)
            do {
                _ = try await subject.radio(videoId: video)
                XCTFail("Ignored a radio refusal")
            } catch { XCTAssertEqual(error as? NativeStreamError, expected) }
            XCTAssertEqual(calls, ["player", "next"])
        }
    }

    func testEmptyMixWithoutRefusalStillLooksUpRelatedVideos() async throws {
        var calls = 0
        let data = try JSONSerialization.data(withJSONObject: ["contents": ["twoColumnWatchNextResults": Object()]])
        let subject = resolver { _ in
            calls += 1
            return (data, 200)
        }
        let rows = try await subject.radio(videoId: video)
        XCTAssertTrue(rows.isEmpty)
        XCTAssertEqual(calls, 2)
    }

    func testTwoListenersShareOneLookupButCancellationIsIndependent() async throws {
        var calls = 0
        let response = try player(["adaptiveFormats": [["url": file, "mimeType": "audio/mp4; codecs=mp4a"]]])
        let subject = resolver { _ in
            calls += 1
            try await Task.sleep(nanoseconds: 80_000_000)
            return (response, 200)
        }
        let first = Task { try await subject.resolveSource(videoId: video, signed: false) }
        let second = Task { try await subject.resolveSource(videoId: video, signed: false) }
        try await Task.sleep(nanoseconds: 10_000_000)
        first.cancel()
        do { _ = try await first.value; XCTFail("Cancelled request returned a source") }
        catch { XCTAssertTrue(error is CancellationError) }
        let source = try await second.value
        XCTAssertEqual(source.url.absoluteString, file)
        XCTAssertEqual(calls, 1)
        _ = try await subject.resolveSource(videoId: video, signed: false)
        XCTAssertEqual(calls, 2, "A later refresh needs a fresh URL")
    }

    func testWarmSessionAndRapidSelectionsShareOnlyThePublicBootstrap() async throws {
        var paths: [String] = []
        var visitorCalls = 0
        let response = try player(["adaptiveFormats": [["url": file, "mimeType": "audio/mp4; codecs=mp4a"]]])
        let subject = NativeStreamResolver(cookieJar: CookieJar(), cookies: {
            XCTFail("A public warm-up must not read the cookie jar")
            return []
        }) { request in
            let url = try XCTUnwrap(request.url)
            paths.append(url.path)
            XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
            let ok = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            if url.path == "/sw.js_data" {
                visitorCalls += 1
                try await Task.sleep(nanoseconds: 150_000_000)
                return (try Self.session(), ok)
            }
            return (response, ok)
        }
        let warming = Task { await subject.warmSession() }
        let cancelled = Task { try await subject.resolveSource(videoId: "aaaaaaaaaaa", signed: false) }
        let last = Task { try await subject.resolveSource(videoId: video, signed: false) }
        try await Task.sleep(nanoseconds: 20_000_000)
        cancelled.cancel()
        _ = await cancelled.result
        await warming.value
        _ = try await last.value
        await subject.warmSession()
        XCTAssertEqual(visitorCalls, 1)
        XCTAssertEqual(paths, ["/sw.js_data", "/youtubei/v1/player"])
        _ = try await subject.resolveSource(videoId: video, signed: false)
        XCTAssertEqual(paths, ["/sw.js_data", "/youtubei/v1/player", "/youtubei/v1/player"])
    }

    func testFailedWarmupDoesNotPoisonFirstTapOrStartAPlayer() async throws {
        var paths: [String] = []
        let response = try player(["adaptiveFormats": [["url": file, "mimeType": "audio/mp4; codecs=mp4a"]]])
        let subject = NativeStreamResolver(cookieJar: CookieJar(), fetch: { request in
            let url = try XCTUnwrap(request.url)
            paths.append(url.path)
            if paths.count == 1 { throw URLError(.networkConnectionLost) }
            let ok = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            return (url.path == "/sw.js_data" ? try Self.session() : response, ok)
        })
        await subject.warmSession()
        await subject.warmSession()
        XCTAssertEqual(paths, ["/sw.js_data"])
        _ = try await subject.resolveSource(videoId: video, signed: false)
        XCTAssertEqual(paths, ["/sw.js_data", "/sw.js_data", "/youtubei/v1/player"])
    }

    func testTimeoutIsBoundedAndNextLookupCanStart() async throws {
        var calls = 0
        let subject = resolver(timeout: 50_000_000) { _ in
            calls += 1
            try await Task.sleep(nanoseconds: 2_000_000_000)
            return (Data(), 200)
        }
        await expect(.transient, from: subject)
        await expect(.transient, from: subject)
        XCTAssertEqual(calls, 2)
    }

    func testNativeRadioExcludesSeedDuplicateLiveAndArtistOverflow() async throws {
        func item(_ id: String, _ title: String, artist: String = "Artist - Topic", live: Bool = false) -> Object {
            ["playlistPanelVideoRenderer": ["videoId": id, "title": ["simpleText": title],
                "shortBylineText": ["runs": [["text": artist]]], "lengthText": ["simpleText": "1:01:05"],
                "thumbnailOverlays": [["thumbnailOverlayTimeStatusRenderer": ["style": live ? "LIVE" : "DEFAULT"]]]] as Object]
        }
        let rows = [item(video, "Seed", artist: "Seed Artist"), item("testitem001", "Song"),
                    item("testitem002", "Song (Official Audio)"), item("testitem003", "Live", live: true),
                    item("testitem004", "Second"), item("testitem005", "Third")]
        let watch: Object = ["playlist": ["playlist": ["contents": rows]]]
        let data = try JSONSerialization.data(withJSONObject: ["contents": ["twoColumnWatchNextResults": watch]])
        let subject = resolver { request in
            XCTAssertEqual(request.url?.lastPathComponent, "next")
            return (data, 200)
        }
        let result = try await subject.radio(videoId: video)
        XCTAssertEqual(result.compactMap { $0["videoId"] as? String }, ["testitem001", "testitem004"])
        XCTAssertEqual(result.first?["duration"] as? Double, 3665)
        XCTAssertEqual(result.first?["isVideo"] as? Bool, false)
    }
}
