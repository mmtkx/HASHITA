-- 单集是否已看到结尾（EOF）。
--
-- 续播时已完成的一集从 0 重新开始；播放过程写入任意进度都会清除完成标记，
-- 只有播放会话以 eof 收尾时才重新置位。
ALTER TABLE progress ADD COLUMN completed INTEGER NOT NULL DEFAULT 0;
