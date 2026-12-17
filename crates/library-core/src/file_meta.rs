//! 条目文件媒体元数据缓存（0011 迁移）。
//!
//! 探测结果按 `(item_id, file_name)` 存储，用文件大小与修改时间判断是否过期；
//! 条目被删除时由外键级联清理。

use std::sync::Arc;

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::db::Db;
use crate::error::Result;
use crate::time::now_iso8601;

/// `file_metadata` 一行（不含 `item_id` 的前端 DTO 由应用层组装）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMetaRecord {
    pub item_id: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub modified_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub container: Option<String>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub audio_channels: Option<u32>,
    pub fps: Option<f64>,
    pub thumbnail_path: Option<String>,
    pub probed_at: String,
}

/// 新建探测记录时使用的字段集合（不用先拼 `probed_at`）。
#[derive(Debug, Clone)]
pub struct NewFileMeta {
    pub item_id: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub modified_ms: Option<i64>,
    pub duration_ms: Option<i64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub container: Option<String>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub audio_channels: Option<u32>,
    pub fps: Option<f64>,
    pub thumbnail_path: Option<String>,
}

pub trait FileMetadataRepository: Send + Sync {
    fn list_by_item(&self, item_id: &str) -> Result<Vec<FileMetaRecord>>;
    fn upsert(&self, record: &NewFileMeta) -> Result<()>;
    /// 删除该条目下不在 `files` 里的旧缓存（文件被删/改名后收敛，不动磁盘）。
    fn retain_files(&self, item_id: &str, files: &[String]) -> Result<usize>;
    /// 更新某个文件的缩略图路径。
    fn set_thumbnail(&self, item_id: &str, file_name: &str, path: &str) -> Result<()>;
}

pub struct SqliteFileMetadataRepository {
    db: Arc<Db>,
}

impl SqliteFileMetadataRepository {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }
}

impl FileMetadataRepository for SqliteFileMetadataRepository {
    fn list_by_item(&self, item_id: &str) -> Result<Vec<FileMetaRecord>> {
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(
                "SELECT item_id, file_name, size_bytes, modified_ms, duration_ms, width, height,
                        container, video_codec, audio_codec, audio_channels, fps, thumbnail_path,
                        probed_at
                 FROM file_metadata WHERE item_id = ?1 ORDER BY file_name",
            )?;
            let rows = stmt.query_map([item_id], |row| {
                Ok(FileMetaRecord {
                    item_id: row.get(0)?,
                    file_name: row.get(1)?,
                    size_bytes: row.get::<_, i64>(2)?.max(0) as u64,
                    modified_ms: row.get(3)?,
                    duration_ms: row.get(4)?,
                    width: row
                        .get::<_, Option<i64>>(5)?
                        .map(|value| value.max(0) as u32),
                    height: row
                        .get::<_, Option<i64>>(6)?
                        .map(|value| value.max(0) as u32),
                    container: row.get(7)?,
                    video_codec: row.get(8)?,
                    audio_codec: row.get(9)?,
                    audio_channels: row
                        .get::<_, Option<i64>>(10)?
                        .map(|value| value.max(0) as u32),
                    fps: row.get(11)?,
                    thumbnail_path: row.get(12)?,
                    probed_at: row.get(13)?,
                })
            })?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            Ok(out)
        })
    }

    fn upsert(&self, record: &NewFileMeta) -> Result<()> {
        let now = now_iso8601();
        self.db.with_conn(|conn| {
            conn.execute(
                "INSERT INTO file_metadata
                    (item_id, file_name, size_bytes, modified_ms, duration_ms, width, height,
                     container, video_codec, audio_codec, audio_channels, fps, thumbnail_path,
                     probed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(item_id, file_name) DO UPDATE SET
                    size_bytes = excluded.size_bytes,
                    modified_ms = excluded.modified_ms,
                    duration_ms = excluded.duration_ms,
                    width = excluded.width,
                    height = excluded.height,
                    container = excluded.container,
                    video_codec = excluded.video_codec,
                    audio_codec = excluded.audio_codec,
                    audio_channels = excluded.audio_channels,
                    fps = excluded.fps,
                    thumbnail_path = COALESCE(excluded.thumbnail_path, file_metadata.thumbnail_path),
                    probed_at = excluded.probed_at",
                params![
                    record.item_id,
                    record.file_name,
                    record.size_bytes as i64,
                    record.modified_ms,
                    record.duration_ms,
                    record.width.map(i64::from),
                    record.height.map(i64::from),
                    record.container,
                    record.video_codec,
                    record.audio_codec,
                    record.audio_channels.map(i64::from),
                    record.fps,
                    record.thumbnail_path,
                    now
                ],
            )?;
            Ok(())
        })
    }

    fn retain_files(&self, item_id: &str, files: &[String]) -> Result<usize> {
        self.db.with_conn(|conn| {
            let existing: Vec<String> = {
                let mut stmt =
                    conn.prepare("SELECT file_name FROM file_metadata WHERE item_id = ?1")?;
                let rows = stmt.query_map([item_id], |row| row.get::<_, String>(0))?;
                let mut names = Vec::new();
                for row in rows {
                    names.push(row?);
                }
                names
            };
            let keep: std::collections::HashSet<&str> = files.iter().map(String::as_str).collect();
            let mut removed = 0;
            for name in existing {
                if !keep.contains(name.as_str()) {
                    removed += conn.execute(
                        "DELETE FROM file_metadata WHERE item_id = ?1 AND file_name = ?2",
                        params![item_id, name],
                    )?;
                }
            }
            Ok(removed)
        })
    }

    fn set_thumbnail(&self, item_id: &str, file_name: &str, path: &str) -> Result<()> {
        self.db.with_conn(|conn| {
            conn.execute(
                "UPDATE file_metadata SET thumbnail_path = ?3 WHERE item_id = ?1 AND file_name = ?2",
                params![item_id, file_name, path],
            )?;
            Ok(())
        })
    }
}
