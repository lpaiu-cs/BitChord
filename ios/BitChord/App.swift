import AVFoundation
import UIKit

/// BitChord for iOS: the web player (web/app) in a WKWebView, with the
/// companion extension's work (web/ios-bridge) running beside it in the app's
/// own content world. See ios/README.md.
@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        Self.setUpAudioSession()
        // iOS resets the audio session when its media services restart, back
        // to a category that stops with the screen lock: set it again. A call
        // or Siri pausing the music is WebKit's to handle (it pauses and, when
        // iOS says so, resumes the element), so nothing more is done here.
        NotificationCenter.default.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { _ in Self.setUpAudioSession() }
        return true
    }

    /// Playback, not ambient: the music keeps going with the screen locked
    /// or the silent switch on (with UIBackgroundModes: audio in Info.plist).
    nonisolated private static func setUpAudioSession() {
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
        } catch {
            NSLog("BitChord: setting the audio session category failed: \(error)")
        }
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: "Default", sessionRole: connectingSceneSession.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let windowScene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = WebViewController()
        window.makeKeyAndVisible()
        self.window = window
    }
}
