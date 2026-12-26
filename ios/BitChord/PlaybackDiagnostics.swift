import Foundation

/// A small local trace for a stall that happened before the phone was
/// unlocked. No URLs, song names, cookies, account or device identifiers.
final class PlaybackDiagnostics: @unchecked Sendable {
    static let shared = PlaybackDiagnostics()
    private let writer = DispatchQueue(label: "BitChord.playback.trace", qos: .utility)
    private let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
        .appendingPathComponent("playback-events.log")

    enum Lookup: String { case session, player, playlist, radio }

    // The underlying network error can contain a signed URL. Accept only a
    // fixed operation name and numbers, including for speculative requests.
    func lookupFailure(_ step: Lookup, since start: TimeInterval, code: Int = 0, status: Int = 0) {
        let now = ProcessInfo.processInfo.systemUptime
        write(String(format: "%.3f network %@ failedAfterMs=%.0f code=%d status=%d\n",
                     now, step.rawValue, (now - start) * 1000, code, status))
    }

    func record(_ event: String, sequence: Int, position: Double, buffered: Double, rate: Float,
                reason: String, error: Int, status: Int, background: Bool) {
        let uptime = ProcessInfo.processInfo.systemUptime
        let line = String(format: "%.3f %@ %@ #%d pos=%.2f ahead=%.2f rate=%.2f wait=%@ code=%d status=%d\n",
                          uptime, background ? "bg" : "fg", event, sequence, position, buffered, rate, reason, error, status)
        write(line)
    }

    private func write(_ line: String) {
        guard let file else { return }
        writer.async {
            let data = Data(line.utf8)
            if let handle = try? FileHandle(forWritingTo: file) {
                defer { try? handle.close() }
                if let size = try? handle.seekToEnd(), size < 64 * 1024 {
                    try? handle.write(contentsOf: data)
                    return
                }
            }
            try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        }
    }
}
