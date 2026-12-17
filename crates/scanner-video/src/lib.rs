//! 本地视频扫描器（课程 / 录屏等）。
//!
//! 规则（2026-12-17 与所有者确认）：
//! - 根目录下每个第一层子目录 = 1 个条目，目录名作标题，目录内视频递归收集后按自然序编号；
//! - 根目录直属散放视频整体归入 1 个条目，标题取根目录名，`file_filter = "loose"`，
//!   与子目录条目靠 `(folder_path, file_filter)` 区分；
//! - 不解析作品名/季号/特典，所有视频按自然序顺延成 1..N 集，保留观看进度与续播。

mod media;

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use library_core::events::EventPublisher;
use library_core::model::{ItemKind, MediaFile, MediaProbe, NewItem, ScanReport, UpsertOutcome};
use library_core::repo::LibraryRepository;
use library_core::{paths, AppEvent, Result};

pub use media::is_video_file;

/// 根目录直属散放视频条目的分组键。
pub const LOOSE_FILTER: &str = "loose";

/// 探测/扫描递归深度上限，足够覆盖 `课程/章节/视频` 这类结构。
const MAX_DEPTH: usize = 4;

/// 本地视频扫描器。
pub struct VideoScanner;

impl VideoScanner {
    pub fn new() -> Self {
        Self
    }

    pub fn kind(&self) -> ItemKind {
        ItemKind::Video
    }

    /// 扫描本地视频根目录并写入 `library_item`。
    pub fn scan(
        &self,
        root: &Path,
        repo: &dyn LibraryRepository,
        events: &dyn EventPublisher,
    ) -> Result<ScanReport> {
        paths::ensure_directory(root)?;
        let mut report = ScanReport::new(ItemKind::Video, root);
        let mut planned: BTreeMap<String, (PathBuf, Option<String>, String)> = BTreeMap::new();

        for entry in std::fs::read_dir(root).map_err(|err| library_core::CoreError::Io {
            path: root.to_path_buf(),
            reason: err.to_string(),
        })? {
            let Ok(entry) = entry else { continue };
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if !file_type.is_dir() {
                continue;
            }
            if media::should_skip_dir(&path) {
                continue;
            }
            report.folders_seen += 1;
            let videos = media::collect_videos(&path, MAX_DEPTH)?;
            if videos.is_empty() {
                continue;
            }
            let title = path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_default();
            planned.insert(path.to_string_lossy().to_string(), (path, None, title));
        }

        // 根目录直属散放视频整体一个条目，标题取根目录名。
        let direct = media::direct_videos(root)?;
        if !direct.is_empty() {
            let title = root
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| root.to_string_lossy().to_string());
            planned.insert(
                format!("{}|{LOOSE_FILTER}", root.to_string_lossy()),
                (root.to_path_buf(), Some(LOOSE_FILTER.to_owned()), title),
            );
        }

        let mut kept: HashSet<String> = HashSet::new();
        for (key, (folder, filter, title)) in planned {
            let new_item = NewItem {
                kind: ItemKind::Video,
                title,
                folder_path: folder.to_string_lossy().to_string(),
                file_filter: filter,
            };
            let outcome = repo.upsert_scanned(&new_item)?;
            match &outcome {
                UpsertOutcome::Created(item) => {
                    events.publish(AppEvent::LibraryItemCreated {
                        id: item.id.clone(),
                        kind: item.kind,
                        title: item.title.clone(),
                        folder_path: item.folder_path.clone(),
                    });
                }
                UpsertOutcome::Updated(item) => {
                    events.publish(AppEvent::LibraryItemUpdated {
                        id: item.id.clone(),
                        kind: item.kind,
                        title: item.title.clone(),
                        folder_path: item.folder_path.clone(),
                    });
                }
                UpsertOutcome::Unchanged(_) => {}
            }
            report.record(&outcome);
            kept.insert(key);
        }

        // 按本次产出集合收敛孤儿记录（换根目录后旧条目也会被清掉；只删库不动文件）。
        for item in repo.list_items(Some(ItemKind::Video))? {
            let filter = item.file_filter.as_deref();
            let key = match filter {
                Some(filter) => format!("{}|{filter}", item.folder_path),
                None => item.folder_path.clone(),
            };
            if kept.contains(&key) {
                continue;
            }
            if let Err(err) = repo.delete_item(&item.id) {
                tracing::warn!(error = %err, item = %item.id, "清理失效本地视频条目失败");
                continue;
            }
            events.publish(AppEvent::LibraryItemDeleted {
                id: item.id.clone(),
                kind: ItemKind::Video,
                title: item.title.clone(),
            });
        }

        tracing::info!(
            root = %root.display(),
            folders = report.folders_seen,
            created = report.created,
            updated = report.updated,
            unchanged = report.unchanged,
            "本地视频扫描完成"
        );
        Ok(report)
    }

    /// 探测条目目录内的视频文件。`filter = Some("loose")` 只取目录直属视频。
    pub fn probe(&self, folder: &Path, filter: Option<&str>) -> Result<MediaProbe> {
        let mut collected = if filter == Some(LOOSE_FILTER) {
            media::direct_videos(folder)?
        } else {
            media::collect_videos(folder, MAX_DEPTH)?
        };
        collected.sort_by(|left, right| media::natural_cmp(&left.relative, &right.relative));
        let files: Vec<MediaFile> = collected
            .into_iter()
            .enumerate()
            .map(|(index, file)| {
                let group = file
                    .relative
                    .rfind('/')
                    .map(|position| file.relative[..position].to_string());
                MediaFile {
                    name: file.relative,
                    size_bytes: file.size_bytes,
                    episode: Some((index as u32) + 1),
                    group,
                    special: false,
                    special_index: None,
                }
            })
            .collect();
        Ok(MediaProbe {
            file_count: files.len(),
            episode_hint: None,
            files,
        })
    }
}

impl Default for VideoScanner {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use library_core::db::Db;
    use library_core::repo::SqliteRepository;
    use std::sync::Arc;

    struct NoEvents;
    impl EventPublisher for NoEvents {
        fn publish(&self, _event: AppEvent) -> usize {
            0
        }
    }

    #[test]
    fn scan_groups_first_level_dirs_and_root_loose_videos() {
        let base =
            std::env::temp_dir().join(format!("hashita-scanner-video-{}", uuid::Uuid::new_v4()));
        let root = base.join("课程根");
        std::fs::create_dir_all(root.join("课程A")).expect("mkdir");
        std::fs::create_dir_all(&root).expect("mkdir root");
        std::fs::write(root.join("课程A").join("第2课.mp4"), b"x").expect("write");
        std::fs::write(root.join("课程A").join("第10课.mp4"), b"x").expect("write");
        std::fs::write(root.join("散放01.mkv"), b"x").expect("write");
        std::fs::write(root.join("散放02.mkv"), b"x").expect("write");

        let db = Db::open_in_memory().expect("db");
        db.migrate().expect("migrate");
        let repo = SqliteRepository::new(Arc::new(db));
        let scanner = VideoScanner::new();
        let report = scanner.scan(&root, &repo, &NoEvents).expect("scan");
        assert_eq!(report.created, 2);

        let items = repo.list_items(Some(ItemKind::Video)).expect("items");
        assert_eq!(items.len(), 2);
        let course = items
            .iter()
            .find(|item| item.title == "课程A")
            .expect("course");
        let probe = scanner
            .probe(Path::new(&course.folder_path), None)
            .expect("probe");
        let names: Vec<&str> = probe.files.iter().map(|file| file.name.as_str()).collect();
        assert_eq!(names, ["第2课.mp4", "第10课.mp4"]);
        assert_eq!(probe.files[0].episode, Some(1));

        let loose = items
            .iter()
            .find(|item| item.title == "课程根")
            .expect("loose");
        assert_eq!(loose.file_filter.as_deref(), Some(LOOSE_FILTER));
        let loose_probe = scanner
            .probe(Path::new(&loose.folder_path), Some(LOOSE_FILTER))
            .expect("probe loose");
        assert_eq!(loose_probe.files.len(), 2);

        let _ = std::fs::remove_dir_all(&base);
    }
}
