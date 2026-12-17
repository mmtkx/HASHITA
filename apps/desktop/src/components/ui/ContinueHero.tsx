import { ChevronLeft, ChevronRight, Film, Gamepad2, Play, Sparkles, Terminal } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import {
  formatDuration,
  itemCover,
  listProgress,
  type ActiveSession,
  type ItemSummary,
  type ProgressRow,
} from '../../api';
import ChamferBox from './ChamferBox';
import StatusBadge from './StatusBadge';

interface ContinueHeroProps {
  items: ItemSummary[];
  covers: Record<string, string>;
  runningIds: string[];
  activeSessions: ActiveSession[];
  onOpen: (id: string) => void;
  onQuickPlay: (item: ItemSummary) => void;
}

/**
 * 分镜式置顶看板（ContinueHero）：
 * 不规则斜切横幅展示当前播放中 / 运行中 / 最近活跃的作品，
 * 按需只为当前焦点条目拉取单条封面与进度（严守调用纪律，不循环拉取全库进度）。
 */
export default function ContinueHero({
  items,
  covers,
  runningIds,
  activeSessions,
  onOpen,
  onQuickPlay,
}: ContinueHeroProps) {
  const spotlightCandidates = useMemo(() => {
    if (items.length === 0) return [];
    const byId = new Map(items.map((item) => [item.id, item]));
    const picked: ItemSummary[] = [];
    const seen = new Set<string>();

    const pushUnique = (item: ItemSummary | undefined) => {
      if (!item || seen.has(item.id)) return;
      seen.add(item.id);
      picked.push(item);
    };

    for (const s of activeSessions) pushUnique(byId.get(s.itemId));
    for (const id of runningIds) pushUnique(byId.get(id));

    const watchingOrPlaying = items
      .filter((item) => item.collectionStatus === 3)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const item of watchingOrPlaying) {
      if (picked.length >= 4) break;
      pushUnique(item);
    }

    if (picked.length === 0) {
      const recent = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      for (const item of recent.slice(0, 3)) pushUnique(item);
    }

    return picked.slice(0, 4);
  }, [items, activeSessions, runningIds]);

  const [cursor, setCursor] = useState(0);
  const safeIndex = spotlightCandidates.length > 0 ? cursor % spotlightCandidates.length : 0;
  const featured = spotlightCandidates[safeIndex] ?? null;

  const [heroCover, setHeroCover] = useState<string | null>(null);
  const [progressRows, setProgressRows] = useState<ProgressRow[]>([]);

  useEffect(() => {
    if (!featured) return;
    let cancelled = false;
    const cached = covers[featured.id];
    if (cached) {
      setHeroCover(cached);
    } else {
      itemCover(featured.id)
        .then((url) => {
          if (!cancelled) setHeroCover(url);
        })
        .catch(() => {
          if (!cancelled) setHeroCover(null);
        });
    }

    if (featured.kind !== 'game') {
      listProgress(featured.id)
        .then((rows) => {
          if (!cancelled) setProgressRows(rows);
        })
        .catch(() => {
          if (!cancelled) setProgressRows([]);
        });
    } else {
      setProgressRows([]);
    }

    return () => {
      cancelled = true;
    };
  }, [featured, covers]);

  if (!featured) return null;

  const isRunning = runningIds.includes(featured.id);
  const activeSession = activeSessions.find((s) => s.itemId === featured.id);
  const watchedCount = progressRows.filter((row) => row.watchedSeconds > 0).length;
  const latestProgress =
    progressRows.length > 0
      ? [...progressRows].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
      : null;

  return (
    <ChamferBox
      cut="hero"
      tone="clash"
      cornerTicks
      className="shadow-lg"
      innerClassName="relative overflow-hidden p-4 md:p-5"
    >
      {/* 右侧和风机能斜纹装饰 */}
      <div className="hashita-stripes-clash pointer-events-none absolute inset-y-0 right-0 w-1/3 opacity-35" />

      <div className="relative z-10 flex flex-col gap-4 lg:flex-row lg:items-center">
        {/* 分镜斜切封面框 */}
        <div
          onClick={() => onOpen(featured.id)}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onOpen(featured.id);
            }
          }}
          className="clip-chamfer-md group relative h-36 w-full shrink-0 cursor-pointer overflow-hidden border border-[var(--border-clash)] bg-[var(--bg-void)] sm:w-56"
        >
          {heroCover ? (
            <img
              src={heroCover}
              alt={featured.title}
              className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
            />
          ) : (
            <div className="hashita-stripes flex h-full w-full items-center justify-center text-[var(--accent-primary)]">
              {featured.kind === 'game' ? (
                <Gamepad2 className="h-10 w-10" />
              ) : (
                <Film className="h-10 w-10" />
              )}
            </div>
          )}
          <div className="absolute inset-0 bg-gradient-to-tr from-[color-mix(in_oklch,var(--bg-void)_78%,transparent)] via-transparent to-transparent" />
          <div className="font-mono-tech absolute bottom-2 left-2.5 text-[10px] font-bold tracking-[0.18em] text-[var(--text-primary)] uppercase">
            SCENE // 0{safeIndex + 1}
          </div>
        </div>

        {/* 中央信息与进度矩阵 */}
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              tone={
                featured.kind === 'game' ? 'clash' : featured.kind === 'video' ? 'ok' : 'primary'
              }
            >
              {featured.kind === 'game'
                ? '在玩看板 // GAME'
                : featured.kind === 'video'
                  ? '在看看板 // VIDEO'
                  : '在看看板 // ANIME'}
            </StatusBadge>
            {activeSession && (
              <StatusBadge tone="ok" icon={<Sparkles className="h-3 w-3" />}>
                正在播放 · 第 {activeSession.episode} 集 (
                {formatDuration(activeSession.positionSeconds)})
              </StatusBadge>
            )}
            {isRunning && !activeSession && (
              <StatusBadge tone="ok" icon={<Terminal className="h-3 w-3" />}>
                游戏运行中
              </StatusBadge>
            )}
            {featured.bangumiSubjectId && (
              <span className="font-mono-tech text-[11px] text-[var(--text-muted)]">
                BGM #{featured.bangumiSubjectId}
              </span>
            )}
          </div>

          <h2
            onClick={() => onOpen(featured.id)}
            className="font-display cursor-pointer truncate text-xl font-extrabold tracking-wide text-[var(--text-primary)] transition hover:text-[var(--accent-primary)] md:text-2xl"
            title={featured.title}
          >
            {featured.title}
          </h2>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-[var(--text-muted)]">
            <span className="font-mono-tech">
              本地文件：{featured.media.fileCount}{' '}
              {featured.kind === 'game' ? '个可执行' : '集/文件'}
              {featured.media.episodeHint ? ` · ${featured.media.episodeHint}` : ''}
            </span>
            {featured.kind !== 'game' && latestProgress && (
              <span className="font-mono-tech text-[var(--accent-secondary)]">
                最近记录：第 {latestProgress.episode} 集 ·{' '}
                {formatDuration(latestProgress.watchedSeconds)}（累计已看 {watchedCount} 集）
              </span>
            )}
          </div>
        </div>

        {/* 右侧操作与分镜切换 */}
        <div className="flex shrink-0 flex-wrap items-center gap-2.5 lg:flex-col lg:items-end">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => onQuickPlay(featured)}
              disabled={featured.kind !== 'game' && featured.media.fileCount === 0}
              className="clip-chamfer-sm inline-flex items-center gap-2 bg-[var(--accent-primary)] px-4 py-2 text-xs font-extrabold tracking-wider text-[var(--text-on-primary)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {featured.kind !== 'game' ? '继续 / 选集' : isRunning ? '已运行' : '启动游戏'}
            </button>
            <button
              type="button"
              onClick={() => onOpen(featured.id)}
              className="clip-chamfer-sm border border-[var(--border-clash)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-secondary)] hover:text-[var(--accent-secondary)]"
            >
              详情面板
            </button>
          </div>

          {spotlightCandidates.length > 1 && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                aria-label="上一条置顶分镜"
                onClick={() =>
                  setCursor(
                    (idx) => (idx - 1 + spotlightCandidates.length) % spotlightCandidates.length,
                  )
                }
                className="clip-chamfer-sm flex h-7 w-7 items-center justify-center border border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="font-mono-tech px-1 text-[11px] font-bold text-[var(--text-muted)]">
                0{safeIndex + 1} / 0{spotlightCandidates.length}
              </span>
              <button
                type="button"
                aria-label="下一条置顶分镜"
                onClick={() => setCursor((idx) => (idx + 1) % spotlightCandidates.length)}
                className="clip-chamfer-sm flex h-7 w-7 items-center justify-center border border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </div>
    </ChamferBox>
  );
}
