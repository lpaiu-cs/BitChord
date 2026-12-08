import Foundation

/// Makes the page's cross-origin requests (web/ios-bridge/src/net.ts) with
/// URLSession, where any header can be set and CORS doesn't exist.
///
/// The page sends `bitchord://app/__bc/net?u=<url>` with its own headers plus
/// these instructions, which become the headers a page can't set:
/// - `X-Bc-Origin`, `X-Bc-Referer`: the value to send, or `-` for none;
/// - `X-Bc-Credentials: include`: attach the app's cookies for the URL and
///   keep the ones the answer sets (the extension's signed-in requests);
/// - `X-Bc-UA`: a User-Agent the code asked for.
///
/// The answer is the remote one, with `X-Bc-Url` naming where it came from
/// after redirects.
final class NetProxy {
    /// What the requests look like by default: the desktop browser the web
    /// player was measured in (web/docs/youtube-playback.md).
    static let desktopUserAgent =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36"

    /// Headers WebKit adds for the app's own origin, or that only the proxy may decide.
    private static let droppedRequestHeaders: Set<String> = [
        "origin", "referer", "cookie", "user-agent", "host", "connection", "content-length", "accept-encoding",
        "x-bc-origin", "x-bc-referer", "x-bc-credentials", "x-bc-ua",
    ]

    /// Headers of the answer that are about the hop the proxy already made.
    private static let droppedResponseHeaders: Set<String> = [
        "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie",
        "access-control-allow-origin", "access-control-allow-credentials", "access-control-expose-headers",
        "strict-transport-security", "alt-svc", "content-security-policy",
    ]

    private let cookieJar: CookieJar
    private let session: URLSession

    init(cookieJar: CookieJar) {
        self.cookieJar = cookieJar
        let configuration = URLSessionConfiguration.ephemeral
        // Cookies are attached by hand, only to requests that ask for them.
        configuration.httpCookieAcceptPolicy = .never
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 60
        configuration.timeoutIntervalForResource = 600
        configuration.httpMaximumConnectionsPerHost = 8
        session = URLSession(configuration: configuration)
    }

    enum ProxyError: LocalizedError {
        case badTarget
        case notHTTP

        var errorDescription: String? {
            switch self {
            case .badTarget: return "The proxy only fetches http and https URLs."
            case .notHTTP: return "The answer wasn't HTTP."
            }
        }
    }

    func perform(_ incoming: URLRequest) async throws -> (HTTPURLResponse, Data) {
        guard let incomingURL = incoming.url,
              let raw = URLComponents(url: incomingURL, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "u" })?.value,
              let target = URL(string: raw),
              let scheme = target.scheme?.lowercased(), scheme == "https" || scheme == "http"
        else { throw ProxyError.badTarget }

        var request = URLRequest(url: target)
        request.httpMethod = incoming.httpMethod ?? "GET"
        request.httpBody = Self.body(of: incoming)
        request.httpShouldHandleCookies = false

        var origin: String?
        var referer: String?
        var credentials = false
        var userAgent: String?
        for (name, value) in incoming.allHTTPHeaderFields ?? [:] {
            switch name.lowercased() {
            case "x-bc-origin": origin = value == "-" ? nil : value
            case "x-bc-referer": referer = value == "-" ? nil : value
            case "x-bc-credentials": credentials = value == "include"
            case "x-bc-ua": userAgent = value
            default:
                if !Self.droppedRequestHeaders.contains(name.lowercased()) {
                    request.setValue(value, forHTTPHeaderField: name)
                }
            }
        }
        if let origin { request.setValue(origin, forHTTPHeaderField: "Origin") }
        if let referer { request.setValue(referer, forHTTPHeaderField: "Referer") }
        request.setValue(userAgent ?? Self.desktopUserAgent, forHTTPHeaderField: "User-Agent")
        if credentials, let cookie = await cookieJar.cookieHeader(for: target) {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
        }

        let (data, response) = try await session.data(for: request, delegate: RedirectGuard(original: target))
        guard let http = response as? HTTPURLResponse else { throw ProxyError.notHTTP }
        let finalURL = http.url ?? target
        if credentials { await cookieJar.keep(from: http, for: finalURL) }

        var headers: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
            let name = String(describing: key)
            if Self.droppedResponseHeaders.contains(name.lowercased()) { continue }
            headers[name] = String(describing: value)
        }
        headers["Content-Length"] = String(data.count)
        headers["X-Bc-Url"] = finalURL.absoluteString
        headers["Cache-Control"] = "no-store"
        let answer = HTTPURLResponse(url: incomingURL, statusCode: http.statusCode, httpVersion: "HTTP/1.1", headerFields: headers)!
        return (answer, data)
    }

    /// The page's body. WebKit gives a scheme handler `httpBody` for an
    /// in-memory body (net.ts sends an ArrayBuffer), a stream otherwise.
    private static func body(of request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let size = 64 * 1024
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: size)
        defer { buffer.deallocate() }
        while stream.hasBytesAvailable {
            let read = stream.read(buffer, maxLength: size)
            if read <= 0 { break }
            data.append(buffer, count: read)
        }
        return data
    }
}

/// Follows redirects, but a Cookie or Authorization header meant for one host
/// never goes on to another.
private final class RedirectGuard: NSObject, URLSessionTaskDelegate {
    private let originalHost: String?

    init(original: URL) {
        originalHost = original.host?.lowercased()
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        var next = request
        if next.url?.host?.lowercased() != originalHost {
            next.setValue(nil, forHTTPHeaderField: "Cookie")
            next.setValue(nil, forHTTPHeaderField: "Authorization")
        }
        completionHandler(next)
    }
}
