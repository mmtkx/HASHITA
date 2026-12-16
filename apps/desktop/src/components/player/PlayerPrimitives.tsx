import { X } from 'lucide-react';
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react';

interface PlayerIconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
  label: string;
  active?: boolean;
  tone?: 'ghost' | 'glass' | 'solid';
  size?: 'sm' | 'md' | 'lg';
  /** 右上角显示强调色圆点（例如当前有字幕轨道）。 */
  indicator?: boolean;
  children: ReactNode;
}

const SIZE_CLASS: Record<NonNullable<PlayerIconButtonProps['size']>, string> = {
  sm: 'h-8 w-8',
  md: 'h-10 w-10',
  lg: 'h-12 w-12',
};

const TONE_CLASS: Record<NonNullable<PlayerIconButtonProps['tone']>, string> = {
  ghost: 'text-white/75 hover:bg-white/12 hover:text-white active:bg-white/18',
  glass:
    'border border-white/12 bg-black/35 text-white/85 backdrop-blur-md hover:border-white/25 hover:bg-black/50 hover:text-white',
  solid:
    'bg-[var(--accent-primary)] text-[var(--text-on-primary)] shadow-[0_10px_28px_color-mix(in_oklch,var(--accent-primary)_35%,transparent)] hover:brightness-110 active:scale-95',
};

export function PlayerIconButton({
  label,
  active = false,
  tone = 'ghost',
  size = 'md',
  indicator = false,
  className = '',
  children,
  disabled,
  ...rest
}: PlayerIconButtonProps) {
  const activeClass = active && tone !== 'solid' ? 'bg-white/16 text-white' : '';
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      className={`relative inline-flex shrink-0 items-center justify-center rounded-full transition duration-150 focus-visible:ring-2 focus-visible:ring-white/80 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-35 ${SIZE_CLASS[size]} ${TONE_CLASS[tone]} ${activeClass} ${className}`}
      {...rest}
    >
      {children}
      {indicator && (
        <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)] ring-2 ring-black/60" />
      )}
    </button>
  );
}

interface PlayerGlassPanelProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

/** 播放器内的斜切玻璃面板：外层 1px 亮边 + 内层深色模糊底。 */
export function PlayerGlassPanel({ className = '', children, ...rest }: PlayerGlassPanelProps) {
  return (
    <div
      className={`clip-chamfer-md flex flex-col bg-white/14 p-px shadow-[0_24px_70px_rgba(0,0,0,0.55)] ${className}`}
      {...rest}
    >
      <div className="clip-chamfer-md flex min-h-0 flex-1 flex-col overflow-hidden bg-[rgba(8,11,19,0.92)] backdrop-blur-xl">
        {children}
      </div>
    </div>
  );
}

interface PlayerPanelHeaderProps {
  tag: string;
  title: string;
  subtitle?: string;
  onClose: () => void;
}

export function PlayerPanelHeader({ tag, title, subtitle, onClose }: PlayerPanelHeaderProps) {
  return (
    <div className="flex shrink-0 items-start justify-between gap-3 border-b border-white/10 px-4 py-3.5">
      <div className="min-w-0">
        <div className="font-mono-tech text-[9px] font-bold tracking-[0.22em] text-[var(--accent-secondary)] uppercase">
          {tag}
        </div>
        <div className="font-display mt-0.5 truncate text-sm font-extrabold tracking-wide text-white">
          {title}
        </div>
        {subtitle && <div className="mt-0.5 truncate text-[11px] text-white/50">{subtitle}</div>}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭面板"
        title="关闭"
        className="-mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-white/55 transition hover:bg-white/10 hover:text-white"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
