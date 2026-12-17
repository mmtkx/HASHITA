-- 0010_video_kind：放宽 library_item.kind 约束以支持本地视频（video），并新增条目级自动连播设置。
--
-- SQLite 不能直接修改 CHECK 约束，只能重建表。迁移执行前由 migrate.rs 临时关闭
-- foreign_keys，避免 DROP TABLE 触发子表级联删除；完成后会恢复并做 foreign_key_check。
CREATE TABLE library_item_new (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('anime', 'game', 'video')),
    title TEXT NOT NULL,
    bangumi_subject_id INTEGER,
    folder_path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    collection_status INTEGER,
    rating INTEGER,
    collection_updated_at TEXT,
    file_filter TEXT,
    nsfw TEXT NOT NULL DEFAULT 'unknown',
    auto_next INTEGER CHECK (auto_next IN (0, 1))
);

INSERT INTO library_item_new
    (id, kind, title, bangumi_subject_id, folder_path, created_at, updated_at,
     collection_status, rating, collection_updated_at, file_filter, nsfw, auto_next)
SELECT id, kind, title, bangumi_subject_id, folder_path, created_at, updated_at,
       collection_status, rating, collection_updated_at, file_filter, nsfw, NULL
FROM library_item;

DROP TABLE library_item;
ALTER TABLE library_item_new RENAME TO library_item;

CREATE UNIQUE INDEX IF NOT EXISTS idx_library_item_scope
    ON library_item (folder_path, IFNULL(file_filter, ''));
CREATE INDEX IF NOT EXISTS idx_library_item_kind ON library_item (kind);
CREATE INDEX IF NOT EXISTS idx_library_item_bangumi ON library_item (bangumi_subject_id);
CREATE INDEX IF NOT EXISTS idx_library_item_nsfw ON library_item (nsfw);
