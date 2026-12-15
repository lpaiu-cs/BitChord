import WebKit
import XCTest
@testable import BitChord

/// Runs in the app on a simulator (ios.yml on CI): the page loads from the
/// bundle, the bridge answers it, the proxy carries requests with their
/// bodies, and a track starts. YouTube may refuse a CI machine's address
/// outright ("confirm you're not a bot"); that skips the playback test rather
/// than failing it.
@MainActor
final class SmokeTests: XCTestCase {
    private var controller: WebViewController!

    override func setUp() async throws {
        controller = try await appController()
        try await waitFor("document.readyState === 'complete' && !!window.bitchordIOS", timeout: 60)
    }

    func testPageRunsInTheApp() async throws {
        let origin = try await evaluate("return location.origin") as? String
        XCTAssertEqual(origin, "bitchord://app")
        let flag = try await evaluate("return window.bitchordIOS.platform") as? String
        XCTAssertEqual(flag, "ios")
    }

    func testDiscordSeesOneSafari() async throws {
        // The web view says it's Safari, as the sign-in sheets do, and the bridge
        // describes the same browser to Discord (web/ios-bridge/src/shim.ts).
        let page = try await evaluate("return navigator.userAgent") as? String
        let bridge = try await evaluate("return navigator.userAgent", in: controller.bridgeWorld) as? String
        XCTAssertEqual(bridge, page, "the bridge describes another browser than the web view is")
        XCTAssertTrue(page?.hasSuffix(" " + SheetBrowser.safariApplicationName) == true, page ?? "no answer")
        XCTAssertTrue(page?.contains("(iPhone;") == true, page ?? "no answer")
    }

    func testAppOriginIsASecureContext() async throws {
        // crypto.subtle signs the YouTube session (SAPISIDHASH) and Spotify's TOTP; randomUUID needs it too.
        let answer = try await evaluate("return [window.isSecureContext, typeof crypto.subtle, typeof crypto.randomUUID].join(',')") as? String
        XCTAssertEqual(answer, "true,object,function")
    }

    func testBridgeAnswersPing() async throws {
        let answer = try await bridgeCall("ping")
        XCTAssertEqual(answer["ok"] as? Bool, true, "ping: \(answer)")
        let result = answer["result"] as? [String: Any]
        XCTAssertNotNil(result?["version"], "ping: \(answer)")
    }

    func testBridgeReadsTheSignedOutSession() async throws {
        // Reads cookies and storage through the shim; signed out, it must still answer.
        let answer = try await bridgeCall("yt.authState", params: ["refresh": true])
        XCTAssertEqual(answer["ok"] as? Bool, true, "yt.authState: \(answer)")
    }

    func testProxyCarriesPostBodies() async throws {
        let body = try await evaluate("""
            const response = await fetch('https://postman-echo.com/post', {
              method: 'POST',
              headers: { 'Content-Type': 'text/plain' },
              body: 'bitchord-body-check',
            });
            return response.status + ' ' + (await response.text());
            """) as? String
        guard let body else { return XCTFail("no answer") }
        if body.hasPrefix("5") { throw XCTSkip("postman-echo.com is down: \(body.prefix(80))") }
        XCTAssertTrue(body.hasPrefix("200 "), body)
        XCTAssertTrue(body.contains("bitchord-body-check"), "the body didn't reach the server: \(body.prefix(300))")
    }

    func testOnlyTheBridgeGetsCookies() async throws {
        let store = controller.webView.configuration.websiteDataStore.httpCookieStore
        let cookie = HTTPCookie(properties: [.domain: "postman-echo.com", .path: "/", .name: "bc_jar", .value: "signed-in", .secure: "TRUE"])!
        await store.setCookie(cookie)
        defer { Task { await store.deleteCookie(cookie) } }

        // A page script calls the proxy itself, past the page's fetch shim, asking
        // for cookies and setting one, with a made-up key; it gets neither.
        let page = try await evaluate("""
            const response = await fetch('/__bc/net?u=' + encodeURIComponent('https://postman-echo.com/headers'), {
              headers: { 'X-Bc-Credentials': 'include', 'X-Bc-Cookie': 'sp_dc=from-the-page', 'X-Bc-Key': 'guess' },
            });
            return response.status + ' ' + (await response.text());
            """) as? String
        guard let page else { return XCTFail("no answer") }
        if page.hasPrefix("5") { throw XCTSkip("postman-echo.com is down: \(page.prefix(80))") }
        XCTAssertTrue(page.hasPrefix("200 "), page)
        XCTAssertFalse(page.contains("signed-in"), "the page's request carried the app's cookies: \(page.prefix(400))")
        XCTAssertFalse(page.contains("from-the-page"), "the page set a Cookie: \(page.prefix(400))")

        // The bridge's signed-in request gets the jar; a session rule's Cookie (Spotify's sp_dc) goes out as set.
        let bridge = try await evaluate("""
            const jar = await (await fetch('https://postman-echo.com/headers', { credentials: 'include' })).text();
            await browser.declarativeNetRequest.updateSessionRules({
              removeRuleIds: [9901],
              addRules: [{ id: 9901, priority: 1, condition: { urlFilter: '||postman-echo.com/headers' },
                action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Cookie', operation: 'set', value: 'sp_dc=from-a-rule' }] } }],
            });
            const rule = await (await fetch('https://postman-echo.com/headers', { credentials: 'omit' })).text();
            await browser.declarativeNetRequest.updateSessionRules({ removeRuleIds: [9901] });
            return jar + '\\n' + rule;
            """, in: controller.bridgeWorld) as? String
        XCTAssertTrue(bridge?.contains("signed-in") == true, "the bridge's signed-in request had no cookies: \(bridge?.prefix(400) ?? "no answer")")
        XCTAssertTrue(bridge?.contains("sp_dc=from-a-rule") == true, "the rule's Cookie didn't go out: \(bridge?.prefix(600) ?? "no answer")")
    }

    func testTheProxyIsNeverAPage() async throws {
        _ = try await evaluate("location.href = '/__bc/net?u=' + encodeURIComponent('https://example.com/'); return true")
        try await Task.sleep(nanoseconds: 3_000_000_000)
        let path = try await evaluate("return location.pathname") as? String
        XCTAssertNotEqual(path, "/__bc/net", "a proxied page opened at the app's origin")
    }

    func testProxyReachesInnerTube() async throws {
        let answer = try await evaluate("""
            const response = await fetch('https://music.youtube.com/youtubei/v1/music/get_search_suggestions?prettyPrint=false', {
              method: 'POST',
              headers: { 'Content-Type': 'text/plain' },
              body: JSON.stringify({
                context: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20251201.01.00', hl: 'en', gl: 'US' } },
                input: 'bohemian',
              }),
            });
            return response.status + ' ' + response.url + ' ' + (await response.text()).length;
            """) as? String
        XCTAssertTrue(answer?.hasPrefix("200 https://music.youtube.com/") == true, answer ?? "no answer")
    }

    func testRetrySameSongSearch() async throws {
        // A successful HTTP response can still contain no songs. Preserve
        // the query and make the very next explicit submission a real fetch.
        controller.webView.load(URLRequest(url: URL(string: "bitchord://app/search?retry=1")!))
        try await waitFor("location.search === '?retry=1' && !!document.querySelector('input[type=search]')", timeout: 30)
        _ = try await evaluate("""
            const original = window.fetch;
            window.attempts = 0;
            window.fetch = async (input, init) => {
              const url = new URL(input.url ?? input, location.href);
              if (url.pathname !== '/youtubei/v1/search' || !String(init?.body).includes('노래 재시도'))
                return original(input, init);
              const count = ++window.attempts;
              if (count === 1) return new Response('', {status: 503});
              const video = {videoRenderer: {videoId: 'testsearch1', title: {simpleText: '다시 찾은 곡'},
                             thumbnail: {thumbnails: []}, ownerText: {runs: [{text: '테스트'}]}}};
              const section = {itemSectionRenderer: {contents: count === 2 ? [] : [video]}};
              return Response.json({contents: {sectionListRenderer: {contents: [section]}}});
            };
            const input = document.querySelector('input[type=search]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '노래 재시도');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
            """)
        let submit = "document.querySelector('form[role=search]').requestSubmit(); return true"
        _ = try await evaluate(submit)
        try await waitFor("window.attempts === 1 && !!document.querySelector('[role=alert]')", timeout: 8)
        _ = try await evaluate(submit)
        try await waitFor("window.attempts === 2 && document.body.innerText.includes('No results')", timeout: 8)
        _ = try await evaluate("Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Try Again').click(); return true")
        try await waitFor("window.attempts === 3 && document.body.innerText.includes('다시 찾은 곡')", timeout: 8)
        let query = try await evaluate("return document.querySelector('input[type=search]').value") as? String
        XCTAssertEqual(query, "노래 재시도")
    }


    func testYouTubeDiscovery() async throws {
        controller.webView.load(URLRequest(url: URL(string: "bitchord://app/search")!))
        try await waitFor("location.pathname === '/search' && !location.search && !!document.querySelector('input[type=search]')", timeout: 30)
        _ = try await evaluate("""
            const input = document.querySelector('input[type=search]');
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '아이유 밤편지');
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return true;
            """)
        try await waitFor("!!document.querySelector('[role=option]')", timeout: 20)
        let suggestions = try await evaluate("return document.querySelector('[role=listbox]').innerText") as? String
        XCTAssertTrue(suggestions?.contains("아이유") == true, suggestions ?? "No completions")
        _ = try await evaluate("document.querySelector('form[role=search]').requestSubmit(); return true")
        let rows = "document.querySelectorAll('main [data-variant=playlist] [aria-haspopup=menu]')"
        try await waitFor("\(rows).length > 1", timeout: 40)
        let largeEnough = try await evaluate("""
            const targets = [document.querySelector('[aria-label="Clear search"]'), \(rows)[0],
              document.querySelector('main [data-variant=playlist] button[aria-label^="Play "]')];
            return targets.every(b => b?.offsetWidth >= 44 && b.offsetHeight >= 44);
            """) as? Bool
        XCTAssertEqual(largeEnough, true, "Search and track controls need a finger-sized target")
        let offset = try await evaluate("""
            const page = document.querySelector('main');
            page.scrollTop = 120;
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
            return Math.round(page.scrollTop);
            """) as? Int ?? 0
        _ = try await evaluate("const rows = \(rows); rows[Math.min(3, rows.length - 1)].click(); return true")
        let related = "Array.from(document.querySelectorAll('[role=menuitem]')).find(b => b.innerText.includes('Related songs'))"
        try await waitFor("!!\(related)", timeout: 10)
        _ = try await evaluate("\(related).click(); return true")
        try await waitFor("location.pathname === '/browse/related' && \(rows).length > 1", timeout: 40)
        _ = try await evaluate("document.querySelector('header button[aria-label=Back]').click(); return true")
        try await waitFor("location.pathname === '/search' && \(rows).length > 1", timeout: 10)
        let restored = try await evaluate("""
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
            return document.querySelector('input[type=search]').value === '아이유 밤편지'
              && Math.abs(document.querySelector('main').scrollTop - \(offset)) <= 2;
            """) as? Bool
        XCTAssertEqual(restored, true, "Back should restore the search query and the same rows")
        controller.webView.load(URLRequest(url: URL(string: "bitchord://app/search")!))
        try await waitFor("location.pathname === '/search' && !!document.querySelector('main a[href^=\"/playlist/\"]')", timeout: 40)
        try await waitFor("document.body.innerText.includes('아이유 밤편지')", timeout: 10)
        _ = try await evaluate("document.querySelector('main a[href^=\"/playlist/\"]').click(); return true")
        try await waitFor("location.pathname.startsWith('/playlist/') && \(rows).length > 1", timeout: 40)
    }

    func testAlbumTrackList() async throws {
        controller.webView.load(URLRequest(url: URL(string: "bitchord://app/album/MPREb_WOciJ8HA7tx")!))
        let tracks = "document.querySelectorAll('main [data-variant=album] button[aria-label^=Play]:enabled')"
        try await waitFor("location.pathname === '/album/MPREb_WOciJ8HA7tx' && \(tracks).length > 0", timeout: 45)
        let available = try await evaluate("""
            const buttons = Array.from(document.querySelectorAll('main button:enabled'));
            return buttons.some(b => b.innerText.trim() === 'Play') && buttons.some(b => b.getAttribute('aria-label') === 'Shuffle');
            """) as? Bool
        XCTAssertEqual(available, true)
    }

    func testATrackPlays() async throws {
        // The Debug page's test set: its first button plays a track through the whole engine.
        controller.webView.load(URLRequest(url: URL(string: "bitchord://app/debug")!))
        try await waitFor("location.pathname === '/debug' && document.readyState === 'complete'", timeout: 60)
        try await waitFor("!!document.querySelector('[data-testid=track-log]') && !!document.querySelector('li button code')", timeout: 30)
        // Observe the native clock independently of the UI. No web media
        // element should start a second copy of the same song.
        _ = try await evaluate("""
            window.nativeEvents = [];
            window.stopObservingAudio = window.bitchordIOS.onAudio(e => nativeEvents.push(e));
            window.webAudioStarted = false;
            const play = HTMLAudioElement.prototype.play;
            HTMLAudioElement.prototype.play = function () {
              window.webAudioStarted = true;
              return play.call(this);
            };
            document.querySelector('li button code').closest('button').click();
            return true;
            """)

        let deadline = Date().addingTimeInterval(90)
        var log = ""
        while Date() < deadline {
            log = (try await evaluate("return document.querySelector('[data-testid=track-log]')?.innerText ?? ''") as? String) ?? ""
            if log.contains("playing via") { break }
            if log.contains("load failed") || log.contains("stopped:") || log.contains("loaded paused") { break }
            try await Task.sleep(nanoseconds: 1_000_000_000)
        }
        print("Track log:\n\(log)")
        if log.contains("playing via") {
            XCTAssertTrue(log.contains("HLS AAC direct") || log.contains("file direct"), "expected native iOS audio:\n\(log)")
            XCTAssertFalse(log.contains("autoplay was blocked"), "loaded, but WebKit wouldn't start it:\n\(log)")
            // A completed load alone doesn't prove the media clock is moving.
            let open = "document.querySelector('button[aria-label^=\"Open player:\"]')"
            try await waitFor("!!\(open)", timeout: 10)
            _ = try await evaluate("\(open).click(); return true")
            let slider = "document.querySelector('[aria-label=\"Playback position\"]')"
            try await waitFor("!!\(slider)?.hasAttribute('aria-valuenow')", timeout: 10)
            let position = "Number(\(slider)?.getAttribute('aria-valuenow'))"
            let start = try await evaluate("return \(position)") as? Double ?? -1
            XCTAssertGreaterThanOrEqual(start, 0)
            try await waitFor("\(position) >= \(start + 2)", timeout: 15)
            let advanced = try await evaluate("""
                return nativeEvents.some(e => e.event === 'playing') &&
                    nativeEvents.some(e => e.event === 'time' && e.position >= 1) &&
                    !window.webAudioStarted;
                """) as? Bool
            XCTAssertEqual(advanced, true, "AVPlayer must own the clock while the web view shows the same progress")
            // Drive the process-termination delegate and load the page again.
            // The original player should still be advancing behind the new UI.
            let before = try await evaluate("return nativeEvents.at(-1).id") as? String
            try await waitFor("!!localStorage.getItem('bitchord:ios:queue')", timeout: 5)
            controller.webViewWebContentProcessDidTerminate(controller.webView)
            let pause = "document.querySelector('button[aria-label=\"Pause\"]')"
            try await waitFor("!window.nativeEvents && !!\(pause)", timeout: 15)
            _ = try await evaluate("""
                window.nativeEvents = [];
                window.stopObservingAudio = window.bitchordIOS.onAudio(e => nativeEvents.push(e));
                return true;
                """)
            try await waitFor("nativeEvents.some(e => e.event === 'time' && e.position >= \(start + 2))", timeout: 10)
            let after = try await evaluate("return nativeEvents.at(-1).id") as? String
            XCTAssertNotNil(before)
            XCTAssertEqual(before, after)
            _ = try await evaluate("\(pause).click(); return true")
            try await waitFor("nativeEvents.some(e => e.event === 'pause')", timeout: 5)
            _ = try await evaluate("stopObservingAudio(); return true")
            return
        }
        // Only the bot check is about this machine; any other refusal is a finding.
        if log.range(of: "not a bot", options: .regularExpression) != nil {
            guard !log.contains("age-restricted"), !log.contains("not asking again for 10 minutes") else {
                return XCTFail("YouTube verification was treated as a track restriction:\n\(log)")
            }
            throw XCTSkip("YouTube refused this machine's address:\n\(log)")
        }
        XCTFail("no track started within 90 s:\n\(log)")
    }

    // MARK: Helpers

    private func appController() async throws -> WebViewController {
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            let root = UIApplication.shared.connectedScenes
                .compactMap { ($0 as? UIWindowScene)?.windows.first?.rootViewController }
                .first
            if let controller = root as? WebViewController, controller.isViewLoaded, controller.webView != nil {
                return controller
            }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        XCTFail("The app's window never appeared")
        throw CancellationError()
    }

    /// Runs a function body in the page's world (or [world]) and returns its result.
    private func evaluate(_ body: String, in world: WKContentWorld? = nil) async throws -> Any? {
        try await withCheckedThrowingContinuation { continuation in
            controller.webView.callAsyncJavaScript(body, arguments: [:], in: nil, in: world ?? .page) { result in
                switch result {
                case let .success(value): continuation.resume(returning: value)
                case let .failure(error): continuation.resume(throwing: error)
                }
            }
        }
    }

    private func waitFor(_ condition: String, timeout: TimeInterval) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if (try? await evaluate("return Boolean(\(condition))")) as? Bool == true { return }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        let page = (try? await evaluate("return location.href + ' | ' + document.body.innerText.slice(0, 600)")) as? String
        XCTFail("timed out waiting for: \(condition)\nthe page: \(page ?? "unreadable")")
        throw CancellationError()
    }

    /// A bridge request as the site sends it (shared/src/bridge/client.ts, relayBridge).
    private func bridgeCall(_ method: String, params: [String: Any] = [:]) async throws -> [String: Any] {
        let paramsJSON = String(data: try JSONSerialization.data(withJSONObject: params), encoding: .utf8) ?? "{}"
        let answer = try await evaluate("""
            const id = 'test-' + Math.random().toString(36).slice(2);
            return await new Promise((resolve, reject) => {
              const timer = setTimeout(() => reject(new Error('the bridge never answered')), 20000);
              addEventListener('message', function onMessage(event) {
                const data = event.data;
                if (!data || data.id !== id || data.direction === 'to-extension') return;
                removeEventListener('message', onMessage);
                clearTimeout(timer);
                resolve(JSON.stringify(data));
              });
              postMessage({ channel: 'bitchord-bridge', protocol: 1, direction: 'to-extension', id, method: '\(method)', params: \(paramsJSON) }, location.origin);
            });
            """) as? String
        let data = Data((answer ?? "{}").utf8)
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }
}

/// The app's own helpers, without the page.
@MainActor
final class HelperTests: XCTestCase {
    func testBackgroundHoldDoesNotRestartAfterExpiryInTheSameGap() {
        let hold = BackgroundHold()
        defer { hold.release() }
        hold.hold(seconds: 25, remaining: 30)
        let first = hold.task
        XCTAssertNotEqual(first, .invalid)
        hold.hold(seconds: 25, remaining: 20)
        XCTAssertEqual(hold.task, first)
        hold.expire()
        hold.hold(seconds: 25, remaining: 30)
        XCTAssertEqual(hold.task, .invalid)

        hold.release()
        hold.hold(seconds: 25, remaining: 2)
        XCTAssertEqual(hold.task, .invalid)
        hold.hold(seconds: 25, remaining: 30)
        XCTAssertEqual(hold.task, .invalid)

        hold.release()
        hold.hold(seconds: 25, remaining: 30)
        XCTAssertNotEqual(hold.task, .invalid)
    }

    func testDownloadNamesStaySafe() {
        XCTAssertEqual(WebViewController.fileName(from: "Artist - Song.m4a"), "Artist - Song.m4a")
        XCTAssertEqual(WebViewController.fileName(from: "a/b:c.m4a"), "a-b-c.m4a")
        // An untitled song, or one titled with dots: still a named .m4a, not a hidden file.
        XCTAssertEqual(WebViewController.fileName(from: ".m4a"), "BitChord download.m4a")
        XCTAssertEqual(WebViewController.fileName(from: "....m4a"), "BitChord download.m4a")
        // An extension too long to be one used to leave no room for the name (and crashed).
        let long = "x." + String(repeating: "e", count: 300)
        let name = WebViewController.fileName(from: long)
        XCTAssertLessThanOrEqual(name.utf8.count, 240)
        XCTAssertFalse(name.isEmpty)
        let title = String(repeating: "가", count: 200) + ".m4a"
        XCTAssertTrue(WebViewController.fileName(from: title).hasSuffix(".m4a"))
        XCTAssertLessThanOrEqual(WebViewController.fileName(from: title).utf8.count, 240)
    }

    func testTheProxyKnowsLocalAddresses() {
        for local in ["http://localhost/", "http://localhost./", "http://127.1/", "http://0x7f000001/", "http://2130706433/",
                      "http://192.168.0.1/", "http://[::1]/", "http://[fe80::1%25en0]/", "http://printer.local/"] {
            XCTAssertTrue(NetProxy.isLocal(URL(string: local)!), local)
        }
        for remote in ["https://music.youtube.com/", "https://8.8.8.8/", "https://[2001:4860:4860::8888]/"] {
            XCTAssertFalse(NetProxy.isLocal(URL(string: remote)!), remote)
        }
    }
}
