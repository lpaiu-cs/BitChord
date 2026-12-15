import Foundation

extension NativeStreamResolver {
    /// Match youtubeRadio's WEB mix, then the watch page's related videos
    /// when there is no mix. A refusal never triggers a different request.
    func radio(videoId: String, identity: Identity? = nil) async throws -> [Object] {
        guard NativeQueueEntry.validVideo(videoId) else { return [] }
        var body = ["videoId": videoId, "playlistId": "RD" + videoId]
        for _ in 0..<2 {
            let result = try await youtube(player: false, body: body, identity: identity)
            guard let contents = result["contents"] as? Object,
                  let watch = contents["twoColumnWatchNextResults"] as? Object else { return [] }
            let rows = Self.radioRows(watch, seed: videoId)
            if !rows.isEmpty { return rows }
            body["playlistId"] = nil
        }
        return []
    }

    static func radioRows(_ watch: Object, seed: String) -> [Object] {
        let panel = (watch["playlist"] as? Object)?["playlist"] as? Object
        let tracks = (panel?["contents"] as? [Object] ?? []).compactMap(RadioTrack.init)
        let current = tracks.first { $0.id == seed }
        var candidates = tracks.filter { $0.id != seed }
        if candidates.isEmpty {
            let secondary = (watch["secondaryResults"] as? Object)?["secondaryResults"] as? Object
            let related = secondary?["results"] as? [Object] ?? []
            candidates = related.flatMap { row in
                (row["itemSectionRenderer"] as? Object)?["contents"] as? [Object] ?? [row]
            }.compactMap(RadioTrack.init)
        }
        // As in playback/queue/builder.ts, limit repetitions of one artist
        // and skip duplicate recordings, including the seed's other cut.
        var seen: Set<String> = [seed]
        var recordings = Set(current.map { [$0.recording] } ?? [])
        var counts: [String: Int] = [:]
        var rows: [Object] = []
        for track in candidates where seen.insert(track.id).inserted {
            guard recordings.insert(track.recording).inserted else { continue }
            let artist = track.artist.lowercased()
            if !artist.isEmpty {
                let limit = artist == current?.artist.lowercased() ? 4 : 2
                guard counts[artist, default: 0] < limit else { continue }
                counts[artist, default: 0] += 1
            }
            var row: Object = ["videoId": track.id, "title": track.title, "artist": track.artist,
                               "duration": track.duration, "isVideo": track.isVideo]
            row["artwork"] = track.artwork
            rows.append(row)
        }
        return rows
    }

    private struct RadioTrack {
        let id: String
        let title: String
        let artist: String
        let artwork: String?
        let duration: Double
        let isVideo: Bool

        var recording: String {
            let normalized = title.lowercased()
                .replacingOccurrences(of: #"\s\|.*|\((official|lyric|audio|video|visuali[sz]er|from)[^)]*\)|\[[^]]*\]"#,
                                      with: "", options: .regularExpression)
                .replacingOccurrences(of: #"[^\p{L}\p{N}]+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespaces)
            return normalized.isEmpty ? id : artist.lowercased() + "/" + normalized
        }

        @MainActor init?(_ row: Object) {
            let videoId: String?
            let name: String
            let credit: String
            var time = ""
            if let model = row["lockupViewModel"] as? Object, model["contentType"] as? String == "LOCKUP_CONTENT_TYPE_VIDEO" {
                videoId = model["contentId"] as? String
                let metadata = (model["metadata"] as? Object)?["lockupMetadataViewModel"] as? Object
                name = Self.text(metadata?["title"])
                let view = (metadata?["metadata"] as? Object)?["contentMetadataViewModel"] as? Object
                let byline = (view?["metadataRows"] as? [Object])?.first?["metadataParts"] as? [Object]
                credit = Self.text(byline?.first?["text"])
                let image = (model["contentImage"] as? Object)?["thumbnailViewModel"] as? Object
                artwork = NativeStreamResolver.artwork(["thumbnails": (image?["image"] as? Object)?["sources"] ?? []])
                for overlay in image?["overlays"] as? [Object] ?? [] {
                    let bottom = overlay["thumbnailBottomOverlayViewModel"] as? Object
                    for item in bottom?["badges"] as? [Object] ?? [] {
                        guard let badge = item["thumbnailBadgeViewModel"] as? Object else { continue }
                        let style = badge["badgeStyle"] as? String ?? ""
                        if style.contains("LIVE") || style.contains("UPCOMING") { return nil }
                        if let label = badge["text"] as? String, label.contains(":") { time = label }
                    }
                }
            } else {
                guard let video = (row["playlistPanelVideoRenderer"] ?? row["compactVideoRenderer"] ?? row["videoRenderer"]) as? Object,
                      video["isPlayable"] as? Bool != false, video["upcomingEventData"] == nil else { return nil }
                for overlay in video["thumbnailOverlays"] as? [Object] ?? [] {
                    let status = overlay["thumbnailOverlayTimeStatusRenderer"] as? Object
                    if let style = status?["style"] as? String, ["LIVE", "UPCOMING"].contains(style) { return nil }
                }
                videoId = video["videoId"] as? String
                name = Self.text(video["title"])
                credit = Self.text(video["shortBylineText"] ?? video["longBylineText"] ?? video["ownerText"])
                artwork = NativeStreamResolver.artwork(video["thumbnail"])
                time = Self.text(video["lengthText"])
            }
            guard let videoId, NativeQueueEntry.validVideo(videoId), !name.isEmpty else { return nil }
            id = videoId
            title = name
            artist = credit.replacingOccurrences(of: #"(?i)\s*-\s*topic$"#, with: "", options: .regularExpression)
            isVideo = artist == credit
            duration = time.range(of: #"^\d{1,3}(:\d{2}){1,2}$"#, options: .regularExpression) == nil
                ? 0 : time.split(separator: ":").reduce(0) { $0 * 60 + (Double($1) ?? 0) }
        }

        private static func text(_ data: Any?) -> String {
            guard let field = data as? Object else { return "" }
            let runs = field["runs"] as? [Object] ?? []
            let value = field["simpleText"] as? String ?? field["content"] as? String ?? runs.compactMap { $0["text"] as? String }.joined()
            return value.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }
}
