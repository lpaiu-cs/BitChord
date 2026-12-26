import UIKit
import WebKit

/// The app's one screen: the site, served from the app bundle at
/// `bitchord://app/`, in a web view that shares its cookies with the sign-in
/// sheets.
///
/// Two scripts go in at document start (built by web/ios-bridge):
/// - `bitchord-page.js`, in the page's world: `window.bitchordIOS`, and the
///   network shim that sends cross-origin requests through the native proxy.
/// - `bitchord-bridge.js`, in the app's own world: the extension's request
///   handling, which the page reaches with window messages as it reaches the
///   Firefox extension or the desktop app.
final class WebViewController: UIViewController {
    static let scheme = "bitchord"
    static let host = "app"
    static var startURL: URL { URL(string: "\(scheme)://\(host)/")! }

    /// The extension's world: the page can't see its globals, cookies or storage.
    let bridgeWorld = WKContentWorld.world(name: "BitChordBridge")
    /// Made at launch and given to the bridge's world alone: the native proxy
    /// attaches the app's cookies only to requests that carry it (NetProxy.swift).
    private let proxyKey = UUID().uuidString + UUID().uuidString

    private(set) var webView: WKWebView!
    let cookieJar = CookieJar()
    let store = KeyValueStore()
    let hold = BackgroundHold()
    lazy var streamResolver = NativeStreamResolver(cookieJar: cookieJar, store: store)
    lazy var audioPlayer = NativeAudioPlayer(hold: hold, resolver: streamResolver) { [weak self] payload in
        guard self?.reloadOnForeground == nil else { return }
        self?.emitToPage("audio.event", data: payload)
    }
    let network = NetworkWatch()
    private(set) lazy var sheets = SheetBrowser(presenter: self, cookieJar: cookieJar)
    private var themeObservation: NSKeyValueObservation?
    private var schemeHandler: AppSchemeHandler?
    /// The page to load again once the app is back on screen, after WebKit
    /// ended the page's process while it was in the background.
    private var reloadOnForeground: URL?
    private var restoringNavigation: WKNavigation?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        view.backgroundColor?.isDark == false ? .darkContent : .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0x1f / 255, green: 0x1f / 255, blue: 0x1f / 255, alpha: 1)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        let handler = AppSchemeHandler(proxy: NetProxy(cookieJar: cookieJar, key: proxyKey))
        schemeHandler = handler
        configuration.setURLSchemeHandler(handler, forURLScheme: Self.scheme)
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.allowsAirPlayForMediaPlayback = true
        configuration.allowsPictureInPictureMediaPlayback = false
        // Safari, as the sign-in sheets: Discord's gateway socket carries this
        // web view's User-Agent, and the client discord.ts describes follows it.
        configuration.applicationNameForUserAgent = SheetBrowser.safariApplicationName

        let content = configuration.userContentController
        if let page = Self.bundledScript("bitchord-page") {
            content.addUserScript(WKUserScript(source: page, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        }
        if let bridge = Self.bundledScript("bitchord-bridge") {
            let source = "globalThis.__bitchordProxyKey = \"\(proxyKey)\";\n" + bridge
            content.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: bridgeWorld))
        }
        content.addScriptMessageHandler(BridgeHandler(controller: self), contentWorld: bridgeWorld, name: "bitchord")
        content.addScriptMessageHandler(PageHandler(controller: self), contentWorld: .page, name: "bitchordPage")

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // The player and its panels share a URL with the page below. Let
        // the shell dismiss them first and use the router's exact history
        // entry. WebKit's snapshot gesture can skip pushState entries.
        webView.allowsBackForwardNavigationGestures = false
        // A long press on a link would open a web preview of the app's own pages.
        webView.allowsLinkPreview = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        if #available(iOS 16.4, *) {
            // Safari › Develop on a Mac shows the page's console and network.
            webView.isInspectable = true
        }
        view.addSubview(webView)
        // The site has no safe-area padding of its own, so it stays inside the
        // safe area; the bars around it take the page's theme colour.
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: guide.topAnchor),
            webView.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
        ])
        self.webView = webView

        themeObservation = webView.observe(\.themeColor, options: [.new]) { [weak self] webView, _ in
            guard let self, let color = webView.themeColor else { return }
            self.view.backgroundColor = color
            self.setNeedsStatusBarAppearanceUpdate()
        }

        cookieJar.onChange = { [weak self] in
            self?.emitToBridge("cookies.changed")
            Task { @MainActor in _ = await self?.streamResolver.sessionToken() }
        }
        cookieJar.startObserving()
        network.onChange = { [weak self] in
            guard let self else { return }
            self.audioPlayer.networkChanged(available: self.network.available,
                                            metered: self.network.expensive || self.network.constrained)
            self.emitToPage("network.changed", data: self.network.state)
            self.warmPlayback()
        }
        network.start()
        NotificationCenter.default.addObserver(self, selector: #selector(cameToForeground), name: UIApplication.willEnterForegroundNotification, object: nil)
        // Also once active: a process that ended as the app was coming back missed the first.
        NotificationCenter.default.addObserver(self, selector: #selector(cameToForeground), name: UIApplication.didBecomeActiveNotification, object: nil)

        webView.load(URLRequest(url: Self.startURL))
    }

    static func bundledScript(_ name: String) -> String? {
        guard let url = Bundle.main.url(forResource: name, withExtension: "js", subdirectory: "Web"),
              let source = try? String(contentsOf: url, encoding: .utf8)
        else {
            NSLog("BitChord: Web/\(name).js is missing from the app bundle; run ios/scripts/build-web.sh")
            return nil
        }
        return source
    }

    /// A push to the bridge's world (native.ts, `onNative`).
    func emitToBridge(_ name: String, data: Any? = nil) {
        emit(name, data: data, in: bridgeWorld)
    }

    /// A push to the page's world (page.ts, through native.ts's `onNative`).
    func emitToPage(_ name: String, data: Any? = nil) {
        emit(name, data: data, in: .page)
    }

    private func emit(_ name: String, data: Any?, in world: WKContentWorld) {
        guard let webView else { return }
        let payload: String
        if let data, JSONSerialization.isValidJSONObject(data),
           let json = try? JSONSerialization.data(withJSONObject: data),
           let text = String(data: json, encoding: .utf8) {
            payload = text
        } else {
            payload = "null"
        }
        let quotedName = (try? String(data: JSONSerialization.data(withJSONObject: [name]), encoding: .utf8)) ?? "[\"\"]"
        let script = "window.__bitchordNative && window.__bitchordNative(\(quotedName)[0], \(payload));"
        webView.evaluateJavaScript(script, in: nil, in: world) { _ in }
    }

    private func warmPlayback() {
        guard network.hasPath, network.available, !network.expensive, !network.constrained,
              UIApplication.shared.applicationState != .background else { return }
        Task { await streamResolver.warmSession() }
    }

    @objc private func cameToForeground() {
        warmPlayback()
        hold.release()
        guard let url = reloadOnForeground else {
            audioPlayer.sync()
            return
        }
        reloadOnForeground = nil
        restoringNavigation = webView.load(URLRequest(url: url))
    }

    /// A link that leaves the app: sign-ins open in a sheet that shares the
    /// app's cookies, everything else in Safari.
    func openOutside(_ url: URL) {
        if SheetBrowser.opensInApp(url) {
            _ = sheets.open(url)
        } else if url.scheme == "http" || url.scheme == "https" || url.scheme == "mailto" {
            UIApplication.shared.open(url)
        }
    }
}

// MARK: - Navigation

extension WebViewController: WKNavigationDelegate {
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        let scheme = url.scheme?.lowercased() ?? ""
        // The proxy answers requests, never as a page, a frame or a download:
        // a remote page shown at the app's own origin could use everything the app can.
        if scheme == Self.scheme && url.path.hasPrefix(AppSchemeHandler.netPath) {
            return decisionHandler(.cancel)
        }
        // A saved track (`<a download>` over a blob, playback/download.ts) goes to Files.
        if navigationAction.shouldPerformDownload {
            return decisionHandler(.download)
        }
        if scheme == Self.scheme || scheme == "about" || scheme == "blob" || scheme == "data" {
            return decisionHandler(.allow)
        }
        // An embedded frame of another site stays where the page put it.
        if navigationAction.targetFrame?.isMainFrame == false {
            return decisionHandler(.allow)
        }
        decisionHandler(.cancel)
        openOutside(url)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        decisionHandler(navigationResponse.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    // A full navigation replaces the JS queue and its listeners. A route
    // change inside the single-page app must leave playback alone.
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        defer { restoringNavigation = nil }
        if let restoringNavigation, navigation === restoringNavigation { return }
        audioPlayer.reset()
    }

    /// WebKit ended the page's process (memory pressure, usually in the
    /// background). The page it was on loads again, with the queue it keeps
    /// (web/app/src/iosPlaybackSync.ts); in the background, only once the app
    /// is back on screen, rather than start a page iOS would end again.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        audioPlayer.pageTerminated()
        var url = Self.startURL
        if let last = webView.url, last.scheme == Self.scheme, !last.path.hasPrefix(AppSchemeHandler.netPath) { url = last }
        if UIApplication.shared.applicationState == .background {
            reloadOnForeground = url
        } else {
            restoringNavigation = webView.load(URLRequest(url: url))
        }
    }
}

// MARK: - Downloads (Files › On My iPhone › BitChord)

extension WebViewController: WKDownloadDelegate {
    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let documents = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        var target = documents.appendingPathComponent(Self.fileName(from: suggestedFilename))
        let base = target.deletingPathExtension().lastPathComponent
        let ext = target.pathExtension
        var n = 2
        while FileManager.default.fileExists(atPath: target.path) {
            target = documents.appendingPathComponent(ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
            n += 1
        }
        completionHandler(target)
    }

    func downloadDidFinish(_ download: WKDownload) {
        reportDownload(download, ok: true)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        NSLog("BitChord: a download failed: \(error)")
        reportDownload(download, ok: false)
    }

    /// playback/download.ts waits for this to say whether the song was saved,
    /// matched by the blob URL it handed over: two saves can finish in either order.
    private func reportDownload(_ download: WKDownload, ok: Bool) {
        let detail: [String: Any] = ["ok": ok, "url": download.originalRequest?.url.map { $0.absoluteString as Any } ?? NSNull()]
        guard let json = try? JSONSerialization.data(withJSONObject: detail), let text = String(data: json, encoding: .utf8) else { return }
        let script = "window.dispatchEvent(new CustomEvent('bitchord:download', { detail: \(text) }))"
        webView.evaluateJavaScript(script, in: nil, in: .page) { _ in }
    }

    /// A name Files will take: no path separators or control characters, not
    /// hidden, and short enough for the file system (255 bytes) with its
    /// extension. The extension is a short run of letters and digits, or none.
    static func fileName(from suggested: String) -> String {
        let unsafe = CharacterSet(charactersIn: #"/\:"#).union(.controlCharacters).union(.newlines)
        let cleaned = suggested.components(separatedBy: unsafe).joined(separator: "-").trimmingCharacters(in: .whitespaces)
        var base = cleaned
        var ext = ""
        if let dot = cleaned.lastIndex(of: ".") {
            let candidate = String(cleaned[cleaned.index(after: dot)...])
            if !candidate.isEmpty, candidate.utf8.count <= 16, candidate.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) {
                ext = candidate
                base = String(cleaned[..<dot])
            }
        }
        // Not hidden; an untitled song still gets a name before its extension.
        while base.hasPrefix(".") { base.removeFirst() }
        base = base.trimmingCharacters(in: .whitespaces)
        if base.isEmpty { base = "BitChord download" }
        let budget = 240 - (ext.isEmpty ? 0 : ext.utf8.count + 1)
        while base.utf8.count > budget, !base.isEmpty { base.removeLast() }
        return ext.isEmpty ? base : "\(base).\(ext)"
    }
}

// MARK: - Windows the page opens

extension WebViewController: WKUIDelegate {
    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url { openOutside(url) }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        if !presentOnTop(alert) { completionHandler() }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler(true) })
        if !presentOnTop(alert) { completionHandler(false) }
    }

    /// Over whatever is on screen (a sign-in sheet, say), where WebKit's
    /// answer is waited for: an alert nobody can see would never answer, and
    /// WebKit ends the app when a page's alert goes unanswered.
    private func presentOnTop(_ alert: UIAlertController) -> Bool {
        guard viewIfLoaded?.window != nil else { return false }
        var top: UIViewController = self
        while let presented = top.presentedViewController {
            if presented.isBeingDismissed { return false }
            top = presented
        }
        // Mid-transition UIKit drops the presentation without a word.
        if top is UIAlertController || top.isBeingPresented || top.transitionCoordinator != nil { return false }
        top.present(alert, animated: true)
        return true
    }
}

private extension UIColor {
    var isDark: Bool {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        guard getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { return true }
        return (0.299 * red + 0.587 * green + 0.114 * blue) < 0.5
    }
}
