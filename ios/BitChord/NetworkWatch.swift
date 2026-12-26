import Foundation
import Network

/// Whether the connection costs money (cellular, a personal hotspot) or the
/// user asked iOS to save data (Low Data Mode). The page reads it as
/// `navigator.connection` (web/ios-bridge/src/page.ts), the Network
/// Information API that Chromium has and WebKit doesn't, so Spotify Canvas and
/// motion artwork stay still on a metered link as they do in Chrome.
@MainActor
final class NetworkWatch {
    private(set) var available = true
    private(set) var expensive = false
    private(set) var constrained = false
    private(set) var hasPath = false
    var onChange: (() -> Void)?

    private let monitor = NWPathMonitor()

    func start() {
        monitor.pathUpdateHandler = { [weak self] path in
            let available = path.status == .satisfied
            let expensive = path.isExpensive
            let constrained = path.isConstrained
            Task { @MainActor in
                guard let self, !self.hasPath || self.available != available || self.expensive != expensive || self.constrained != constrained else { return }
                self.hasPath = true
                self.available = available
                self.expensive = expensive
                self.constrained = constrained
                self.onChange?()
            }
        }
        monitor.start(queue: DispatchQueue(label: "BitChord network watch"))
    }

    var state: [String: Bool] {
        ["expensive": expensive, "constrained": constrained]
    }
}
