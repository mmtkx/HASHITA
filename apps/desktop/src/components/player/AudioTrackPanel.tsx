import { AudioLines, Check } from 'lucide-react';

import type { PlayerTrack } from '../../api';
import { PlayerGlassPanel, PlayerPanelHeader } from './PlayerPrimitives';
import { trackMeta, trackTitle } from './labels';

interface Props {
  tracks: PlayerTrack[];
  selectedId: number | null;
  disabled?: boolean;
  onSelect: (trackId: number | null) => void;
  onClose: () => void;
  className?: string;
}

export default function AudioTrackPanel({
  tracks,
  selectedId,
  disabled = false,
  onSelect,
  onClose,
  className = '',
}: Props) {
  const audios = tracks.filter((track) => track.kind === 'audio');

  return (
    <PlayerGlassPanel className={className} role="dialog" aria-label="音轨">
      <PlayerPanelHeader
        tag="AUDIO // 音轨"
        title="音轨选择"
        subtitle={audios.length > 0 ? `共 ${audios.length} 条音轨` : '没有可切换的音轨'}
        onClose={onClose}
      />
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {audios.length === 0 ? (
          <div className="px-3 py-7 text-center text-[11px] leading-relaxed text-white/45">
            当前视频没有可用的音轨信息
            <br />
            切换集数后会自动重新读取
          </div>
        ) : (
          <div className="space-y-1">
            {audios.map((track, index) => {
              const selected = selectedId === track.id;
              return (
                <button
                  key={track.id}
                  type="button"
                  disabled={disabled}
                  aria-pressed={selected}
                  onClick={() => onSelect(track.id)}
                  className={`flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition disabled:opacity-50 ${
                    selected ? 'bg-white/10' : 'hover:bg-white/[0.06]'
                  }`}
                >
                  <span
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                      selected
                        ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                        : 'bg-white/[0.06] text-white/55'
                    }`}
                  >
                    <AudioLines className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-xs font-bold text-white">
                        {trackTitle(track, index, 'audio')}
                      </span>
                      {track.default && (
                        <span className="clip-skew-badge shrink-0 border border-white/15 bg-white/[0.06] px-1.5 py-px text-[9px] font-bold text-white/60">
                          默认
                        </span>
                      )}
                    </span>
                    <span className="font-mono-tech mt-0.5 block truncate text-[10px] text-white/45">
                      {trackMeta(track, 'audio')}
                    </span>
                  </span>
                  {selected && <Check className="h-4 w-4 shrink-0 text-[var(--accent-primary)]" />}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="shrink-0 border-t border-white/10 px-4 py-2.5 text-[11px] text-white/40">
        切换音轨只影响当前播放，不修改文件本身。
      </div>
    </PlayerGlassPanel>
  );
}
