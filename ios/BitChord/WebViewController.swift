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

    private(set) var webView: WKWebView!
    let cookieJar = CookieJar()
    let store = KeyValueStore()
    let hold = BackgroundHold()
    private(set) lazy var sheets = SheetBrowser(presenter: self, cookieJar: cookieJar)
    private var themeObservation: NSKeyValueObservation?
    private var schemeHandler: AppSchemeHandler?

    override var preferredStatusBarStyle: UIStatusBarStyle {
        view.backgroundColor?.isDark == false ? .darkContent : .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0x1f / 255, green: 0x1f / 255, blue: 0x1f / 255, alpha: 1)

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        let handler = AppSchemeHandler(proxy: NetProxy(cookieJar: cookieJar))
        schemeHandler = handler
        configuration.setURLSchemeHandler(handler, forURLScheme: Self.scheme)
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.allowsAirPlayForMediaPlayback = true
        configuration.allowsPictureInPictureMediaPlayback = false

        let content = configuration.userContentController
        if let page = Self.bundledScript("bitchord-page") {
            content.addUserScript(WKUserScript(source: page, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: .page))
        }
        if let bridge = Self.bundledScript("bitchord-bridge") {
            content.addUserScript(WKUserScript(source: bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true, in: bridgeWorld))
        }
        content.addScriptMessageHandler(BridgeHandler(controller: self), contentWorld: bridgeWorld, name: "bitchord")
        content.addScriptMessageHandler(PageHandler(controller: self), contentWorld: .page, name: "bitchordPage")

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.allowsBackForwardNavigationGestures = true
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

        cookieJar.onChange = { [weak self] in self?.emitToBridge("cookies.changed") }
        cookieJar.startObserving()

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
        webView.evaluateJavaScript(script, in: nil, in: bridgeWorld) { _ in }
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
        // A saved track (`<a download>` over a blob, playback/download.ts) goes to Files.
        if navigationAction.shouldPerformDownload {
            return decisionHandler(.download)
        }
        let scheme = url.scheme?.lowercased() ?? ""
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

    /// WebKit ended the page's process (memory pressure, usually in the
    /// background): load the app again rather than show a blank screen.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.load(URLRequest(url: Self.startURL))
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
        let safeName = suggestedFilename.replacingOccurrences(of: "/", with: "-")
        var target = documents.appendingPathComponent(safeName)
        let base = target.deletingPathExtension().lastPathComponent
        let ext = target.pathExtension
        var n = 2
        while FileManager.default.fileExists(atPath: target.path) {
            target = documents.appendingPathComponent(ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
            n += 1
        }
        completionHandler(target)
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        NSLog("BitChord: a download failed: \(error)")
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
        present(alert, animated: true)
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
        present(alert, animated: true)
    }
}

private extension UIColor {
    var isDark: Bool {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        guard getRed(&red, green: &green, blue: &blue, alpha: &alpha) else { return true }
        return (0.299 * red + 0.587 * green + 0.114 * blue) < 0.5
    }
}
