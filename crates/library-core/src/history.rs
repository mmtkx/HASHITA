use std::sync::Arc;

use rusqlite::{params, OptionalExtension, Row};

use crate::db::Db;
use crate::error::Result;
use crate::model::PlayHistoryEntry;
use crate::time::now_iso8601;

const COLUMNS: &str = "item_id, episode, file_name, special, special_index, started_at, updated_at";

/// 播放历史仓储（0009 迁移）。
///
/// 主键 `(item_id, episode)` 与进度键一致：同一集（含没有集号、按顺序补号的本地视频）
/// 重复播放只更新同一行，不会产生重复历史；正片与特典的 episode 全局唯一，互不覆盖。
pub trait PlayHistoryRepository: Send + Sync {
    /// 记录一次播放开始：不存在则插入，存在则刷新文件与最近播放时间（保留首次播放时间）。
    fn record_started(
        &self,
        item_id: &str,
        episode: u32,
        file_name: &str,
        special: bool,
        special_index: Option<u32>,
    ) -> Result<PlayHistoryEntry>;

    fn get(&self, item_id: &str, episode: u32) -> Result<Option<PlayHistoryEntry>>;

    /// 刷新最近播放时间（播放结束 / 手动校正时调用）。
    fn touch(&self, item_id: &str, episode: u32) -> Result<usize>;

    /// 删除某集历史（手动校正为 0 秒 = 未看时调用）。
    fn remove(&self, item_id: &str, episode: u32) -> Result<usize>;

    /// 最近播放的记录，按最近更新时间倒序。
    fn list_recent(&self, limit: usize) -> Result<Vec<PlayHistoryEntry>>;

    /// 某条目全部播放历史（详情页每行「上次观看」用）。
    fn list_for_item(&self, item_id: &str) -> Result<Vec<PlayHistoryEntry>>;
}

pub struct SqlitePlayHistoryRepository {
    db: Arc<Db>,
}

impl SqlitePlayHistoryRepository {
    pub fn new(db: Arc<Db>) -> Self {
        Self { db }
    }
}

fn map_row(row: &Row<'_>) -> rusqlite::Result<PlayHistoryEntry> {
    Ok(PlayHistoryEntry {
        item_id: row.get(0)?,
        episode: row.get(1)?,
        file_name: row.get(2)?,
        special: row.get(3)?,
        special_index: row.get(4)?,
        started_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

impl PlayHistoryRepository for SqlitePlayHistoryRepository {
    fn record_started(
        &self,
        item_id: &str,
        episode: u32,
        file_name: &str,
        special: bool,
        special_index: Option<u32>,
    ) -> Result<PlayHistoryEntry> {
        let now = now_iso8601();
        self.db.with_conn(|conn| {
            let affected = conn.execute(
                "INSERT INTO play_history
                     (item_id, episode, file_name, special, special_index, started_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
                 ON CONFLICT(item_id, episode)
                 DO UPDATE SET file_name = excluded.file_name,
                               special = excluded.special,
                               special_index = excluded.special_index,
                               updated_at = excluded.updated_at",
                params![
                    item_id,
                    episode as i64,
                    file_name,
                    special,
                    special_index.map(i64::from),
                    now
                ],
            )?;
            if affected == 0 {
                return Err(crate::error::CoreError::ItemNotFound(item_id.to_owned()));
            }
            conn.query_row(
                &format!("SELECT {COLUMNS} FROM play_history WHERE item_id = ?1 AND episode = ?2"),
                params![item_id, episode as i64],
                map_row,
            )
            .optional()?
            .ok_or_else(|| crate::error::CoreError::ItemNotFound(item_id.to_owned()))
        })
    }

    fn get(&self, item_id: &str, episode: u32) -> Result<Option<PlayHistoryEntry>> {
        self.db.with_conn(|conn| {
            Ok(conn
                .query_row(
                    &format!(
                        "SELECT {COLUMNS} FROM play_history WHERE item_id = ?1 AND episode = ?2"
                    ),
                    params![item_id, episode as i64],
                    map_row,
                )
                .optional()?)
        })
    }

    fn touch(&self, item_id: &str, episode: u32) -> Result<usize> {
        let now = now_iso8601();
        self.db.with_conn(|conn| {
            Ok(conn.execute(
                "UPDATE play_history SET updated_at = ?3 WHERE item_id = ?1 AND episode = ?2",
                params![item_id, episode as i64, now],
            )?)
        })
    }

    fn remove(&self, item_id: &str, episode: u32) -> Result<usize> {
        self.db.with_conn(|conn| {
            Ok(conn.execute(
                "DELETE FROM play_history WHERE item_id = ?1 AND episode = ?2",
                params![item_id, episode as i64],
            )?)
        })
    }

    fn list_for_item(&self, item_id: &str) -> Result<Vec<PlayHistoryEntry>> {
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS} FROM play_history WHERE item_id = ?1 ORDER BY episode ASC"
            ))?;
            let rows = stmt.query_map([item_id], map_row)?;
            let mut entries = Vec::new();
            for row in rows {
                entries.push(row?);
            }
            Ok(entries)
        })
    }

    fn list_recent(&self, limit: usize) -> Result<Vec<PlayHistoryEntry>> {
        let limit = limit.clamp(1, 200) as i64;
        self.db.with_conn(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS} FROM play_history ORDER BY updated_at DESC, rowid DESC LIMIT ?1"
            ))?;
            let rows = stmt.query_map([limit], map_row)?;
            let mut entries = Vec::new();
            for row in rows {
                entries.push(row?);
            }
            Ok(entries)
        })
    }
}
