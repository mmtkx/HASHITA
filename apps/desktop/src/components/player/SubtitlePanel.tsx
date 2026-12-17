import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { Captions, Check, FolderOpen, Loader2 } from 'lucide-react';
import { useState } from 'react';

import type { PlayerTrack } from '../../api';
import { PlayerGlassPanel, PlayerPanelHeader } from './PlayerPrimitives';
import { subtitleTrackLabel, trackMeta } from './labels';

interface Props {
  tracks: PlayerTrack[];
  selectedId: number | null;
  disabled?: boolean;
  onSelect: (trackId: number | null) => void;
  onAddSubtitle: (path: string) => Promise<void> | void;
  onClose: () => void;
  className?: string;
}

const SUBTITLE_EXTENSIONS = ['srt', 'ass', 'ssa', 'vtt', 'sub', 'idx', 'sup'];

export default function SubtitlePanel({
  tracks,
  selectedId,
  disabled = false,
  onSelect,
  onAddSubtitle,
  onClose,
  className = '',
}: Props) {
  const [picking, setPicking] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const subtitles = tracks.filter((track) => track.kind === 'subtitle');

  async function handleAddFile() {
    if (picking) return;
    setLocalError(null);
    setPicking(true);
    try {
      const picked = await openDialog({
        multiple: false,
        directory: false,
        title: '选择外挂字幕',
        filters: [{ name: '字幕文件', extensions: SUBTITLE_EXTENSIONS }],
      });
      if (typeof picked === 'string' && picked.trim() !== '') {
        await onAddSubtitle(picked);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  }

  const offSelected = selectedId === null;

  return (
    <PlayerGlassPanel className={className} role="dialog" aria-label="字幕">
      <PlayerPanelHeader
        tag="SUBTITLE // 字幕"
        title="字幕轨道"
        subtitle={subtitles.length > 0 ? `共 ${subtitles.length} 条可用字幕` : '暂无内嵌字幕'}
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        <button
          type="button"
          disabled={disabled}
          onClick={() => onSelect(null)}
          className={`clip-chamfer-sm flex w-full items-center gap-3 border px-2.5 py-2 text-left transition disabled:opacity-50 ${
            offSelected
              ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
              : 'border-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]'
          }`}
        >
          <span
            className={`clip-chamfer-sm flex h-8 w-8 shrink-0 items-center justify-center ${
              offSelected
                ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                : 'bg-[var(--bg-deep)] text-[var(--text-muted)]'
            }`}
          >
            <Captions className="h-4 w-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-bold text-[var(--text-primary)]">关闭字幕</span>
            <span className="mt-0.5 block text-[11px] text-[var(--text-muted)]">
              不显示内嵌字幕与外挂字幕
            </span>
          </span>
          {offSelected && <Check className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />}
        </button>

        {subtitles.length === 0 ? (
          <div className="px-3 py-5 text-center text-[11px] leading-relaxed text-[var(--text-muted)]">
            当前视频没有内嵌字幕
            <br />
            可以点击下方按钮加载外挂字幕文件
          </div>
        ) : (
          <div className="mt-1 space-y-1">
            {subtitles.map((track, index) => {
              const selected = selectedId === track.id;
              return (
                <button
                  key={track.id}
                  type="button"
                  disabled={disabled}
                  aria-pressed={selected}
                  onClick={() => onSelect(track.id)}
                  className={`clip-chamfer-sm flex w-full items-center gap-3 border px-2.5 py-2 text-left transition disabled:opacity-50 ${
                    selected
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                      : 'border-transparent hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <span
                    className={`font-mono-tech clip-chamfer-sm flex h-8 w-8 shrink-0 items-center justify-center text-[11px] font-bold ${
                      selected
                        ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                        : 'bg-[var(--bg-deep)] text-[var(--text-muted)]'
                    }`}
                  >
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-xs font-bold text-[var(--text-primary)]">
                        {subtitleTrackLabel(track, index, subtitles)}
                      </span>
                      {track.external && (
                        <span className="clip-skew-badge shrink-0 border border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)] px-1.5 py-px text-[9px] font-bold text-[var(--accent-secondary)]">
                          外挂
                        </span>
                      )}
                    </span>
                    <span className="font-mono-tech mt-0.5 block truncate text-[10px] text-[var(--text-muted)]">
                      {trackMeta(track, 'subtitle')}
                    </span>
                  </span>
                  {selected && <Check className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] p-3">
        <button
          type="button"
          disabled={picking || disabled}
          onClick={() => void handleAddFile()}
          className="clip-chamfer-sm flex w-full items-center justify-center gap-2 border border-dashed border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2.5 text-xs font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
        >
          {picking ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <FolderOpen className="h-3.5 w-3.5" />
          )}
          {picking ? '等待选择文件…' : '加载外挂字幕…'}
        </button>
        <p className="text-[10px] leading-relaxed text-[var(--text-muted)]">
          支持 srt / ass / ssa / vtt / sub / idx / sup；加载后会自动出现在上方列表。
        </p>
        {localError && (
          <p className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-2.5 py-1.5 text-[11px] text-[var(--danger-fg)]">
            {localError}
          </p>
        )}
      </div>
    </PlayerGlassPanel>
  );
}
