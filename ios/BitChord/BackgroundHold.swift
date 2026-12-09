import UIKit

/// Keeps the app running for a moment between two songs while it's in the
/// background. iOS suspends an app once its audio stops, and the page that
/// would start the next track goes with it; a background task gives it the
/// few seconds that takes. The page asks for it (`window.bitchordIOS.hold`)
/// when a track ends or stalls, and lets go once audio is playing again.
@MainActor
final class BackgroundHold {
    private var task: UIBackgroundTaskIdentifier = .invalid
    private var timer: Timer?

    func hold(seconds: Double) {
        if task == .invalid {
            task = UIApplication.shared.beginBackgroundTask(withName: "BitChord next track") { [weak self] in
                // iOS's time is up. The task has to end before this returns, or
                // iOS ends the app; the handler is called on the main thread.
                MainActor.assumeIsolated { self?.release() }
            }
        }
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: min(max(seconds, 1), 60), repeats: false) { [weak self] _ in
            Task { @MainActor in self?.release() }
        }
    }

    func release() {
        timer?.invalidate()
        timer = nil
        guard task != .invalid else { return }
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
    }
}
