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
  ghost:
    'text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:translate-y-px',
  glass:
    'border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-panel)_82%,transparent)] text-[var(--text-primary)] hover:border-[var(--accent-secondary)] hover:bg-[var(--bg-hover)]',
  solid:
    'bg-[var(--accent-primary)] text-[var(--text-on-primary)] shadow-[var(--shadow-float)] hover:brightness-110 active:translate-y-px',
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
  const activeClass =
    active && tone !== 'solid'
      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
      : '';
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      className={`clip-chamfer-sm relative inline-flex shrink-0 items-center justify-center border border-transparent transition duration-150 focus-visible:ring-2 focus-visible:ring-[var(--accent-secondary)] focus-visible:outline-none disabled:pointer-events-none disabled:opacity-35 ${SIZE_CLASS[size]} ${TONE_CLASS[tone]} ${activeClass} ${className}`}
      {...rest}
    >
      {children}
      {indicator && (
        <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rotate-45 bg-[var(--accent-primary)]" />
      )}
    </button>
  );
}

interface PlayerGlassPanelProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

/** 播放器内斜切面板：沿用 HASHITA 的斜切几何 + 主题变量双层描边。 */
export function PlayerGlassPanel({ className = '', children, ...rest }: PlayerGlassPanelProps) {
  return (
    <div
      className={`clip-chamfer-md flex flex-col bg-[var(--border-subtle)] p-px shadow-[var(--shadow-float)] ${className}`}
      {...rest}
    >
      <div className="clip-chamfer-md flex min-h-0 flex-1 flex-col overflow-hidden bg-[color-mix(in_oklch,var(--bg-panel)_94%,transparent)]">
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
    <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5">
      <div className="min-w-0">
        <div className="font-mono-tech flex items-center gap-1.5 text-[9px] font-bold tracking-[0.22em] text-[var(--accent-secondary)] uppercase">
          <span className="h-1 w-1 rotate-45 bg-[var(--accent-secondary)]" />
          {tag}
        </div>
        <div className="font-display mt-0.5 truncate text-sm font-extrabold tracking-wide text-[var(--text-primary)]">
          {title}
        </div>
        {subtitle && (
          <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">{subtitle}</div>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭面板"
        title="关闭"
        className="clip-chamfer-sm -mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center border border-transparent text-[var(--text-muted)] transition hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}
