import UIKit

/// Gives the player a short chance to start the next song or replace a
/// stalled stream. All requests in one playback gap share the same task.
@MainActor
final class BackgroundHold {
    private(set) var task: UIBackgroundTaskIdentifier = .invalid
    private var timer: Timer?
    private var expired = false

    func hold(seconds: Double, remaining: TimeInterval? = nil) {
        guard !expired else { return }
        if task == .invalid {
            task = UIApplication.shared.beginBackgroundTask(withName: "BitChord playback") { [weak self] in
                MainActor.assumeIsolated { self?.expire() }
            }
            guard task != .invalid else { return }
            // WebKit shares this budget. UIKit can already have called the
            // expiration handlers with a few seconds left on the clock.
            // Check after acquiring: before a new grant the estimate can be 0.
            // This safety margin never replaces the expiration handler.
            if (remaining ?? UIApplication.shared.backgroundTimeRemaining) <= 5 {
                expire()
                return
            }
        }
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: min(max(seconds, 1), 60), repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.expire() }
        }
    }

    func expire() {
        expired = true
        endTask()
    }

    func release() {
        expired = false
        endTask()
    }

    private func endTask() {
        timer?.invalidate()
        timer = nil
        guard task != .invalid else { return }
        let identifier = task
        task = .invalid
        UIApplication.shared.endBackgroundTask(identifier)
    }
}
