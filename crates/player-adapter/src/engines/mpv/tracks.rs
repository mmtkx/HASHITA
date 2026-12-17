//! 轨道列表类型与 `track-list` 节点解析。

use serde::Serialize;

use super::properties::NodeValue;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Video,
    Audio,
    Subtitle,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackInfo {
    pub id: i64,
    pub kind: TrackKind,
    pub title: Option<String>,
    pub lang: Option<String>,
    pub codec: Option<String>,
    pub selected: bool,
    pub default: bool,
    pub forced: bool,
    pub external: bool,
    pub external_filename: Option<String>,
}

impl TrackInfo {
    pub(crate) fn selected_id(tracks: &[TrackInfo], kind: TrackKind) -> Option<i64> {
        tracks
            .iter()
            .find(|track| track.kind == kind && track.selected)
            .map(|track| track.id)
    }
}

fn non_empty(value: Option<&str>) -> Option<String> {
    value.filter(|text| !text.is_empty()).map(ToOwned::to_owned)
}

fn parse_track(node: &NodeValue) -> Option<TrackInfo> {
    let id = node.get("id")?.as_i64()?;
    let kind = match node.get("type").and_then(NodeValue::as_str) {
        Some("video") => TrackKind::Video,
        Some("audio") => TrackKind::Audio,
        Some("sub") => TrackKind::Subtitle,
        _ => TrackKind::Unknown,
    };
    let flag = |key: &str| node.get(key).and_then(NodeValue::as_bool).unwrap_or(false);
    Some(TrackInfo {
        id,
        kind,
        title: non_empty(node.get("title").and_then(NodeValue::as_str)),
        lang: non_empty(node.get("lang").and_then(NodeValue::as_str)),
        codec: non_empty(node.get("codec").and_then(NodeValue::as_str)),
        selected: flag("selected"),
        default: flag("default"),
        forced: flag("forced"),
        external: flag("external"),
        external_filename: non_empty(node.get("external-filename").and_then(NodeValue::as_str)),
    })
}

pub(crate) fn parse_track_list(node: &NodeValue) -> Vec<TrackInfo> {
    let NodeValue::Array(items) = node else {
        return Vec::new();
    };
    items.iter().filter_map(parse_track).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(value: &str) -> NodeValue {
        NodeValue::Str(value.to_owned())
    }

    fn track(id: i64, kind: &str, selected: bool, external: bool) -> NodeValue {
        NodeValue::Map(vec![
            ("id".to_owned(), NodeValue::Int(id)),
            ("type".to_owned(), text(kind)),
            ("title".to_owned(), text("")),
            ("lang".to_owned(), text("jpn")),
            ("codec".to_owned(), text("aac")),
            ("selected".to_owned(), NodeValue::Bool(selected)),
            ("default".to_owned(), NodeValue::Bool(false)),
            ("forced".to_owned(), NodeValue::Bool(false)),
            ("external".to_owned(), NodeValue::Bool(external)),
            (
                "external-filename".to_owned(),
                text(if external { "D:/subs/zh.ass" } else { "" }),
            ),
        ])
    }

    #[test]
    fn parses_audio_and_external_subtitle_tracks() {
        let node = NodeValue::Array(vec![
            track(1, "video", true, false),
            track(2, "audio", true, false),
            track(3, "sub", false, true),
        ]);
        let tracks = parse_track_list(&node);
        assert_eq!(tracks.len(), 3);
        assert_eq!(tracks[1].kind, TrackKind::Audio);
        assert_eq!(tracks[1].lang.as_deref(), Some("jpn"));
        assert_eq!(tracks[1].title, None, "空标题规范化为 None");
        assert_eq!(tracks[2].kind, TrackKind::Subtitle);
        assert!(tracks[2].external);
        assert_eq!(
            tracks[2].external_filename.as_deref(),
            Some("D:/subs/zh.ass")
        );
        assert_eq!(TrackInfo::selected_id(&tracks, TrackKind::Audio), Some(2));
        assert_eq!(TrackInfo::selected_id(&tracks, TrackKind::Subtitle), None);
    }
}
