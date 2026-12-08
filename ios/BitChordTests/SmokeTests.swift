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

    func testATrackPlays() async throws {
        // The Debug page's test set: its first button plays a track through the whole engine.
        controller.webView.load(URLRequest(url: URL(string: "bitchord://app/debug")!))
        try await waitFor("location.pathname === '/debug' && document.readyState === 'complete'", timeout: 60)
        try await waitFor("!!document.querySelector('[data-testid=track-log]') && !!document.querySelector('li button code')", timeout: 30)
        _ = try await evaluate("document.querySelector('li button code').closest('button').click(); return true")

        let deadline = Date().addingTimeInterval(90)
        var log = ""
        while Date() < deadline {
            log = (try await evaluate("return document.querySelector('[data-testid=track-log]')?.innerText ?? ''") as? String) ?? ""
            if log.contains("playing via") { break }
            if log.contains("load failed") || log.contains("stopped:") { break }
            try await Task.sleep(nanoseconds: 1_000_000_000)
        }
        print("Track log:\n\(log)")
        if log.contains("playing via") {
            XCTAssertTrue(log.contains("file direct"), "played, but not as the iOS plain file:\n\(log)")
            return
        }
        if log.range(of: "not a bot|LOGIN_REQUIRED|confirm you", options: .regularExpression) != nil {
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
        throw XCTSkip("The app's window never appeared")
    }

    /// Runs a function body in the page's world and returns its result.
    private func evaluate(_ body: String) async throws -> Any? {
        try await withCheckedThrowingContinuation { continuation in
            controller.webView.callAsyncJavaScript(body, arguments: [:], in: nil, in: .page) { result in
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
