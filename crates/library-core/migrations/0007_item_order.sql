-- 分类内条目的手动排序。
--
-- 0 起的连续序号，新建归属时取 max+1；读取按 (sort_order, title) 排，
-- 没手动排过的条目自然按标题走。条目身份仍是 item_key，排序只属于「这个分类下的这个条目」。
ALTER TABLE item_category ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
