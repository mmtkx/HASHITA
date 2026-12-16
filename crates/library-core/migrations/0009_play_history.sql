-- 播放历史：每个 (item_id, episode) 只保留一行，重复播放更新而不是新增记录。
--
-- 位置与完成状态仍以 progress 为准（这里只记录「播过哪一集、对应哪个文件、是否特典」），
-- 因此正片与特典（episode 全局唯一，见扫描器）不会相互覆盖；删除条目时级联清理。
CREATE TABLE IF NOT EXISTS play_history (
    item_id TEXT NOT NULL REFERENCES library_item (id) ON DELETE CASCADE,
    episode INTEGER NOT NULL,
    file_name TEXT NOT NULL,
    special INTEGER NOT NULL DEFAULT 0,
    special_index INTEGER,
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (item_id, episode)
);

CREATE INDEX IF NOT EXISTS idx_play_history_updated
    ON play_history (updated_at DESC);
