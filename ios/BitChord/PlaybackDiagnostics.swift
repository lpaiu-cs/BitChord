import Foundation

/// A small local trace for a stall that happened before the phone was
/// unlocked. No URLs, song names, cookies, account or device identifiers.
final class PlaybackDiagnostics: @unchecked Sendable {
    static let shared = PlaybackDiagnostics()
    private let writer = DispatchQueue(label: "BitChord.playback.trace", qos: .utility)
    private let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
        .appendingPathComponent("playback-events.log")

    func record(_ event: String, sequence: Int, position: Double, buffered: Double, rate: Float,
                reason: String, error: Int, status: Int, background: Bool) {
        guard let file else { return }
        let uptime = ProcessInfo.processInfo.systemUptime
        let line = String(format: "%.3f %@ %@ #%d pos=%.2f ahead=%.2f rate=%.2f wait=%@ code=%d status=%d\n",
                          uptime, background ? "bg" : "fg", event, sequence, position, buffered, rate, reason, error, status)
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
