import Foundation
import UniformTypeIdentifiers
import WebKit

/// `bitchord://app/…`, the app's own origin:
/// - `/__bc/net?u=<url>`: the network proxy (NetProxy.swift). Same-origin to
///   the page, so no CORS applies, and the request goes out with the headers
///   the extension's rules would have given it.
/// - anything else: the site's build (`Web/site` in the app bundle); a path
///   that isn't a file is the single-page app's `index.html`.
///
/// WebKit calls it on the main thread; `live` is only touched there.
final class AppSchemeHandler: NSObject, WKURLSchemeHandler {
    static let netPath = "/__bc/net"

    private let proxy: NetProxy
    private let siteRoot: URL
    /// Proxy tasks still running. WebKit throws if a stopped task is
    /// answered, so every answer checks this first, on the main thread.
    private var live: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(proxy: NetProxy) {
        self.proxy = proxy
        siteRoot = (Bundle.main.resourceURL ?? URL(fileURLWithPath: "/")).appendingPathComponent("Web/site", isDirectory: true)
        super.init()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }
        if url.path == Self.netPath {
            startProxy(urlSchemeTask)
        } else {
            serveFile(urlSchemeTask, url: url)
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let id = ObjectIdentifier(urlSchemeTask)
        live[id]?.cancel()
        live[id] = nil
    }

    // MARK: Proxy

    private func startProxy(_ task: WKURLSchemeTask) {
        let id = ObjectIdentifier(task)
        let request = task.request
        let proxy = proxy
        live[id] = Task { [weak self] in
            let outcome: Result<(HTTPURLResponse, Data), Error>
            do {
                outcome = .success(try await proxy.perform(request))
            } catch {
                outcome = .failure(error)
            }
            await MainActor.run {
                guard let self, self.live.removeValue(forKey: id) != nil else { return }
                switch outcome {
                case let .success((response, data)):
                    task.didReceive(response)
                    task.didReceive(data)
                    task.didFinish()
                case let .failure(error):
                    task.didFailWithError(error)
                }
            }
        }
    }

    // MARK: Files

    private func serveFile(_ task: WKURLSchemeTask, url: URL) {
        let relative = (url.path.removingPercentEncoding ?? url.path)
            .split(separator: "/")
            .filter { $0 != ".." && $0 != "." }
            .joined(separator: "/")
        var file = siteRoot.appendingPathComponent(relative)
        var isDirectory: ObjCBool = false
        if relative.isEmpty || !FileManager.default.fileExists(atPath: file.path, isDirectory: &isDirectory) || isDirectory.boolValue {
            file = siteRoot.appendingPathComponent("index.html")
        }
        guard var data = try? Data(contentsOf: file, options: .mappedIfSafe) else {
            let headers = ["Content-Type": "text/plain; charset=utf-8"]
            let body = Data("BitChord: the site isn't in the app bundle. Run ios/scripts/build-web.sh, then build again.".utf8)
            task.didReceive(HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: headers)!)
            task.didReceive(body)
            task.didFinish()
            return
        }
        let type = Self.contentType(for: file)
        if type.hasPrefix("text/html"), let html = String(data: data, encoding: .utf8) {
            // The header below says it too; the tag holds even if WebKit ignores a scheme handler's header.
            data = Data(Self.withNoReferrer(html).utf8)
        }
        var headers = [
            "Content-Type": type,
            "Content-Length": String(data.count),
            "Cache-Control": file.lastPathComponent == "index.html" ? "no-cache" : "max-age=31536000, immutable",
        ]
        if type.hasPrefix("text/html") {
            // googlevideo refuses a VISIONOS stream that carries a web Referer
            // (web/extension/lib/rules.ts, rule 7); the audio element sends none.
            headers["Referrer-Policy"] = "no-referrer"
        }
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
        task.didReceive(data)
        task.didFinish()
    }

    /// The page with `<meta name="referrer" content="no-referrer">` first in
    /// its head (or first of all, if it has no head tag to find).
    static func withNoReferrer(_ html: String) -> String {
        let tag = "<meta name=\"referrer\" content=\"no-referrer\" />"
        guard let head = html.range(of: #"<head(\s[^>]*)?>"#, options: [.regularExpression, .caseInsensitive]) else {
            NSLog("BitChord: index.html has no <head>; the referrer tag goes first")
            return tag + html
        }
        return html.replacingCharacters(in: head.upperBound..<head.upperBound, with: tag)
    }

    private static let knownTypes: [String: String] = [
        "html": "text/html; charset=utf-8",
        "js": "text/javascript; charset=utf-8",
        "mjs": "text/javascript; charset=utf-8",
        "css": "text/css; charset=utf-8",
        "json": "application/json",
        "map": "application/json",
        "svg": "image/svg+xml",
        "wasm": "application/wasm",
        "woff2": "font/woff2",
        "woff": "font/woff",
        "ttf": "font/ttf",
        "txt": "text/plain; charset=utf-8",
    ]

    static func contentType(for file: URL) -> String {
        let ext = file.pathExtension.lowercased()
        if let known = knownTypes[ext] { return known }
        return UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
    }
}
