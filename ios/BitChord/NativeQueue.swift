import Foundation

/// The order includes the listener's edits and the actual shuffled order.
/// Two entries with the same recording are still two distinct queue slots.
struct NativeQueueEntry {
    let id: String
    let videoId: String
    let title: String
    let artist: String
    let artwork: String?
    let duration: Double
    let tier: String

    init?(_ data: [String: Any]) {
        guard let id = data["entryId"] as? String, !id.isEmpty, id.utf8.count <= 256,
              let video = data["videoId"] as? String, Self.validVideo(video) else { return nil }
        self.id = id
        videoId = video
        title = data["title"] as? String ?? ""
        artist = data["artist"] as? String ?? ""
        artwork = data["artwork"] as? String
        let seconds = data["duration"] as? Double ?? 0
        duration = seconds.isFinite && seconds > 0 ? seconds : 0
        tier = data["tier"] as? String ?? "context"
    }

    static func validVideo(_ id: String) -> Bool {
        id.utf8.count == 11 && id.utf8.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }

    var payload: [String: Any] {
        var result: [String: Any] = ["entryId": id, "videoId": videoId, "title": title,
                                     "artist": artist, "duration": duration, "tier": tier]
        result["artwork"] = artwork
        return result
    }
}

struct NativeQueue {
    private(set) var entries: [NativeQueueEntry]
    private(set) var index: Int
    let mode: String
    let autoplay: Bool
    let hasContinuation: Bool
    let allowRadio: Bool
    let musicOnly: Bool
    var current: NativeQueueEntry { entries[index] }
    var upcoming: Int { entries.count - index - 1 }

    init?(_ data: [String: Any], videoId: String) {
        guard let current = data["entryId"] as? String,
              let rows = data["entries"] as? [[String: Any]], !rows.isEmpty else { return nil }
        let entries = rows.compactMap(NativeQueueEntry.init)
        guard entries.count == rows.count, Set(entries.map(\.id)).count == rows.count,
              let index = entries.firstIndex(where: { $0.id == current && $0.videoId == videoId }) else { return nil }
        self.entries = entries
        self.index = index
        mode = data["repeat"] as? String ?? "off"
        autoplay = data["autoplay"] as? Bool == true
        hasContinuation = data["hasContinuation"] as? Bool == true
        allowRadio = autoplay && !hasContinuation && mode == "off" && data["allowRadio"] as? Bool == true
        musicOnly = data["musicOnly"] as? Bool == true
    }

    func next(automatic: Bool) -> Int? {
        if automatic && mode == "one" { return index }
        if upcoming > 0 { return index + 1 }
        // The last loaded row may not be the end of the playlist.
        guard !hasContinuation, mode == "all" || mode == "one" else { return nil }
        return entries.firstIndex { $0.tier != "user" }
    }

    var previous: Int? {
        if index > 0 { return index - 1 }
        return mode == "all" && entries.count > 1 ? entries.count - 1 : nil
    }

    /// Wait for the first context or autoplay song to actually start before
    /// removing hand-queued songs. Keep later additions, even duplicate songs.
    mutating func consumePlayedUserEntries() -> [String] {
        guard index > 0, current.tier == "context" || current.tier == "autoplay" else { return [] }
        let dropped = entries.prefix(index).compactMap { $0.tier == "user" ? $0.id : nil }
        guard !dropped.isEmpty else { return [] }
        let ids = Set(dropped)
        entries.removeAll { ids.contains($0.id) }
        index -= dropped.count
        return dropped
    }

    /// Hand-queued tracks are consumed once per context, even on repeat-all.
    mutating func move(to target: Int, forward: Bool) -> [String] {
        if forward && index == entries.count - 1 && entries[target].tier != "user" {
            let id = entries[target].id
            let dropped = entries.filter { $0.tier == "user" }.map(\.id)
            entries.removeAll { $0.tier == "user" }
            index = entries.firstIndex { $0.id == id } ?? 0
            return dropped
        }
        index = target
        return []
    }

    mutating func appendRadio(_ rows: [[String: Any]]) -> [NativeQueueEntry] {
        guard allowRadio else { return [] }
        var seen = Set(entries.map(\.videoId))
        var extra: [NativeQueueEntry] = []
        for var row in rows {
            if musicOnly && row["isVideo"] as? Bool == true { continue }
            row["entryId"] = "radio-" + UUID().uuidString
            row["tier"] = "autoplay"
            guard let item = NativeQueueEntry(row), seen.insert(item.videoId).inserted else { continue }
            extra.append(item)
            if extra.count >= 10 { break }
        }
        entries += extra
        return extra
    }
}
