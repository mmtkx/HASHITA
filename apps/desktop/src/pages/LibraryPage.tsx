import {
  FolderCog,
  LayoutGrid,
  List,
  Play,
  RefreshCw,
  ScanSearch,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  ApiError,
  activeSessions as fetchActiveSessions,
  autoMatch,
  formatDuration,
  getItem,
  getSettings,
  itemCover,
  detectCategoryDirs,
  itemCovers,
  listCategories,
  listItems,
  listPlayHistory,
  listProgress,
  playEpisode,
  refreshMetadataBatch,
  runningGames,
  scanLibrary,
  startGame,
  subscribeAppEvents,
  trashItems,
  type ActiveSession,
  type CategoryDirRoot,
  type ItemKind,
  type ItemSummary,
  type PlayHistoryRow,
  type ProgressRow,
} from '../api';
import ClearItemsDialog from '../components/ClearItemsDialog';
import CategoryImportDialog from '../components/CategoryImportDialog';
import EpisodePicker from '../components/EpisodePicker';
import IssueBanner from '../components/IssueBanner';
import MessageBar from '../components/MessageBar';
import type { MessageContent } from '../components/MessageBar';
import NsfwToggle from '../components/NsfwToggle';
import type { LibraryPresetShortcut } from '../components/ui/AppNav';
import ChibiMascot from '../components/ui/ChibiMascot';
import ContinueHero from '../components/ui/ContinueHero';
import MediaCard from '../components/ui/MediaCard';
import StatusBadge from '../components/ui/StatusBadge';

interface Props {
  version: number;
  presetShortcut?: (LibraryPresetShortcut & { nonce: number }) | null;
  onOpen: (id: string) => void;
  onConfigure: () => void;
  /** 内嵌 libmpv 播放时打开全窗口播放器浮层。 */
  onOpenPlayer: (itemId: string) => void;
}

const KIND_LABEL: Record<ItemKind, string> = { anime: '动画', game: '游戏', video: '本地视频' };
const UNCLASSIFIED = 0;

const STATUS_ANIME: [number, string][] = [
  [1, '想看'],
  [2, '看过'],
  [3, '在看'],
  [4, '搁置'],
  [5, '抛弃'],
];
const STATUS_GAME: [number, string][] = [
  [1, '想玩'],
  [2, '玩过'],
  [3, '在玩'],
  [4, '搁置'],
  [5, '抛弃'],
];
const STATUS_MIXED: [number, string][] = [
  [1, '想看/想玩'],
  [2, '看过/玩过'],
  [3, '在看/在玩'],
  [4, '搁置'],
  [5, '抛弃'],
];

function statusOptions(kind: ItemKind | null): [number, string][] {
  if (kind === 'game') return STATUS_GAME;
  if (kind === 'anime') return STATUS_ANIME;
  if (kind === 'video') return [];
  return STATUS_MIXED;
}

function statusLabel(kind: ItemKind, code: number | null): string | null {
  if (code === null || kind === 'video') return null;
  const table = kind === 'game' ? STATUS_GAME : STATUS_ANIME;
  return table.find(([value]) => value === code)?.[1] ?? null;
}

type SortKey = 'title' | 'updated' | 'files';
type BoundFilter = 'all' | 'bound' | 'unbound';

function describeMedia(item: ItemSummary): string {
  const { fileCount, episodeHint } = item.media;
  if (fileCount === 0) return '未发现文件';
  const unit = item.kind === 'game' ? '个可执行' : '个视频';
  return episodeHint ? `${fileCount} ${unit} · ${episodeHint}` : `${fileCount} ${unit}`;
}

export default function LibraryPage({
  version,
  presetShortcut,
  onOpen,
  onConfigure,
  onOpenPlayer,
}: Props) {
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [kind, setKind] = useState<ItemKind | null>(presetShortcut?.kind ?? null);
  const [keyword, setKeyword] = useState('');
  const [hideNsfw, setHideNsfw] = useState(true);
  const [sort, setSort] = useState<SortKey>('updated');
  const [bound, setBound] = useState<BoundFilter>('all');
  const [status, setStatus] = useState<number | null>(presetShortcut?.status ?? null);
  const [selected, setSelected] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState<'refresh' | 'trash' | null>(null);
  const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
  const [viewMode, setViewMode] = useState<'table' | 'grid'>(() =>
    localStorage.getItem('hashita.viewMode') === 'table' ? 'table' : 'grid',
  );
  const [covers, setCovers] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [matching, setMatching] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [picking, setPicking] = useState<{ id: string; title: string } | null>(null);
  const [runningIds, setRunningIds] = useState<string[]>([]);
  const [sessions, setSessions] = useState<ActiveSession[]>([]);
  const [history, setHistory] = useState<PlayHistoryRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<string[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  /** 扫描后发现目录里已有分类结构，弹窗询问是否导入。 */
  const [categoryPrompt, setCategoryPrompt] = useState<CategoryDirRoot[] | null>(null);

  useEffect(() => {
    if (!presetShortcut) return;
    setKind(presetShortcut.kind);
    setStatus(presetShortcut.status);
  }, [presetShortcut]);

  const message: MessageContent | null = error
    ? { kind: 'error', text: error }
    : notice
      ? { kind: 'info', text: notice }
      : null;
  const dismissMessage = useCallback(() => {
    setError(null);
    setNotice(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    getSettings()
      .then((data) => {
        if (!cancelled) setHideNsfw(data.hideNsfw);
      })
      .catch((err: unknown) => console.warn('读取隐藏设置失败', err));
    return () => {
      cancelled = true;
    };
  }, [version]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([runningGames(), fetchActiveSessions()])
      .then(([games, active]) => {
        if (!cancelled) {
          setRunningIds(games.map((game) => game.itemId));
          setSessions(active);
        }
      })
      .catch((err: unknown) => console.warn('读取运行状态失败', err));
    return () => {
      cancelled = true;
    };
  }, [version]);

  useEffect(() => {
    let cancelled = false;
    listPlayHistory(8)
      .then((rows) => {
        if (!cancelled) setHistory(rows);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [version]);

  useEffect(() => {
    localStorage.setItem('hashita.viewMode', viewMode);
  }, [viewMode]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    subscribeAppEvents((envelope) => {
      if (envelope.topic === 'metadata:cover:ready') {
        const itemId = String(envelope.payload['itemId'] ?? '');
        if (itemId !== '') {
          itemCover(itemId)
            .then((url) => {
              if (url && !disposed) setCovers((prev) => ({ ...prev, [itemId]: url }));
            })
            .catch(() => undefined);
        }
        return;
      }
      if (envelope.topic === 'metadata:batch:progress') {
        const done = Number(envelope.payload['done']);
        const total = Number(envelope.payload['total']);
        if (Number.isFinite(done) && Number.isFinite(total)) setBatchProgress({ done, total });
        return;
      }
      if (envelope.topic.startsWith('launcher:game:')) {
        runningGames()
          .then((games) => {
            if (!disposed) setRunningIds(games.map((game) => game.itemId));
          })
          .catch((err: unknown) => console.warn('刷新运行状态失败', err));
        return;
      }
      if (envelope.topic.startsWith('player:session:')) {
        fetchActiveSessions()
          .then((active) => {
            if (!disposed) setSessions(active);
          })
          .catch(() => undefined);
      }
      if (
        envelope.topic === 'player:playback:finished' ||
        envelope.topic === 'player:session:finished'
      ) {
        listPlayHistory(8)
          .then((rows) => {
            if (!disposed) setHistory(rows);
          })
          .catch(() => undefined);
      }
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      })
      .catch((err: unknown) => console.warn('订阅运行状态失败', err));

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    listItems(kind)
      .then((data) => {
        if (cancelled) return;
        setItems(data);
        setSelected((current) => current.filter((id) => data.some((item) => item.id === id)));
        setError(null);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [kind, version]);

  const visible = useMemo(() => {
    const trimmed = keyword.trim().toLowerCase();
    const filtered = items.filter((item) => {
      if (hideNsfw && item.nsfw === 'adult') return false;
      if (trimmed) {
        const hit =
          item.title.toLowerCase().includes(trimmed) ||
          item.folderPath.toLowerCase().includes(trimmed);
        if (!hit) return false;
      }
      if (bound === 'bound' && item.bangumiSubjectId === null) return false;
      if (bound === 'unbound' && item.bangumiSubjectId !== null) return false;
      if (status === UNCLASSIFIED) {
        if (item.collectionStatus !== null) return false;
      } else if (status !== null && item.collectionStatus !== status) {
        return false;
      }
      return true;
    });
    const sorted = [...filtered];
    if (sort === 'title') {
      sorted.sort((left, right) => left.title.localeCompare(right.title, 'zh-Hans-CN'));
    } else if (sort === 'updated') {
      sorted.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    } else {
      sorted.sort((left, right) => right.media.fileCount - left.media.fileCount);
    }
    return sorted;
  }, [items, keyword, bound, sort, status, hideNsfw]);

  const statusCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const item of items) {
      if (item.collectionStatus === null) continue;
      counts.set(item.collectionStatus, (counts.get(item.collectionStatus) ?? 0) + 1);
    }
    return counts;
  }, [items]);

  const classifiedTotal = useMemo(
    () => [...statusCounts.values()].reduce((sum, value) => sum + value, 0),
    [statusCounts],
  );
  const unclassified = items.length - classifiedTotal;

  // 封面视图批量取已缓存封面（按可见列表分片控制，不盲目全量请求）。
  const idsKey = visible
    .slice(0, 120)
    .map((item) => item.id)
    .join(',');
  useEffect(() => {
    if (viewMode !== 'grid' || idsKey === '') return;
    let cancelled = false;
    itemCovers(idsKey.split(','))
      .then((map) => {
        if (!cancelled) setCovers((prev) => ({ ...prev, ...map }));
      })
      .catch((err: unknown) => console.warn('读取封面失败', err));
    return () => {
      cancelled = true;
    };
  }, [viewMode, idsKey]);

  const allVisibleSelected =
    visible.length > 0 && visible.every((item) => selected.includes(item.id));

  async function tryAutoMatch(): Promise<string | null> {
    try {
      const report = await autoMatch();
      if (report.unboundScanned === 0) return null;
      let text = `自动匹配：新绑定 ${report.bound} 个，缓存元数据 ${report.metadataCached} 个，拉取 ${report.pulled} 条`;
      if (report.conflicts > 0) text += `，冲突 ${report.conflicts} 条`;
      if (report.unmatched.length > 0) text += `，未绑定 ${report.unmatched.length} 个`;
      const problems: string[] = [];
      if (report.unmatched.length > 0) {
        problems.push(`未自动匹配：${report.unmatched.join('；')}`);
      }
      problems.push(...report.messages);
      setIssues(problems);
      return text;
    } catch (err) {
      if (err instanceof ApiError && err.code === 'sync_not_authorized') return null;
      console.warn('自动匹配失败', err);
      return null;
    }
  }

  async function handleScan() {
    setScanning(true);
    setError(null);
    setIssues([]);
    setNotice(null);
    try {
      const summary = await scanLibrary();
      let msg = `扫描完成：新增 ${summary.totalCreated} · 更新 ${summary.totalUpdated} · 未变 ${summary.totalUnchanged}`;
      setIssues(summary.messages);
      setItems(await listItems(kind));
      const matched = await tryAutoMatch();
      if (matched) {
        msg += `；${matched}`;
        setItems(await listItems(kind));
      }
      setNotice(msg);
      // 扫描后顺手看看目录里有没有现成的分类结构；只在还没有任何分类时提示一次。
      const categories = await listCategories().catch(() => []);
      if (categories.length === 0) {
        const roots = await detectCategoryDirs().catch(() => []);
        if (roots.length > 0) setCategoryPrompt(roots);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  }

  async function handleAutoMatch() {
    setMatching(true);
    setError(null);
    setIssues([]);
    setNotice(null);
    try {
      const report = await autoMatch();
      setNotice(
        `自动匹配：检查 ${report.unboundScanned} 个未绑定，新绑定 ${report.bound} 个，缓存元数据 ${report.metadataCached} 个，拉取 ${report.pulled} 条，冲突 ${report.conflicts} 条`,
      );
      const problems: string[] = [];
      if (report.unmatched.length > 0) {
        problems.push(`未自动匹配：${report.unmatched.join('；')}`);
      }
      problems.push(...report.messages);
      setIssues(problems);
      setItems(await listItems(kind));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'sync_not_authorized') {
        setError('尚未授权 Bangumi，请先到账号页或设置完成授权。');
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setMatching(false);
    }
  }

  function toggleOne(id: string) {
    setSelected((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }

  function toggleAllVisible() {
    if (allVisibleSelected) {
      setSelected((current) => current.filter((id) => !visible.some((item) => item.id === id)));
    } else {
      setSelected((current) => {
        const next = new Set(current);
        for (const item of visible) next.add(item.id);
        return Array.from(next);
      });
    }
  }

  async function handleBatchRefresh() {
    if (selected.length === 0) return;
    setBatchBusy('refresh');
    setBatchProgress({ done: 0, total: selected.length });
    setError(null);
    setIssues([]);
    setNotice(null);
    try {
      const report = await refreshMetadataBatch(selected);
      let msg = `刷新完成：成功 ${report.refreshed} 个`;
      if (report.skipped > 0) msg += `，跳过未绑定 ${report.skipped} 个`;
      if (report.failed > 0) msg += `，失败 ${report.failed} 个`;
      setNotice(msg);
      setIssues(report.messages);
      setItems(await listItems(kind));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'sync_not_authorized') {
        setError('尚未授权 Bangumi，请先到账号页完成授权。');
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBatchBusy(null);
      setBatchProgress(null);
    }
  }

  async function handleBatchTrash() {
    if (selected.length === 0) return;
    if (!window.confirm(`将把 ${selected.length} 个条目移入系统回收站（可还原），继续？`)) return;
    setBatchBusy('trash');
    setError(null);
    setIssues([]);
    setNotice(null);
    try {
      const report = await trashItems(selected);
      let msg = `已移入回收站 ${report.deleted} 个`;
      if (report.failed > 0) msg += `，失败 ${report.failed} 个`;
      setNotice(msg);
      setIssues(report.messages);
      setSelected([]);
      setItems(await listItems(kind));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(null);
    }
  }

  async function handleStartWatching(item: ItemSummary) {
    setError(null);
    setNotice(null);
    try {
      const [detail, rows] = await Promise.all([getItem(item.id), listProgress(item.id)]);
      const files = detail.files.map((file, index) => ({
        file,
        episode: file.episode ?? index + 1,
      }));
      // 主按钮只服务正片；只有特典时退回全部文件。特典从「选集」进入。
      const regular = files.filter((entry) => !entry.file.special);
      const pool = regular.length > 0 ? regular : files;
      if (pool.length === 0) {
        setNotice(`《${item.title}》没有可播放的视频文件`);
        return;
      }
      const byEpisode = new Map<number, ProgressRow>();
      for (const row of rows) {
        const existing = byEpisode.get(row.episode);
        if (!existing || row.source === 'local') byEpisode.set(row.episode, row);
      }
      // 1) 有本地未看完的进度：直接续播最近观看的那一集。
      const partial = pool
        .map((entry) => ({ entry, row: byEpisode.get(entry.episode) }))
        .filter(
          ({ row }) => row && row.source === 'local' && row.watchedSeconds > 0 && !row.completed,
        )
        .sort((left, right) =>
          (right.row?.updatedAt ?? '').localeCompare(left.row?.updatedAt ?? ''),
        )[0];
      let target = partial?.entry;
      if (!target) {
        // 2) 否则找已看过的最后一集，播它之后的下一集（不会把特典当成正片下一集）。
        const watched = pool.filter((entry) => {
          const row = byEpisode.get(entry.episode);
          return Boolean(row && (row.watchedSeconds > 0 || row.completed));
        });
        if (watched.length > 0) {
          const lastIndex = Math.max(
            ...watched.map((entry) =>
              pool.findIndex((candidate) => candidate.episode === entry.episode),
            ),
          );
          target = pool[lastIndex + 1];
          if (!target) {
            setNotice(`《${item.title}》已是最后一集`);
            return;
          }
        } else {
          // 3) 完全没看过：从第一集（正片）开始。
          target = pool[0];
        }
      }
      const session = await playEpisode(item.id, target.file.name);
      if (session.pid === 0) {
        setNotice(null);
        onOpenPlayer(item.id);
        return;
      }
      setNotice(`已开始播放《${item.title}》第 ${session.episode} 集`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleLaunchGame(item: ItemSummary) {
    setError(null);
    setNotice(null);
    try {
      const running = await startGame(item.id);
      setNotice(`已启动《${item.title}》（pid ${running.pid}）`);
      setRunningIds((ids) => (ids.includes(item.id) ? ids : [...ids, item.id]));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'binding_missing') {
        setNotice(`《${item.title}》尚未绑定可执行文件，请进入详情页选择。`);
        onOpen(item.id);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }

  function handleQuickAction(item: ItemSummary) {
    if (item.kind !== 'game') {
      setPicking({ id: item.id, title: item.title });
    } else {
      void handleLaunchGame(item);
    }
  }

  const filteredOut = items.length - visible.length;
  const activeSessionIds = useMemo(() => new Set(sessions.map((s) => s.itemId)), [sessions]);

  return (
    <div className="space-y-4 pb-8">
      {/* 顶部标题与全局动作栏 */}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="font-mono-tech flex items-center gap-2 text-[11px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
            <span className="h-2 w-2 bg-[var(--accent-primary)]" />
            ARCHIVE // MEDIA LIBRARY
          </div>
          <h1 className="font-display mt-0.5 text-2xl font-black tracking-wide text-[var(--text-primary)]">
            条目库
            <span className="font-mono-tech ml-3 text-xs font-bold text-[var(--text-muted)]">
              TOTAL {items.length}
              {filteredOut > 0 ? ` / VISIBLE ${visible.length}` : ''}
            </span>
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onConfigure}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-secondary)]"
          >
            <FolderCog className="h-3.5 w-3.5 text-[var(--accent-secondary)]" />
            根目录设置
          </button>
          <button
            type="button"
            onClick={() => setClearing(true)}
            title="只清除软件里的条目记录，不动磁盘文件"
            className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-bold text-[var(--text-muted)] transition hover:border-[var(--danger)] hover:text-[var(--danger)]"
          >
            <Trash2 className="h-3.5 w-3.5" />
            清空条目
          </button>
          {kind !== 'video' && (
            <button
              type="button"
              onClick={() => void handleAutoMatch()}
              disabled={matching}
              title="搜索 Bangumi 并自动绑定当前未绑定条目"
              className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] transition hover:bg-[var(--accent-secondary)] hover:text-[var(--text-on-secondary)] disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {matching ? '匹配中…' : '自动匹配'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleScan()}
            disabled={scanning}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-primary)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-primary)] transition hover:brightness-110 disabled:opacity-50"
          >
            <ScanSearch className="h-3.5 w-3.5" />
            {scanning ? '扫描中…' : '扫描目录'}
          </button>
          <NsfwToggle hidden={hideNsfw} onChange={setHideNsfw} />
        </div>
      </header>

      {/* 分镜式置顶看板：只在过滤后仍有可见条目时显示，避免隐藏 NSFW 时回退到未过滤列表 */}
      {!loading && visible.length > 0 && (
        <ContinueHero
          items={visible}
          covers={covers}
          runningIds={runningIds}
          activeSessions={sessions}
          onOpen={onOpen}
          onQuickPlay={handleQuickAction}
        />
      )}

      {/* 播放历史：按最近播放排序，点击回到条目详情 */}
      {history.length > 0 && (
        <div className="clip-chamfer-md flex flex-wrap items-center gap-2 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2">
          <span className="font-mono-tech text-[10px] font-bold tracking-[0.18em] text-[var(--accent-secondary)] uppercase">
            RECENT // 播放历史
          </span>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {history.map((entry) => (
              <button
                key={`${entry.itemId}-${entry.episode}`}
                type="button"
                onClick={() => onOpen(entry.itemId)}
                title={entry.fileName}
                className="clip-chamfer-sm inline-flex max-w-[280px] items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)]"
              >
                <span className="truncate">{entry.itemTitle}</span>
                <span className="font-mono-tech shrink-0 text-[var(--text-muted)]">
                  {entry.special
                    ? `特典 ${entry.specialIndex ?? entry.episode}`
                    : `第 ${entry.episode} 集`}
                </span>
                <span className="font-mono-tech shrink-0 text-[10px] text-[var(--accent-secondary)]">
                  {entry.completed
                    ? '已看完'
                    : entry.watchedSeconds > 0
                      ? `观看中 ${formatDuration(entry.watchedSeconds)}`
                      : '观看中'}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 主筛选与视图工具栏 */}
      <div className="clip-chamfer-md flex flex-wrap items-center justify-between gap-3 border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
        {/* 类型切分 */}
        <div className="flex items-center gap-1 bg-[var(--bg-deep)] p-1">
          {[
            { key: null, label: '全部' },
            { key: 'anime' as ItemKind, label: '动画' },
            { key: 'game' as ItemKind, label: '游戏' },
            { key: 'video' as ItemKind, label: '本地视频' },
          ].map((option) => {
            const active = kind === option.key;
            return (
              <button
                key={option.label}
                type="button"
                onClick={() => {
                  setKind(option.key);
                  if (option.key === 'video') {
                    // 本地视频不参与 Bangumi 绑定与收藏状态
                    setBound('all');
                    setStatus(null);
                  }
                }}
                className={`clip-skew-badge px-3.5 py-1 text-xs font-extrabold transition ${
                  active
                    ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                    : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        {/* 绑定、排序、搜索与视图切换 */}
        <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
          {kind !== 'video' && (
            <select
              value={bound}
              onChange={(event) => setBound(event.target.value as BoundFilter)}
              title="按 Bangumi 绑定状态筛选"
              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
            >
              <option value="all">全部绑定状态</option>
              <option value="bound">只看已绑定</option>
              <option value="unbound">只看未绑定</option>
            </select>
          )}

          <select
            value={sort}
            onChange={(event) => setSort(event.target.value as SortKey)}
            title="排序方式"
            className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-1.5 text-xs font-semibold text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
          >
            <option value="updated">按最近更新</option>
            <option value="title">按标题</option>
            <option value="files">按文件数</option>
          </select>

          <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              className="clip-chamfer-sm w-full border border-[var(--border-subtle)] bg-[var(--bg-deep)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-secondary)] focus:outline-none"
              placeholder="按标题或路径筛选…"
              value={keyword}
              onChange={(event) => setKeyword(event.target.value)}
            />
          </div>

          <div className="flex items-center gap-1 bg-[var(--bg-deep)] p-1" title="切换显示方式">
            <button
              type="button"
              onClick={() => setViewMode('grid')}
              className={`clip-chamfer-sm inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold transition ${
                viewMode === 'grid'
                  ? 'bg-[var(--accent-secondary)] text-[var(--text-on-secondary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" />
              封面
            </button>
            <button
              type="button"
              onClick={() => setViewMode('table')}
              className={`clip-chamfer-sm inline-flex items-center gap-1 px-2.5 py-1 text-xs font-bold transition ${
                viewMode === 'table'
                  ? 'bg-[var(--accent-secondary)] text-[var(--text-on-secondary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <List className="h-3.5 w-3.5" />
              列表
            </button>
          </div>
        </div>
      </div>

      {/* 收藏状态多边形筛选条 */}
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setStatus(null)}
          className={`clip-skew-badge inline-flex items-center gap-1.5 border px-3 py-1 text-xs font-bold transition ${
            status === null
              ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          <span>全部</span>
          <span className="font-mono-tech text-[10px] opacity-80">{items.length}</span>
        </button>

        {statusOptions(kind).map(([value, label]) => {
          const active = status === value;
          return (
            <button
              key={value}
              type="button"
              onClick={() => setStatus(active ? null : value)}
              className={`clip-skew-badge inline-flex items-center gap-1.5 border px-3 py-1 text-xs font-bold transition ${
                active
                  ? 'border-[var(--accent-secondary)] bg-[var(--accent-secondary)] text-[var(--text-on-secondary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span>{label}</span>
              <span className="font-mono-tech text-[10px] opacity-80">
                {statusCounts.get(value) ?? 0}
              </span>
            </button>
          );
        })}

        {kind !== 'video' && unclassified > 0 && (
          <button
            type="button"
            onClick={() => setStatus(status === UNCLASSIFIED ? null : UNCLASSIFIED)}
            title="未绑定 Bangumi，或云端没有收藏状态"
            className={`clip-skew-badge inline-flex items-center gap-1.5 border px-3 py-1 text-xs font-bold transition ${
              status === UNCLASSIFIED
                ? 'border-[var(--accent-tertiary)] bg-[var(--accent-tertiary)] text-[var(--text-on-tertiary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <span>未分类</span>
            <span className="font-mono-tech text-[10px] opacity-80">{unclassified}</span>
          </button>
        )}
      </div>

      {/* 批量操作条 */}
      {selected.length > 0 && (
        <div className="clip-chamfer-sm flex flex-wrap items-center justify-between gap-3 border border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] px-4 py-2.5 text-xs">
          <span className="font-bold text-[var(--text-primary)]">
            已选中{' '}
            <span className="font-mono-tech text-[var(--accent-primary)]">{selected.length}</span>{' '}
            个条目
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleBatchRefresh()}
              disabled={batchBusy !== null}
              className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-clash)] bg-[var(--bg-surface)] px-3 py-1.5 font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)] disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {batchBusy === 'refresh'
                ? batchProgress
                  ? `刷新中 ${batchProgress.done}/${batchProgress.total}`
                  : '刷新中…'
                : '刷新元数据'}
            </button>
            <button
              type="button"
              onClick={() => void handleBatchTrash()}
              disabled={batchBusy !== null}
              className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--danger)] px-3 py-1.5 font-bold text-[var(--text-on-danger)] hover:brightness-110 disabled:opacity-50"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {batchBusy === 'trash' ? '删除中…' : '移入回收站'}
            </button>
            <button
              type="button"
              onClick={() => setSelected([])}
              disabled={batchBusy !== null}
              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              清除选择
            </button>
          </div>
        </div>
      )}

      <MessageBar message={message} onDismiss={dismissMessage} />
      <IssueBanner title="自动匹配提示" items={issues} onDismiss={() => setIssues([])} />

      {categoryPrompt && (
        <CategoryImportDialog
          roots={categoryPrompt}
          onClose={() => setCategoryPrompt(null)}
          onImported={(categories, linked, messages) => {
            setCategoryPrompt(null);
            setNotice(`已导入 ${categories} 个分类，归类 ${linked} 个条目。`);
            if (messages.length > 0) setIssues(messages);
          }}
        />
      )}

      {/* 内容展示区 */}
      {loading ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {Array.from({ length: 12 }).map((_, i) => (
            <div
              key={i}
              className="clip-chamfer-card h-72 animate-pulse border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
            />
          ))}
        </div>
      ) : visible.length === 0 ? (
        items.length === 0 ? (
          <ChibiMascot
            mood="empty"
            codeTag="HASHITA // NO ARCHIVES"
            title="媒体库还没有收录任何作品"
            description="请先在系统设置中指定动画根目录与游戏根目录（二者不可互为父子目录），随后点击上方「扫描目录」或直接将文件夹拖入窗口。"
            action={
              <button
                type="button"
                onClick={onConfigure}
                className="clip-chamfer-sm inline-flex items-center gap-2 bg-[var(--accent-primary)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-primary)] hover:brightness-110"
              >
                <FolderCog className="h-4 w-4" />
                前往配置根目录
              </button>
            }
          />
        ) : (
          <ChibiMascot
            mood="search"
            codeTag="HASHITA // FILTER EMPTY"
            title="当前筛选条件下没有匹配条目"
            description="试试清空搜索词、切换「全部」类型或放开成人内容过滤开关。"
            action={
              <button
                type="button"
                onClick={() => {
                  setKind(null);
                  setStatus(null);
                  setBound('all');
                  setKeyword('');
                }}
                className="clip-chamfer-sm border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-4 py-2 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--accent-secondary)] hover:text-[var(--text-on-secondary)]"
              >
                重置全部筛选
              </button>
            }
          />
        )
      ) : viewMode === 'grid' ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {visible.map((item) => (
            <MediaCard
              key={item.id}
              item={item}
              cover={covers[item.id]}
              selected={selected.includes(item.id)}
              running={runningIds.includes(item.id)}
              playing={activeSessionIds.has(item.id)}
              statusText={statusLabel(item.kind, item.collectionStatus)}
              onToggleSelect={toggleOne}
              onOpen={onOpen}
              onQuickAction={handleQuickAction}
            />
          ))}
        </div>
      ) : (
        <div className="clip-chamfer-md overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[11px] font-extrabold tracking-wider text-[var(--text-muted)] uppercase">
                  <th className="w-10 px-3 py-3">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={toggleAllVisible}
                      aria-label="全选当前列表"
                      className="accent-[var(--accent-primary)]"
                    />
                  </th>
                  <th className="px-3 py-3">标题</th>
                  <th className="w-20 px-3 py-3">类型</th>
                  <th className="w-40 px-3 py-3">文件</th>
                  {kind !== 'video' && <th className="w-28 px-3 py-3">Bangumi</th>}
                  {kind !== 'video' && <th className="w-24 px-3 py-3">状态</th>}
                  <th className="px-3 py-3">文件夹</th>
                  <th className="w-36 px-3 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {visible.map((item) => (
                  <tr
                    key={item.id}
                    onClick={() => onOpen(item.id)}
                    className="cursor-pointer transition hover:bg-[var(--bg-hover)]"
                  >
                    <td className="px-3 py-2.5" onClick={(event) => event.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={selected.includes(item.id)}
                        onChange={() => toggleOne(item.id)}
                        aria-label={`选择 ${item.title}`}
                        className="accent-[var(--accent-primary)]"
                      />
                    </td>
                    <td className="px-3 py-2.5 font-bold text-[var(--text-primary)]">
                      <div className="flex items-center gap-2">
                        <span className="truncate">{item.title}</span>
                        {runningIds.includes(item.id) && (
                          <StatusBadge tone="ok">运行中</StatusBadge>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusBadge
                        tone={
                          item.kind === 'anime' ? 'primary' : item.kind === 'video' ? 'ok' : 'clash'
                        }
                      >
                        {KIND_LABEL[item.kind]}
                      </StatusBadge>
                    </td>
                    <td className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]">
                      {describeMedia(item)}
                    </td>
                    {item.kind !== 'video' && (
                      <>
                        <td className="font-mono-tech px-3 py-2.5">
                          {item.bangumiSubjectId === null ? (
                            <span className="text-[var(--text-muted)]">未绑定</span>
                          ) : (
                            <StatusBadge tone="clash">#{item.bangumiSubjectId}</StatusBadge>
                          )}
                        </td>
                        <td className="px-3 py-2.5">
                          {statusLabel(item.kind, item.collectionStatus) ? (
                            <StatusBadge tone="warn">
                              {statusLabel(item.kind, item.collectionStatus)}
                            </StatusBadge>
                          ) : (
                            <span className="text-[var(--text-muted)]">—</span>
                          )}
                        </td>
                      </>
                    )}
                    <td
                      className="font-mono-tech max-w-[220px] truncate px-3 py-2.5 text-[var(--text-muted)]"
                      title={item.folderPath}
                    >
                      {item.folderPath}
                    </td>
                    <td
                      className="px-3 py-2.5 text-right"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <div className="inline-flex items-center gap-1.5">
                        {item.kind !== 'game' ? (
                          <>
                            <button
                              type="button"
                              onClick={() => setPicking({ id: item.id, title: item.title })}
                              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 font-bold hover:border-[var(--accent-secondary)]"
                            >
                              选集
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleStartWatching(item)}
                              className="clip-chamfer-sm inline-flex items-center gap-1 bg-[var(--accent-primary)] px-2.5 py-1 font-bold text-[var(--text-on-primary)] hover:brightness-110"
                            >
                              <Play className="h-3 w-3 fill-current" />
                              观看
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleLaunchGame(item)}
                            className="clip-chamfer-sm inline-flex items-center gap-1 bg-[var(--accent-secondary)] px-2.5 py-1 font-bold text-[var(--text-on-secondary)] hover:brightness-110"
                          >
                            <Play className="h-3 w-3 fill-current" />
                            启动
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {picking && (
        <EpisodePicker
          itemId={picking.id}
          title={picking.title}
          onClose={() => setPicking(null)}
          onPlayed={() => setNotice(`已开始播放《${picking.title}》`)}
          onPlayEmbedded={(id) => onOpenPlayer(id)}
        />
      )}

      {clearing && (
        <ClearItemsDialog
          kind={kind}
          onClose={() => setClearing(false)}
          onCleared={(removed) => {
            setClearing(false);
            setSelected([]);
            setNotice(`已清空 ${removed} 个条目记录（磁盘文件已保留）。`);
            listItems(kind)
              .then(setItems)
              .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
          }}
        />
      )}
    </div>
  );
}
