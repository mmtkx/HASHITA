import { RefreshCw, Search } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { nsfwItems, setItemNsfw, type ItemCandidate, type ItemKind, type NsfwState } from '../api';
import ChamferBox from './ui/ChamferBox';
import StatusBadge, { type BadgeTone } from './ui/StatusBadge';

type Filter = 'all' | NsfwState;

const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'adult', label: '成人' },
  { key: 'safe', label: '正常' },
  { key: 'unknown', label: '未判定' },
];

const STATE_LABEL: Record<NsfwState, string> = {
  adult: '成人',
  safe: '正常',
  unknown: '未判定',
};

const STATE_TONE: Record<NsfwState, BadgeTone> = {
  adult: 'danger',
  safe: 'ok',
  unknown: 'neutral',
};

const KIND_LABEL: Record<ItemKind, string> = {
  anime: '动画',
  game: '游戏',
  video: '本地视频',
};

const KIND_TONE: Record<ItemKind, BadgeTone> = {
  anime: 'primary',
  game: 'clash',
  video: 'ok',
};

/** 一次最多渲染的行数：上百条挂 DOM 会拖慢设置页，靠搜索/筛选缩小范围。 */
const MAX_ROWS = 300;

/**
 * 成人内容 · 条目管理：
 * 列出库内全部条目（不受「隐藏成人内容」开关影响），可把任意条目设为
 * 成人 / 正常（固定标记，自动判定不再覆盖）或恢复自动判定（下次判定时按
 * Bangumi 元数据重新判定）。
 */
export default function NsfwItemManager() {
  const [items, setItems] = useState<ItemCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await nsfwItems());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(() => {
    let adult = 0;
    let safe = 0;
    let unknown = 0;
    for (const item of items) {
      if (item.nsfw === 'adult') adult += 1;
      else if (item.nsfw === 'safe') safe += 1;
      else unknown += 1;
    }
    return { adult, safe, unknown };
  }, [items]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter !== 'all' && item.nsfw !== filter) return false;
      if (!needle) return true;
      return (
        item.title.toLowerCase().includes(needle) || item.folderPath.toLowerCase().includes(needle)
      );
    });
  }, [items, filter, query]);

  const visible = filtered.slice(0, MAX_ROWS);

  function countFor(key: Filter): number {
    if (key === 'all') return items.length;
    return counts[key];
  }

  async function handleSet(item: ItemCandidate, state: NsfwState) {
    if (item.nsfw === state || busyId) return;
    setBusyId(item.id);
    setNotice(null);
    setError(null);
    try {
      await setItemNsfw(item.id, state);
      setItems((rows) => rows.map((row) => (row.id === item.id ? { ...row, nsfw: state } : row)));
      setNotice(
        state === 'adult'
          ? `已将「${item.title}」标记为成人内容。`
          : state === 'safe'
            ? `已将「${item.title}」标记为正常内容。`
            : `已把「${item.title}」恢复为自动判定，下次判定时按 Bangumi 元数据更新。`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
            成人内容 · 条目管理
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
            这里列出库内全部条目，不受「隐藏成人内容」开关影响。自动判定只会写入尚未判定的条目；
            在此把条目设为「成人」或「正常」会固定该标记，后续自动判定不会覆盖；设为「自动」则清除
            人工标记，下次判定时按 Bangumi 元数据重新判定。
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold disabled:opacity-45"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索标题或目录路径…"
            aria-label="搜索条目"
            className="clip-chamfer-sm w-full border border-[var(--border-subtle)] bg-[var(--bg-deep)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
          />
        </div>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="按成人内容标记筛选">
          {FILTERS.map((option) => {
            const active = filter === option.key;
            return (
              <button
                key={option.key}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(option.key)}
                className={`clip-chamfer-sm border px-3 py-1.5 text-xs font-bold transition ${
                  active
                    ? 'border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {option.label}
                <span className="font-mono-tech ml-1.5 text-[10px] opacity-75">
                  {countFor(option.key)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {error && (
        <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--text-primary)]">
          {error}
        </div>
      )}
      {notice && <p className="text-xs text-[var(--accent-secondary)]">{notice}</p>}

      {loading ? (
        <div className="py-8 text-center text-xs text-[var(--text-muted)]">正在读取条目…</div>
      ) : items.length === 0 ? (
        <div className="py-8 text-center text-xs text-[var(--text-muted)]">
          条目库还是空的，暂无可管理的条目。
        </div>
      ) : filtered.length === 0 ? (
        <div className="py-8 text-center text-xs text-[var(--text-muted)]">
          没有符合当前搜索或筛选条件的条目。
        </div>
      ) : (
        <>
          <ul className="max-h-[520px] space-y-2 overflow-y-auto pr-1">
            {visible.map((item) => {
              const busy = busyId === item.id;
              return (
                <li
                  key={item.id}
                  className="clip-chamfer-sm flex flex-wrap items-center gap-3 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2"
                >
                  <div className="min-w-0 flex-1 basis-56">
                    <div className="flex min-w-0 items-center gap-2">
                      <StatusBadge tone={KIND_TONE[item.kind]}>{KIND_LABEL[item.kind]}</StatusBadge>
                      <span
                        className="truncate text-xs font-bold text-[var(--text-primary)]"
                        title={item.title}
                      >
                        {item.title}
                      </span>
                    </div>
                    <div
                      className="font-mono-tech mt-0.5 truncate text-[10px] text-[var(--text-muted)]"
                      title={item.folderPath}
                    >
                      {item.folderPath}
                    </div>
                  </div>
                  <StatusBadge tone={STATE_TONE[item.nsfw]}>{STATE_LABEL[item.nsfw]}</StatusBadge>
                  <div
                    className="clip-chamfer-sm flex shrink-0 overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-deep)]"
                    role="group"
                    aria-label={`${item.title} 的成人内容标记`}
                  >
                    {(
                      [
                        ['safe', '正常', '标为正常内容'],
                        ['adult', '成人', '标为成人内容'],
                        ['unknown', '自动', '清除人工标记，下次判定时自动判定'],
                      ] as [NsfwState, string, string][]
                    ).map(([state, label, hint]) => {
                      const active = item.nsfw === state;
                      return (
                        <button
                          key={state}
                          type="button"
                          title={hint}
                          disabled={busy || active}
                          onClick={() => void handleSet(item, state)}
                          className={`px-2.5 py-1 text-[11px] font-bold transition disabled:cursor-default ${
                            active
                              ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                              : 'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </li>
              );
            })}
          </ul>
          {filtered.length > visible.length && (
            <p className="text-[11px] text-[var(--text-muted)]">
              当前筛选共 {filtered.length} 条，仅显示前 {MAX_ROWS} 条，请用搜索或筛选缩小范围。
            </p>
          )}
        </>
      )}
    </ChamferBox>
  );
}
