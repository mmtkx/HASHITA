import { Inbox, Search } from 'lucide-react';
import { useMemo, useState } from 'react';

import { assignItemsToCategory } from '../api';
import type { Category, ItemCandidate } from '../api';
import TechModal from './ui/TechModal';

interface UnclassifiedDialogProps {
  items: ItemCandidate[];
  categories: Category[];
  hideNsfw: boolean;
  onClose: () => void;
  onAssigned: () => void;
}

/** 按 parentId 排序成「父在前、子紧随」，给下拉框加缩进用。 */
function flattenCategories(categories: Category[]): { id: string; label: string }[] {
  const children = new Map<string | null, Category[]>();
  for (const category of categories) {
    const bucket = children.get(category.parentId) ?? [];
    bucket.push(category);
    children.set(category.parentId, bucket);
  }
  const rows: { id: string; label: string }[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const category of children.get(parentId) ?? []) {
      rows.push({
        id: category.id,
        label: `${'　'.repeat(depth)}${depth > 0 ? '└ ' : ''}${category.name}`,
      });
      walk(category.id, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

/**
 * 「未分类」节点：列出还没归入任何分类的条目，勾选后一次性归入目标分类。
 *
 * 分类页的卡片网格是「进入某一层」的导航，条目拖拽需要目标卡在视野内；
 * 未分类条目往往跨很多层，所以这里用列表 + 目标下拉，避免来回翻页。
 */
export default function UnclassifiedDialog({
  items,
  categories,
  hideNsfw,
  onClose,
  onAssigned,
}: UnclassifiedDialogProps) {
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options = useMemo(() => flattenCategories(categories), [categories]);
  const [target, setTarget] = useState(options[0]?.id ?? '');

  const visible = useMemo(() => {
    const trimmed = keyword.trim().toLowerCase();
    return items.filter((item) => {
      if (hideNsfw && item.nsfw === 'adult') return false;
      if (!trimmed) return true;
      return (
        item.title.toLowerCase().includes(trimmed) ||
        item.folderPath.toLowerCase().includes(trimmed)
      );
    });
  }, [items, keyword, hideNsfw]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleAssign() {
    if (!target || selected.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      await assignItemsToCategory(target, [...selected]);
      onAssigned();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <TechModal
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title="未分类条目"
      subtitle={`共 ${items.length} 个未归类${selected.size > 0 ? ` · 已选 ${selected.size}` : ''}`}
      tag="CATEGORY // 04"
      tone="primary"
      disableClose={busy}
      wide
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <div className="clip-chamfer-sm flex flex-1 items-center gap-2 border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-2.5 py-1.5">
            <Search className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
              placeholder="按标题或路径筛选"
              className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() =>
              setSelected((prev) => {
                const next = new Set(prev);
                const allSelected = visible.every((item) => next.has(item.id));
                for (const item of visible) {
                  if (allSelected) next.delete(item.id);
                  else next.add(item.id);
                }
                return next;
              })
            }
            className="clip-chamfer-sm border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            全选 / 反选
          </button>
        </div>

        <div className="clip-chamfer-sm max-h-[40vh] overflow-y-auto border border-[var(--border-subtle)] bg-[var(--bg-deep)]">
          {visible.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-3 py-10 text-center text-xs text-[var(--text-muted)]">
              <Inbox className="h-6 w-6" />
              {items.length === 0 ? '所有条目都已归类。' : '没有匹配的未分类条目。'}
            </div>
          ) : (
            visible.map((item) => {
              const checked = selected.has(item.id);
              return (
                <label
                  key={item.id}
                  className={`flex cursor-pointer items-center gap-2.5 border-b border-[var(--border-subtle)] px-3 py-2 text-xs last:border-b-0 hover:bg-[var(--bg-hover)] ${
                    checked ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggle(item.id)}
                    className="h-3.5 w-3.5 accent-[var(--accent-primary)]"
                  />
                  <span
                    className={`clip-skew-badge shrink-0 px-1.5 py-0.5 text-[10px] font-extrabold ${
                      item.kind === 'anime'
                        ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                        : item.kind === 'video'
                          ? 'bg-[var(--ok)] text-[var(--text-on-primary)]'
                          : 'bg-[var(--accent-secondary)] text-[var(--text-on-secondary)]'
                    }`}
                  >
                    {item.kind === 'anime' ? '动画' : item.kind === 'video' ? '本地视频' : '游戏'}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-bold">{item.title}</span>
                    <span className="font-mono-tech block truncate text-[10px] opacity-70">
                      {item.folderPath}
                    </span>
                  </span>
                </label>
              );
            })
          )}
        </div>

        {error && (
          <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-[12px]">
            归类失败：{error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          {options.length === 0 ? (
            <span className="text-[11px] text-[var(--text-muted)]">
              还没有分类，先新建一个分类再归类。
            </span>
          ) : (
            <>
              <span className="text-[11px] font-bold text-[var(--text-muted)]">归入</span>
              <select
                value={target}
                onChange={(event) => setTarget(event.target.value)}
                disabled={busy}
                className="clip-chamfer-sm max-w-64 border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-2 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
              >
                {options.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </>
          )}
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="clip-chamfer-sm border border-[var(--border-subtle)] px-3 py-1.5 text-[12px] font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            关闭
          </button>
          <button
            type="button"
            onClick={() => void handleAssign()}
            disabled={busy || selected.size === 0 || !target}
            className="clip-chamfer-sm bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-60"
          >
            {busy ? '正在归类…' : `归入分类（${selected.size}）`}
          </button>
        </div>
      </div>
    </TechModal>
  );
}
