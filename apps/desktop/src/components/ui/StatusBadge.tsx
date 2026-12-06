import type { ReactNode } from 'react';

export type BadgeTone = 'primary' | 'clash' | 'ok' | 'warn' | 'danger' | 'neutral';

interface StatusBadgeProps {
  tone?: BadgeTone;
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
}

const TONE_CLS: Record<BadgeTone, string> = {
  primary:
    'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--badge-primary-fg)]',
  clash:
    'border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)] text-[var(--badge-clash-fg)]',
  ok: 'border-[var(--ok)] bg-[var(--ok-soft)] text-[var(--badge-ok-fg)]',
  warn: 'border-[var(--warn)] bg-[var(--warn-soft)] text-[var(--badge-warn-fg)]',
  danger: 'border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--badge-danger-fg)]',
  neutral:
    'border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-elevated)_80%,transparent)] text-[var(--text-muted)]',
};

/**
 * 多边形斜切状态徽章（视觉锚点）：采用平行斜切多边形 + SVG 左侧斜线锚点。
 */
export default function StatusBadge({
  tone = 'neutral',
  icon,
  children,
  className = '',
}: StatusBadgeProps) {
  return (
    <span
      className={`clip-skew-badge inline-flex items-center gap-1.5 border px-2.5 py-0.5 text-[11px] font-bold tracking-wider uppercase ${TONE_CLS[tone]} ${className}`}
    >
      <svg aria-hidden="true" className="h-2.5 w-1.5 shrink-0 opacity-90" viewBox="0 0 6 10">
        <polygon points="4,0 6,0 2,10 0,10" fill="currentColor" />
      </svg>
      {icon}
      <span>{children}</span>
    </span>
  );
}
