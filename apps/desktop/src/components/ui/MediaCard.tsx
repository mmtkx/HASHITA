import { Check, Film, Gamepad2, Link2, Link2Off, Play, ShieldAlert } from 'lucide-react';

import type { ItemSummary } from '../../api';
import StatusBadge from './StatusBadge';

interface MediaCardProps {
  item: ItemSummary;
  cover?: string;
  selected: boolean;
  running: boolean;
  playing?: boolean;
  statusText: string | null;
  onToggleSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onQuickAction: (item: ItemSummary) => void;
}

/**
 * 斜切角媒体卡片（MediaCard）：
 * 45° 切角外框、封面微缩放、底部倾斜信息遮罩、同步/运行标识与悬浮撞色高光。
 */
export default function MediaCard({
  item,
  cover,
  selected,
  running,
  playing = false,
  statusText,
  onToggleSelect,
  onOpen,
  onQuickAction,
}: MediaCardProps) {
  const isGame = item.kind === 'game';
  const isVideo = item.kind === 'video';
  const kindLabel = isGame ? '游戏' : isVideo ? '本地视频' : '动画';
  const isBound = item.bangumiSubjectId !== null;
  const hasFiles = item.media.fileCount > 0;

  const borderTone = selected
    ? 'bg-[var(--accent-primary)]'
    : running || playing
      ? 'bg-[var(--ok)]'
      : 'bg-[var(--border-subtle)] group-hover:bg-[var(--accent-secondary)]';

  return (
    <article
      className={`group clip-chamfer-card relative p-[1.5px] transition-all duration-200 hover:-translate-y-1 ${borderTone}`}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => onOpen(item.id)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onOpen(item.id);
          }
        }}
        className="clip-chamfer-card relative flex h-full cursor-pointer flex-col overflow-hidden bg-[var(--bg-surface)] text-left focus-visible:outline-2 focus-visible:outline-[var(--accent-secondary)]"
      >
        {/* 封面主视觉区 */}
        <div className="relative aspect-[3/4] w-full overflow-hidden bg-[var(--bg-deep)]">
          {cover ? (
            <img
              src={cover}
              alt={item.title}
              loading="lazy"
              className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-105"
            />
          ) : (
            <div className="hashita-stripes flex h-full w-full flex-col items-center justify-center gap-2 p-4 text-center">
              <div className="clip-chamfer-sm flex h-12 w-12 items-center justify-center border border-[var(--border-clash)] bg-[var(--bg-surface)] text-[var(--accent-secondary)]">
                {isGame ? <Gamepad2 className="h-6 w-6" /> : <Film className="h-6 w-6" />}
              </div>
              <span className="font-mono-tech text-[10px] tracking-[0.2em] text-[var(--text-muted)] uppercase">
                NO COVER // {item.kind}
              </span>
            </div>
          )}

          {/* 左上角多选框 */}
          <button
            type="button"
            aria-label={`选择 ${item.title}`}
            aria-pressed={selected}
            onClick={(event) => {
              event.stopPropagation();
              onToggleSelect(item.id);
            }}
            className={`clip-chamfer-sm absolute top-2.5 left-2.5 z-20 flex h-7 w-7 items-center justify-center border transition ${
              selected
                ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                : 'border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-void)_78%,transparent)] text-transparent opacity-0 group-hover:opacity-100 hover:border-[var(--accent-secondary)]'
            }`}
          >
            <Check className="h-4 w-4 stroke-[3]" />
          </button>

          {/* 右上角类型与运行标识 */}
          <div className="absolute top-2.5 right-3 z-20 flex flex-col items-end gap-1.5">
            <StatusBadge tone={isGame ? 'clash' : isVideo ? 'ok' : 'primary'}>
              {kindLabel}
            </StatusBadge>
            {(running || playing) && (
              <StatusBadge tone="ok">{playing ? '播放中' : '运行中'}</StatusBadge>
            )}
            {item.nsfw === 'adult' && (
              <StatusBadge tone="danger" icon={<ShieldAlert className="h-3 w-3" />}>
                R18
              </StatusBadge>
            )}
          </div>

          {/* 底部斜切信息遮罩 */}
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 h-28 bg-gradient-to-t from-[var(--bg-void)] via-[color-mix(in_oklch,var(--bg-void)_82%,transparent)] to-transparent"
            aria-hidden="true"
          />

          {/* 悬浮快捷操作条 */}
          <div className="absolute right-2.5 bottom-3 left-2.5 z-20 flex items-center justify-between gap-2">
            <div className="font-mono-tech flex items-center gap-1.5 text-[11px] font-bold text-[var(--text-primary)] drop-shadow">
              {isVideo ? null : isBound ? (
                <span className="inline-flex items-center gap-1 text-[var(--accent-secondary)]">
                  <Link2 className="h-3 w-3" />#{item.bangumiSubjectId}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-[var(--text-muted)]">
                  <Link2Off className="h-3 w-3" />
                  未绑定
                </span>
              )}
            </div>
            {(hasFiles || isGame) && (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onQuickAction(item);
                }}
                title={isGame ? '启动游戏' : '选集播放'}
                className="clip-skew-badge flex items-center gap-1 bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-extrabold text-[var(--text-on-primary)] opacity-0 shadow-lg transition duration-150 group-hover:opacity-100 hover:brightness-110"
              >
                <Play className="h-3 w-3 fill-current" />
                {isGame ? (running ? '运行中' : '启动') : '播放'}
              </button>
            )}
          </div>
        </div>

        {/* 底部信息面板 */}
        <div className="flex flex-1 flex-col justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3">
          <div>
            <h3
              className="line-clamp-2 text-sm leading-snug font-bold text-[var(--text-primary)] group-hover:text-[var(--accent-secondary)]"
              title={item.title}
            >
              {item.title}
            </h3>
          </div>

          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
            <span className="font-mono-tech truncate">
              {item.media.fileCount === 0
                ? '未发现文件'
                : item.media.episodeHint
                  ? `${item.media.fileCount} 文件 · ${item.media.episodeHint}`
                  : `${item.media.fileCount} ${isGame ? '个可执行' : '集视频'}`}
            </span>
            {statusText && (
              <span className="shrink-0 font-bold text-[var(--accent-tertiary)]">{statusText}</span>
            )}
          </div>

          {/* 机能装饰刻度条：以集数 / 评分 / 绑定状态作视觉锚点 */}
          <div className="flex items-center gap-1.5 pt-0.5">
            <div className="h-1 flex-1 overflow-hidden bg-[var(--bg-deep)]">
              <div
                className={`h-full transition-all ${
                  running || playing
                    ? 'w-full bg-[var(--ok)]'
                    : isVideo
                      ? 'w-1/2 bg-[var(--accent-primary)] opacity-70'
                      : isBound
                        ? 'w-3/4 bg-[var(--accent-secondary)]'
                        : 'w-1/4 bg-[var(--accent-primary)] opacity-60'
                }`}
              />
            </div>
            {item.rating !== null && (
              <span className="font-mono-tech text-[10px] font-bold text-[var(--accent-tertiary)]">
                ★ {item.rating}
              </span>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}
