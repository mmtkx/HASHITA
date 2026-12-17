import { ListVideo, Play, X } from 'lucide-react';
import { useEffect, useRef } from 'react';

import { PlayerGlassPanel } from './PlayerPrimitives';
import type { PlaylistEntry } from './labels';

interface Props {
  title: string;
  entries: PlaylistEntry[];
  currentFileName: string | null;
  currentEpisode: number | null;
  loading: boolean;
  onSelect: (entry: PlaylistEntry) => void;
  onClose: () => void;
  className?: string;
}

interface PlaylistSection {
  key: 'normal' | 'special';
  label: string;
  entries: PlaylistEntry[];
}

/**
 * 播放列表：小格子网格，仅显示集数（当前集为播放图标）；
 * 正季与特典分组显示，多行多列排布。
 */
export default function PlaylistPanel({
  title,
  entries,
  currentFileName,
  currentEpisode,
  loading,
  onSelect,
  onClose,
  className = '',
}: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const current = listRef.current?.querySelector<HTMLElement>('[data-current="true"]');
    current?.scrollIntoView({ block: 'nearest' });
  }, [currentFileName, currentEpisode, entries.length]);

  const sections: PlaylistSection[] = [
    { key: 'normal', label: '正季', entries: entries.filter((entry) => !entry.file.special) },
    { key: 'special', label: '特典', entries: entries.filter((entry) => entry.file.special) },
  ].filter((section) => section.entries.length > 0) as PlaylistSection[];

  return (
    <PlayerGlassPanel className={className} role="complementary" aria-label="播放列表">
      <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5">
        <div className="min-w-0">
          <div className="font-mono-tech flex items-center gap-1.5 text-[9px] font-bold tracking-[0.22em] text-[var(--accent-secondary)] uppercase">
            <ListVideo className="h-3 w-3" />
            PLAYLIST // 播放列表
          </div>
          <div
            className="font-display mt-0.5 truncate text-base font-extrabold tracking-wide text-[var(--text-primary)]"
            title={title}
          >
            {title || '播放列表'}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="收起播放列表"
          title="收起播放列表"
          className="clip-chamfer-sm -mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center border border-transparent text-[var(--text-muted)] transition hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center py-12 text-xs text-[var(--text-muted)]">
          正在读取剧集列表…
        </div>
      ) : entries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 py-12 text-center text-xs leading-relaxed text-[var(--text-muted)]">
          这个条目下没有找到可播放的视频文件。
        </div>
      ) : (
        <div ref={listRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
          {sections.map((section) => (
            <section key={section.key} aria-label={section.label}>
              <div className="mb-2 flex items-center gap-2">
                <span className="font-mono-tech text-[10px] font-bold tracking-[0.18em] text-[var(--accent-secondary)] uppercase">
                  {section.label}
                </span>
                <span className="h-px flex-1 bg-[var(--border-subtle)]" />
                <span className="font-mono-tech text-[10px] font-bold text-[var(--text-muted)]">
                  {section.entries.length}
                </span>
              </div>
              <div className="grid grid-cols-6 gap-2">
                {section.entries.map((entry) => {
                  const isCurrent =
                    currentFileName !== null
                      ? entry.file.name === currentFileName
                      : currentEpisode !== null && entry.episode === currentEpisode;
                  const displayNo = entry.file.special
                    ? (entry.file.specialIndex ?? entry.episode)
                    : entry.episode;
                  return (
                    <button
                      key={entry.file.name}
                      type="button"
                      data-current={isCurrent ? 'true' : undefined}
                      aria-current={isCurrent ? 'true' : undefined}
                      aria-label={entry.label}
                      title={entry.label}
                      onClick={() => onSelect(entry)}
                      className={`clip-chamfer-sm flex aspect-square w-full items-center justify-center border font-mono-tech text-xs font-bold transition focus-visible:ring-2 focus-visible:ring-[var(--accent-secondary)] focus-visible:outline-none ${
                        isCurrent
                          ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-on-primary)] shadow-[var(--shadow-float)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-deep)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {isCurrent ? (
                        <Play className="h-3.5 w-3.5 fill-current" />
                      ) : (
                        String(displayNo).padStart(2, '0')
                      )}
                    </button>
                  );
                })}
              </div>
            </section>
          ))}
        </div>
      )}
    </PlayerGlassPanel>
  );
}
