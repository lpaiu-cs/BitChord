import Foundation

/// The extension's `storage.local`: one JSON file in Application Support,
/// as the desktop app keeps it (web/desktop/src/storage.ts). It holds the
/// chosen YouTube channel, Spotify's device id, the Discord session and the
/// like; the page's own scripts can't read it.
@MainActor
final class KeyValueStore {
    private let file: URL
    private var values: [String: Any]?

    init() {
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        file = folder.appendingPathComponent("bitchord-extension.json")
    }

    private func load() -> [String: Any] {
        if let values { return values }
        var loaded: [String: Any] = [:]
        if let data = try? Data(contentsOf: file),
           let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            loaded = object
        }
        values = loaded
        return loaded
    }

    private func save(_ next: [String: Any]) {
        values = next
        guard let data = try? JSONSerialization.data(withJSONObject: next) else { return }
        try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        // It holds sign-in tokens (Discord's): they stay on this device, out of iCloud and computer backups.
        var url = file
        var resource = URLResourceValues()
        resource.isExcludedFromBackup = true
        try? url.setResourceValues(resource)
    }

    /// The stored values for [keys]; every value when [keys] is nil.
    func get(_ keys: [String]?) -> [String: Any] {
        let all = load()
        guard let keys else { return all }
        var found: [String: Any] = [:]
        for key in keys { if let value = all[key] { found[key] = value } }
        return found
    }

    func set(_ items: [String: Any]) {
        var next = load()
        for (key, value) in items { next[key] = value }
        save(next)
    }

    func remove(_ keys: [String]) {
        var next = load()
        for key in keys { next.removeValue(forKey: key) }
        save(next)
    }

    func clear() {
        save([:])
    }
}
