import UIKit
import WebKit

/// The app's built-in browser, as web/desktop/src/windows.ts is the desktop
/// app's: Google, Spotify and Discord sign-ins open in a sheet whose web view
/// shares the app's cookies, so the session they set is the one the bridge
/// uses. A sheet closes itself once its sign-in finishes.
///
/// It is also the extension's `tabs` and `scripting` (shim.ts): Discord's
/// connect flow opens discord.com in a sheet and reads its session there.
/// Hosts a sign-in opens inside the app; every other link goes to Safari.
private let inAppHosts: [String] = [
    #"(^|\.)google\.com$"#,
    #"(^|\.)youtube\.com$"#,
    #"(^|\.)gstatic\.com$"#,
    #"^accounts\.spotify\.com$"#,
    #"^open\.spotify\.com$"#,
    #"^(www\.)?spotify\.com$"#,
    #"^(www\.)?discord\.com$"#,
]

@MainActor
final class SheetBrowser {
    static func opensInApp(_ url: URL) -> Bool {
        guard url.scheme?.lowercased() == "https", let host = url.host?.lowercased() else { return false }
        return inAppHosts.contains { host.range(of: $0, options: .regularExpression) != nil }
    }

    /// Safari's end of a User-Agent, after WebKit's own start, which already
    /// names this device and its iOS as Safari's does. Google turns away
    /// sign-ins from web views it recognises as embedded, so the sheets say
    /// they're Safari; the app's own web view says the same, so Discord sees
    /// the browser that signed in (WebViewController.swift).
    static let safariApplicationName: String = {
        let parts = UIDevice.current.systemVersion.split(separator: ".")
        let version = "\(parts.first ?? "18").\(parts.count > 1 ? parts[1] : "0")"
        return "Version/\(version) Mobile/15E148 Safari/604.1"
    }()

    private weak var presenter: UIViewController?
    private let cookieJar: CookieJar
    private var sheets: [Int: BrowserSheet] = [:]
    private var nextId = 1

    init(presenter: UIViewController, cookieJar: CookieJar) {
        self.presenter = presenter
        self.cookieJar = cookieJar
    }

    /// Opens [url] in a new sheet; returns its tab id.
    func open(_ url: URL) -> Int {
        let id = nextId
        nextId += 1
        let sheet = BrowserSheet(id: id, url: url, cookieJar: cookieJar) { [weak self] closed in
            self?.sheets[closed] = nil
        }
        sheets[id] = sheet
        // Its web view exists from here on, even if presenting fails or is
        // still animating when the extension runs a script in it (Discord).
        sheet.loadViewIfNeeded()
        let navigation = UINavigationController(rootViewController: sheet)
        navigation.presentationController?.delegate = sheet
        var top = presenter
        while let presented = top?.presentedViewController, !presented.isBeingDismissed { top = presented }
        top?.present(navigation, animated: true)
        return id
    }

    func list() -> [[String: Any]] {
        sheets.map { id, sheet -> [String: Any] in ["id": id, "url": sheet.currentURL.absoluteString] }
    }

    func close(_ id: Int) {
        sheets[id]?.close()
    }

    /// Runs a function body in the sheet's page (scripting.executeScript, world MAIN).
    func exec(_ id: Int, source: String) async throws -> Any? {
        guard let sheet = sheets[id] else { throw BridgeError.noTab(id) }
        return try await sheet.run(source)
    }
}

/// One sheet of the built-in browser.
@MainActor
final class BrowserSheet: UIViewController, UIAdaptivePresentationControllerDelegate {
    /// A sign-in that finished: it started on [start], has come back to
    /// [landed], and a session cookie is there (as windows.ts decides it).
    private struct Finish {
        let start: String
        let landed: String
        let cookieURL: URL
        /// Any one of these will do.
        let cookieNames: Set<String>
    }

    private static let finishes = [
        Finish(
            start: #"^https://accounts\.google\.com/"#,
            landed: #"^https://(music|www)\.youtube\.com/"#,
            cookieURL: URL(string: "https://music.youtube.com/")!,
            // The ones the extension signs with (web/extension/lib/ytAuth.ts, SIGNING_COOKIES).
            cookieNames: ["SAPISID", "__Secure-3PAPISID", "__Secure-1PAPISID"]
        ),
        Finish(
            start: #"^https://accounts\.spotify\.com/"#,
            landed: #"^https://open\.spotify\.com/"#,
            cookieURL: URL(string: "https://open.spotify.com/")!,
            cookieNames: ["sp_dc"]
        ),
    ]

    /// The one thing the extension runs in a sheet is reading Discord's session
    /// (web/extension/lib/discord.ts): a sheet that has gone on to another site
    /// gets nothing run in it, checked in the page as the script starts.
    private static let discordOnly =
        #"if (!/^https:\/\/([a-z0-9-]+\.)*discord\.com$/.test(location.origin)) throw new Error('BitChord runs scripts on discord.com only');"#

    let id: Int
    private let initialURL: URL
    private let cookieJar: CookieJar
    private let onClose: (Int) -> Void
    private var webView: WKWebView!
    private var started: Finish?
    private var closed = false

    var currentURL: URL { webView?.url ?? initialURL }

    init(id: Int, url: URL, cookieJar: CookieJar, onClose: @escaping (Int) -> Void) {
        self.id = id
        initialURL = url
        self.cookieJar = cookieJar
        self.onClose = onClose
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        navigationItem.title = initialURL.host
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .close, target: self, action: #selector(closeTapped))
        navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .refresh, target: self, action: #selector(reloadTapped))

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        configuration.applicationNameForUserAgent = SheetBrowser.safariApplicationName
        let webView = WKWebView(frame: view.bounds, configuration: configuration)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        #if DEBUG
        // Passwords are typed here; a release build keeps Web Inspector out.
        if #available(iOS 16.4, *) { webView.isInspectable = true }
        #endif
        view.addSubview(webView)
        self.webView = webView
        webView.load(URLRequest(url: initialURL))
    }

    @objc private func closeTapped() { close() }
    @objc private func reloadTapped() { webView.reload() }

    func close() {
        guard !closed else { return }
        closed = true
        onClose(id)
        // From the presenter: with a popup over the sheet (Spotify's "Continue
        // with Google"), dismissing the sheet itself would close only the popup.
        let sheet = navigationController
        (sheet?.presentingViewController ?? sheet)?.dismiss(animated: true)
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard !closed else { return }
        closed = true
        onClose(id)
    }

    func run(_ source: String) async throws -> Any? {
        guard let webView, !closed else { throw BridgeError.noTab(id) }
        let guarded = Self.discordOnly + "\n" + source
        return try await withCheckedThrowingContinuation { continuation in
            webView.callAsyncJavaScript(guarded, arguments: [:], in: nil, in: .page) { result in
                switch result {
                case let .success(value): continuation.resume(returning: value)
                case let .failure(error): continuation.resume(throwing: error)
                }
            }
        }
    }

    /// Closes the sheet once a sign-in it saw start has landed with its session.
    private func checkFinished(_ url: URL) {
        let address = url.absoluteString
        if let finish = Self.finishes.first(where: { address.range(of: $0.start, options: .regularExpression) != nil }) {
            started = finish
            return
        }
        guard let finish = started, address.range(of: finish.landed, options: .regularExpression) != nil else { return }
        Task { @MainActor in
            // The cookie can land a moment after the page that set it.
            for attempt in 0..<4 {
                if attempt > 0 { try? await Task.sleep(nanoseconds: 750_000_000) }
                guard !closed else { return }
                let cookies = await cookieJar.cookies(for: finish.cookieURL)
                if cookies.contains(where: { finish.cookieNames.contains($0.name) }) { return close() }
            }
        }
    }
}

extension BrowserSheet: WKNavigationDelegate {
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if let url = webView.url {
            navigationItem.title = url.host
            checkFinished(url)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if let url = webView.url { checkFinished(url) }
    }
}

extension BrowserSheet: WKUIDelegate {
    /// A popup ("Continue with Google" on Spotify's sign-in) opens over the
    /// sheet as a window of its own, so it can answer the page that opened it
    /// (window.opener) and close itself when it's done.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        let popup = PopupSheet(configuration: configuration)
        var top: UIViewController = navigationController ?? self
        while let presented = top.presentedViewController, !presented.isBeingDismissed { top = presented }
        top.present(UINavigationController(rootViewController: popup), animated: true)
        return popup.webView
    }
}

/// A window a sign-in page opened (BrowserSheet's popups).
@MainActor
final class PopupSheet: UIViewController, WKUIDelegate {
    let webView: WKWebView

    init(configuration: WKWebViewConfiguration) {
        // WebKit's copy of the opener's, which says Safari already; said again in case.
        configuration.applicationNameForUserAgent = SheetBrowser.safariApplicationName
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init(nibName: nil, bundle: nil)
        webView.uiDelegate = self
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(barButtonSystemItem: .close, target: self, action: #selector(closeTapped))
        webView.frame = view.bounds
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(webView)
    }

    @objc private func closeTapped() { dismissPopup() }

    func webViewDidClose(_ webView: WKWebView) { dismissPopup() }

    private func dismissPopup() {
        // From the sheet under it, so whatever the popup has up goes too.
        let popup = navigationController
        (popup?.presentingViewController ?? popup)?.dismiss(animated: true)
    }

    /// A popup of the popup: in place.
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.targetFrame == nil, let url = navigationAction.request.url { webView.load(URLRequest(url: url)) }
        return nil
    }
}
