-- 0011_file_metadata：条目文件媒体元数据缓存（时长 / 分辨率 / 编码 / 声道 / 帧率 / 缩略图）。
--
-- 由后台无窗口 libmpv 探测写入；按 (size_bytes, modified_ms) 判断是否过期。
-- 条目删除时由外键级联清理，扫描收敛删除条目同样联动清理。
CREATE TABLE IF NOT EXISTS file_metadata (
    item_id TEXT NOT NULL REFERENCES library_item (id) ON DELETE CASCADE,
    file_name TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    modified_ms INTEGER,
    duration_ms INTEGER,
    width INTEGER,
    height INTEGER,
    container TEXT,
    video_codec TEXT,
    audio_codec TEXT,
    audio_channels INTEGER,
    fps REAL,
    thumbnail_path TEXT,
    probed_at TEXT NOT NULL,
    PRIMARY KEY (item_id, file_name)
);
