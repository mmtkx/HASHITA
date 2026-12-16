import { Check } from 'lucide-react';

import { PlayerGlassPanel, PlayerPanelHeader } from './PlayerPrimitives';
import { SPEED_OPTIONS, formatSpeed } from './labels';

interface Props {
  speed: number;
  onSelect: (speed: number) => void;
  onClose: () => void;
  className?: string;
}

export default function SpeedSelector({ speed, onSelect, onClose, className = '' }: Props) {
  return (
    <PlayerGlassPanel className={className} role="dialog" aria-label="播放倍速">
      <PlayerPanelHeader tag="SPEED // 倍速" title="播放倍速" onClose={onClose} />
      <div className="grid grid-cols-4 gap-1.5 p-3">
        {SPEED_OPTIONS.map((option) => {
          const active = Math.abs(option - speed) < 0.01;
          return (
            <button
              key={option}
              type="button"
              aria-pressed={active}
              onClick={() => onSelect(option)}
              className={`relative flex h-9 items-center justify-center rounded-lg border transition ${
                active
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-white'
                  : 'border-white/10 bg-white/[0.04] text-white/70 hover:border-white/25 hover:bg-white/[0.08] hover:text-white'
              }`}
            >
              <span className="font-mono-tech text-xs font-bold">{formatSpeed(option)}</span>
              {active && (
                <Check className="absolute top-1 right-1 h-2.5 w-2.5 text-[var(--accent-primary)]" />
              )}
            </button>
          );
        })}
      </div>
      <div className="border-t border-white/10 px-4 py-2.5 text-[11px] leading-relaxed text-white/45">
        支持 0.25× – 4.0× 连续区间 · 当前 {formatSpeed(speed)}
      </div>
    </PlayerGlassPanel>
  );
}
