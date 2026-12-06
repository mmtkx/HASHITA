import type { HTMLAttributes, ReactNode } from 'react';

export type ChamferSize = 'sm' | 'md' | 'lg' | 'card' | 'hero';
export type ChamferTone = 'surface' | 'panel' | 'primary' | 'clash' | 'danger' | 'warn';

interface ChamferBoxProps extends HTMLAttributes<HTMLDivElement> {
  cut?: ChamferSize;
  tone?: ChamferTone;
  interactive?: boolean;
  cornerTicks?: boolean;
  innerClassName?: string;
  children: ReactNode;
}

const CLIP_CLASS: Record<ChamferSize, string> = {
  sm: 'clip-chamfer-sm',
  md: 'clip-chamfer-md',
  lg: 'clip-chamfer-lg',
  card: 'clip-chamfer-card',
  hero: 'clip-hero-panel',
};

const BORDER_STYLE: Record<ChamferTone, string> = {
  surface: 'bg-[var(--border-subtle)]',
  panel: 'bg-[color-mix(in_oklch,var(--text-primary)_16%,transparent)]',
  primary: 'bg-[var(--accent-primary)]',
  clash: 'bg-[var(--accent-secondary)]',
  danger: 'bg-[var(--danger)]',
  warn: 'bg-[var(--accent-tertiary)]',
};

const INNER_BG: Record<ChamferTone, string> = {
  surface: 'bg-[var(--bg-surface)]',
  panel: 'bg-[var(--bg-panel)]',
  primary: 'bg-[color-mix(in_oklch,var(--bg-surface)_86%,var(--accent-primary)_14%)]',
  clash: 'bg-[color-mix(in_oklch,var(--bg-surface)_86%,var(--accent-secondary)_14%)]',
  danger: 'bg-[color-mix(in_oklch,var(--bg-surface)_88%,var(--danger)_12%)]',
  warn: 'bg-[color-mix(in_oklch,var(--bg-surface)_88%,var(--accent-tertiary)_12%)]',
};

/**
 * 斜切角几何容器：
 * 通过双层 clip-path polygon 嵌套实现 100% 像素级锐角双层描边（任意宽高比不变形），
 * 并可选叠加内联 SVG 角落机能定位刻度。
 */
export default function ChamferBox({
  cut = 'md',
  tone = 'surface',
  interactive = false,
  cornerTicks = false,
  className = '',
  innerClassName = '',
  children,
  ...rest
}: ChamferBoxProps) {
  const clip = CLIP_CLASS[cut];
  const interactiveCls = interactive
    ? 'transition-all duration-200 hover:bg-[var(--accent-secondary)] hover:-translate-y-0.5'
    : '';

  return (
    <div
      className={`relative p-[1.5px] ${clip} ${BORDER_STYLE[tone]} ${interactiveCls} ${className}`}
      {...rest}
    >
      <div className={`relative h-full w-full ${clip} ${INNER_BG[tone]} ${innerClassName}`}>
        {cornerTicks && (
          <>
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute top-1.5 left-1.5 h-3 w-3 text-[var(--accent-primary)] opacity-85"
              viewBox="0 0 12 12"
              fill="none"
            >
              <path d="M0 9V0H9" stroke="currentColor" strokeWidth="1.6" />
            </svg>
            <svg
              aria-hidden="true"
              className="pointer-events-none absolute right-1.5 bottom-1.5 h-3 w-3 text-[var(--accent-secondary)] opacity-85"
              viewBox="0 0 12 12"
              fill="none"
            >
              <path d="M12 3V12H3" stroke="currentColor" strokeWidth="1.6" />
            </svg>
          </>
        )}
        {children}
      </div>
    </div>
  );
}
