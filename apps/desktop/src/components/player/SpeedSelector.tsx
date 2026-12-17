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
              className={`clip-chamfer-sm relative flex h-9 items-center justify-center border transition ${
                active
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-deep)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]'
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
      <div className="font-mono-tech border-t border-[var(--border-subtle)] px-4 py-2.5 text-[10px] leading-relaxed text-[var(--text-muted)]">
        支持 0.25× – 4.0× 连续区间 · 当前 {formatSpeed(speed)}
      </div>
    </PlayerGlassPanel>
  );
}
