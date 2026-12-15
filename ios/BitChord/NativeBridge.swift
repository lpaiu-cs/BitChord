import Foundation
import WebKit

/// What the injected scripts may ask of the app (web/ios-bridge/src/native.ts).
/// Each handler serves one world, and only the app's own page in it.

/// The extension's world (`bitchord`): cookies, storage and the sign-in sheets.
final class BridgeHandler: NSObject, WKScriptMessageHandlerWithReply {
    private weak var controller: WebViewController?

    init(controller: WebViewController) {
        self.controller = controller
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard isAppPage(message),
              let body = message.body as? [String: Any],
              let method = body["method"] as? String
        else {
            replyHandler(nil, "Only BitChord's own page may use the bridge.")
            return
        }
        let params = body["params"] as? [String: Any] ?? [:]
        let controller = self.controller
        Task { @MainActor in
            guard let controller else { return replyHandler(nil, "The app is closing.") }
            do {
                replyHandler(try await Self.handle(method, params, controller), nil)
            } catch {
                replyHandler(nil, error.localizedDescription)
            }
        }
    }

    @MainActor
    private static func handle(_ method: String, _ params: [String: Any], _ controller: WebViewController) async throws -> Any {
        switch method {
        case "playback.session":
            return await controller.streamResolver.sessionToken() as Any? ?? NSNull()
        case "playback.confirm":
            guard let nonce = params["session"] as? String else { return false }
            return await controller.streamResolver.confirm(session: nonce, channel: params["channelId"] as? String,
                                                           profile: params["profileId"] as? String)
        case "cookies.getAll":
            let cookies: [HTTPCookie]
            if let raw = params["url"] as? String, let url = URL(string: raw) {
                cookies = await controller.cookieJar.cookies(for: url)
            } else if let domain = params["domain"] as? String {
                cookies = await controller.cookieJar.cookies(inDomain: domain)
            } else {
                cookies = await controller.cookieJar.all()
            }
            return cookies.map(CookieJar.describe)

        case "storage.get":
            return controller.store.get(params["keys"] as? [String])
        case "storage.set":
            try controller.store.set(params["items"] as? [String: Any] ?? [:])
            controller.streamResolver.preferencesChanged()
            return NSNull()
        case "storage.remove":
            try controller.store.remove(params["keys"] as? [String] ?? [])
            controller.streamResolver.preferencesChanged()
            return NSNull()
        case "storage.clear":
            try controller.store.clear()
            controller.streamResolver.preferencesChanged()
            return NSNull()

        case "tabs.open":
            guard let raw = params["url"] as? String, let url = URL(string: raw) else { throw BridgeError.badParams(method) }
            return controller.sheets.open(url)
        case "tabs.list":
            return controller.sheets.list()
        case "tabs.close":
            if let id = params["id"] as? Int { controller.sheets.close(id) }
            return NSNull()
        case "tabs.exec":
            guard let id = params["id"] as? Int, let source = params["source"] as? String else { throw BridgeError.badParams(method) }
            return try await controller.sheets.exec(id, source: source) ?? NSNull()

        default:
            throw BridgeError.unknown(method)
        }
    }
}

/// The page's world (`bitchordPage`): audio playback, temporary holds and network state.
final class PageHandler: NSObject, WKScriptMessageHandlerWithReply {
    private weak var controller: WebViewController?

    init(controller: WebViewController) {
        self.controller = controller
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard isAppPage(message),
              let body = message.body as? [String: Any],
              let method = body["method"] as? String
        else {
            replyHandler(nil, "Only BitChord's own page may ask this.")
            return
        }
        let params = body["params"] as? [String: Any] ?? [:]
        let controller = self.controller
        Task { @MainActor in
            switch method {
            case "hold":
                controller?.hold.hold(seconds: (params["seconds"] as? NSNumber)?.doubleValue ?? 25)
                replyHandler(NSNull(), nil)
            case "release":
                controller?.hold.release()
                replyHandler(NSNull(), nil)
            case "audioRouteRevision":
                replyHandler(controller?.audioPlayer.routeRevision ?? -1, nil)
            case "detachedAudio":
                replyHandler(controller?.audioPlayer.detachedAudio() as Any? ?? NSNull(), nil)
            case "sleepTimer", "audio":
                guard let controller else { return replyHandler(nil, "The app is closing.") }
                do {
                    let audio = controller.audioPlayer
                    if method == "sleepTimer" { replyHandler(try audio.sleepTimer(params), nil) }
                    else { replyHandler(try audio.handle(params), nil) }
                } catch {
                    replyHandler(nil, error.localizedDescription)
                }
            case "network":
                replyHandler(controller?.network.state ?? [:], nil)
            default:
                replyHandler(nil, BridgeError.unknown(method).localizedDescription)
            }
        }
    }
}

enum BridgeError: LocalizedError {
    case unknown(String)
    case badParams(String)
    case noTab(Int)

    var errorDescription: String? {
        switch self {
        case let .unknown(method): return "The iOS app doesn't know \(method)."
        case let .badParams(method): return "\(method) was asked without what it needs."
        case let .noTab(id): return "No sheet \(id) is open."
        }
    }
}

/// The app's page, in its main frame, at its own origin.
private func isAppPage(_ message: WKScriptMessage) -> Bool {
    message.frameInfo.isMainFrame
        && message.frameInfo.securityOrigin.protocol == WebViewController.scheme
        && message.frameInfo.securityOrigin.host == WebViewController.host
}
