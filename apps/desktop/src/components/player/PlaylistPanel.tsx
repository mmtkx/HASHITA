import { Check, ListVideo, Play, X } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { formatDuration } from '../../api';
import { PlayerGlassPanel } from './PlayerPrimitives';
import { fileNameFromPath, type PlaylistEntry } from './labels';

interface Props {
  title: string;
  entries: PlaylistEntry[];
  currentFileName: string | null;
  currentEpisode: number | null;
  watchedByEpisode: Map<number, number>;
  loading: boolean;
  autoNext: boolean;
  onSelect: (entry: PlaylistEntry) => void;
  onClose: () => void;
  className?: string;
}

export default function PlaylistPanel({
  title,
  entries,
  currentFileName,
  currentEpisode,
  watchedByEpisode,
  loading,
  autoNext,
  onSelect,
  onClose,
  className = '',
}: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const current = listRef.current?.querySelector<HTMLElement>('[data-current="true"]');
    current?.scrollIntoView({ block: 'nearest' });
  }, [currentFileName, currentEpisode, entries.length]);

  return (
    <PlayerGlassPanel className={className} role="complementary" aria-label="播放列表">
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-white/10 px-5 pt-5 pb-4">
        <div className="min-w-0">
          <div className="font-mono-tech flex items-center gap-2 text-[9px] font-bold tracking-[0.22em] text-[var(--accent-secondary)] uppercase">
            <ListVideo className="h-3 w-3" />
            PLAYLIST // 播放列表
          </div>
          <div
            className="font-display mt-1 truncate text-base font-extrabold tracking-wide text-white"
            title={title}
          >
            {title || '播放列表'}
          </div>
          <div className="mt-1 text-[11px] text-white/45">
            共 {entries.length} 集{autoNext ? ' · 播完自动连播下一集' : ' · 自动连播已关闭'}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="收起播放列表"
          title="收起播放列表"
          className="-mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-white/60 transition hover:bg-white/10 hover:text-white"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center py-12 text-xs text-white/45">
          正在读取剧集列表…
        </div>
      ) : entries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 py-12 text-center text-xs leading-relaxed text-white/45">
          这个条目下没有找到可播放的视频文件。
        </div>
      ) : (
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto py-2">
          {entries.map((entry) => {
            const isCurrent =
              currentFileName !== null
                ? entry.file.name === currentFileName
                : currentEpisode !== null && entry.episode === currentEpisode;
            const watched = watchedByEpisode.get(entry.episode);
            const displayNo = entry.file.special
              ? (entry.file.specialIndex ?? entry.episode)
              : entry.episode;
            return (
              <button
                key={entry.file.name}
                type="button"
                data-current={isCurrent ? 'true' : undefined}
                aria-current={isCurrent ? 'true' : undefined}
                title={entry.file.name}
                onClick={() => onSelect(entry)}
                className={`group relative flex w-full items-center gap-3 px-4 py-2.5 text-left transition ${
                  isCurrent
                    ? 'bg-[linear-gradient(90deg,var(--accent-primary-soft),transparent_78%)]'
                    : 'hover:bg-white/[0.05]'
                }`}
              >
                {isCurrent && (
                  <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-[var(--accent-primary)]" />
                )}
                <span
                  className={`font-mono-tech flex h-8 w-9 shrink-0 items-center justify-center rounded-lg text-[11px] font-bold ${
                    isCurrent
                      ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                      : 'bg-white/[0.06] text-white/55 group-hover:bg-white/10 group-hover:text-white/85'
                  }`}
                >
                  {isCurrent ? (
                    <Play className="h-3 w-3 fill-current" />
                  ) : (
                    String(displayNo).padStart(2, '0')
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span
                      className={`truncate text-xs font-bold ${
                        isCurrent ? 'text-white' : 'text-white/85'
                      }`}
                    >
                      {entry.label}
                    </span>
                    {isCurrent && (
                      <span className="font-mono-tech shrink-0 text-[9px] font-bold tracking-[0.16em] text-[var(--accent-primary)] uppercase">
                        PLAYING
                      </span>
                    )}
                  </span>
                  <span
                    className={`mt-0.5 block truncate text-[11px] ${
                      isCurrent ? 'text-white/65' : 'text-white/40'
                    }`}
                  >
                    {fileNameFromPath(entry.file.name)}
                  </span>
                </span>
                {watched !== undefined && watched > 0 && !isCurrent && (
                  <span className="font-mono-tech flex shrink-0 items-center gap-1 text-[10px] text-white/40">
                    <Check className="h-3 w-3" />
                    {formatDuration(watched)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </PlayerGlassPanel>
  );
}
