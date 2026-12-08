import Foundation
import WebKit

/// The cookies every web view in the app shares (the default
/// WKWebsiteDataStore): the sign-in sheets write them, and the extension's
/// code reads them (`browser.cookies`) and sends them with its signed-in
/// requests (NetProxy, `X-Bc-Credentials`).
@MainActor
final class CookieJar: NSObject {
    private var store: WKHTTPCookieStore { WKWebsiteDataStore.default().httpCookieStore }
    private var debounce: Timer?
    private var observing = false

    /// Something in the store changed (debounced; the store doesn't say what).
    var onChange: (() -> Void)?

    func startObserving() {
        guard !observing else { return }
        observing = true
        store.add(self)
    }

    func all() async -> [HTTPCookie] {
        await withCheckedContinuation { continuation in
            store.getAllCookies { continuation.resume(returning: $0) }
        }
    }

    /// The cookies a browser would send to [url].
    func cookies(for url: URL) async -> [HTTPCookie] {
        (await all()).filter { Self.matches($0, url: url) }
    }

    /// Cookies whose domain is [domain] or one of its subdomains (chrome.cookies' `domain` filter).
    func cookies(inDomain domain: String) async -> [HTTPCookie] {
        let wanted = domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return (await all()).filter {
            let own = $0.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            return own == wanted || own.hasSuffix("." + wanted)
        }
    }

    func cookieHeader(for url: URL) async -> String? {
        let cookies = await cookies(for: url)
        guard !cookies.isEmpty else { return nil }
        return HTTPCookie.requestHeaderFields(with: cookies)["Cookie"]
    }

    /// Keeps the cookies an answer to a signed-in request set, as a browser would.
    func keep(from response: HTTPURLResponse, for url: URL) async {
        var fields: [String: String] = [:]
        for (key, value) in response.allHeaderFields {
            fields[String(describing: key)] = String(describing: value)
        }
        for cookie in HTTPCookie.cookies(withResponseHeaderFields: fields, for: url) {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                store.setCookie(cookie) { continuation.resume() }
            }
        }
    }

    /// RFC 6265's domain, path, secure and expiry checks.
    nonisolated static func matches(_ cookie: HTTPCookie, url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        var domain = cookie.domain.lowercased()
        let hostOnly = !domain.hasPrefix(".")
        if domain.hasPrefix(".") { domain.removeFirst() }
        let domainMatches = host == domain || (!hostOnly && host.hasSuffix("." + domain))
        let path = url.path.isEmpty ? "/" : url.path
        let cookiePath = cookie.path.isEmpty ? "/" : cookie.path
        let pathMatches = path == cookiePath
            || cookiePath == "/"
            || path.hasPrefix(cookiePath.hasSuffix("/") ? cookiePath : cookiePath + "/")
        let secureMatches = !cookie.isSecure || url.scheme?.lowercased() == "https"
        let fresh = cookie.expiresDate.map { $0 > Date() } ?? true
        return domainMatches && pathMatches && secureMatches && fresh
    }

    /// A cookie as the bridge's shim reads it (web/ios-bridge/src/shim.ts, NativeCookie).
    nonisolated static func describe(_ cookie: HTTPCookie) -> [String: Any] {
        [
            "name": cookie.name,
            "value": cookie.value,
            "domain": cookie.domain,
            "path": cookie.path,
            "secure": cookie.isSecure,
            "httpOnly": cookie.isHTTPOnly,
            "sameSite": cookie.sameSitePolicy.map { $0.rawValue as Any } ?? NSNull(),
            "expires": cookie.expiresDate.map { $0.timeIntervalSince1970 as Any } ?? NSNull(),
        ]
    }
}

extension CookieJar: WKHTTPCookieStoreObserver {
    nonisolated func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        Task { @MainActor in
            self.debounce?.invalidate()
            self.debounce = Timer.scheduledTimer(withTimeInterval: 0.4, repeats: false) { [weak self] _ in
                Task { @MainActor in self?.onChange?() }
            }
        }
    }
}
