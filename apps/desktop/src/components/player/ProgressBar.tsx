import { useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

import { formatDuration } from '../../api';

interface Props {
  position: number;
  duration: number;
  disabled?: boolean;
  onSeek: (seconds: number) => void;
  onPreview?: (seconds: number | null) => void;
}

/**
 * 自绘进度条：指针拖拽期间只显示预览时间，松手才提交 seek；
 * 真实位置始终来自后端推送，不把拖动位置当成播放位置。
 */
export default function ProgressBar({
  position,
  duration,
  disabled = false,
  onSeek,
  onPreview,
}: Props) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [dragValue, setDragValue] = useState<number | null>(null);
  const [hoverValue, setHoverValue] = useState<number | null>(null);

  const canSeek = !disabled && Number.isFinite(duration) && duration > 0;

  function valueAt(clientX: number): number {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || duration <= 0) return 0;
    const ratio = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
    return ratio * duration;
  }

  function updateDrag(clientX: number) {
    const next = valueAt(clientX);
    setDragValue(next);
    onPreview?.(next);
  }

  function finishDrag(clientX: number | null) {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const finalValue = clientX === null ? null : valueAt(clientX);
    setDragValue(null);
    onPreview?.(null);
    if (finalValue !== null) onSeek(finalValue);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!canSeek || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingRef.current = true;
    updateDrag(event.clientX);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!canSeek) return;
    if (draggingRef.current) {
      updateDrag(event.clientX);
      return;
    }
    setHoverValue(valueAt(event.clientX));
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    finishDrag(event.clientX);
  }

  function handlePointerCancel() {
    finishDrag(null);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!canSeek) return;
    let target: number | null = null;
    if (event.key === 'ArrowLeft') target = Math.max(0, position - 5);
    else if (event.key === 'ArrowRight') target = Math.min(duration, position + 5);
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = duration;
    if (target === null) return;
    event.preventDefault();
    event.stopPropagation();
    onSeek(target);
  }

  const shown = dragValue ?? position;
  const ratio = duration > 0 ? Math.min(Math.max(shown / duration, 0), 1) : 0;
  const tooltipValue = dragValue ?? hoverValue;
  const tooltipRatio =
    tooltipValue !== null && duration > 0
      ? Math.min(Math.max(tooltipValue / duration, 0), 1)
      : null;

  return (
    <div
      role="slider"
      tabIndex={canSeek ? 0 : -1}
      aria-label="播放进度"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(shown)}
      aria-valuetext={`${formatDuration(shown)} / ${formatDuration(duration)}`}
      aria-disabled={!canSeek}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerLeave={() => setHoverValue(null)}
      onKeyDown={handleKeyDown}
      className={`group/progress relative flex h-8 touch-none items-center focus-visible:outline-none ${
        canSeek ? 'cursor-pointer' : 'cursor-default'
      }`}
    >
      <div
        ref={trackRef}
        className="clip-chamfer-sm relative h-1.5 w-full bg-[color-mix(in_oklch,var(--text-primary)_22%,transparent)] transition-[height] duration-150 group-hover/progress:h-2"
      >
        {/* 已播放比例 */}
        <div
          className="clip-chamfer-sm absolute inset-y-0 left-0 bg-[var(--accent-primary)]"
          style={{ width: `${ratio * 100}%` }}
        />
        {/* 拖拽 / 悬停时的目标位置提示 */}
        {tooltipRatio !== null && (
          <div
            className="pointer-events-none absolute inset-y-0 w-px bg-[color-mix(in_oklch,var(--text-primary)_55%,transparent)]"
            style={{ left: `${tooltipRatio * 100}%` }}
          />
        )}
        <div
          className={`clip-chamfer-sm absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 border border-[var(--accent-primary)] bg-[var(--text-primary)] transition-transform duration-150 ${
            dragValue !== null ? 'scale-110' : 'scale-0 group-hover/progress:scale-100'
          }`}
          style={{ left: `${ratio * 100}%` }}
        />
      </div>

      {tooltipRatio !== null && tooltipValue !== null && canSeek && (
        <div
          className="font-mono-tech clip-chamfer-sm pointer-events-none absolute -top-7 z-10 -translate-x-1/2 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-0.5 text-[11px] font-bold text-[var(--text-primary)] shadow-[var(--shadow-float)]"
          style={{ left: `${tooltipRatio * 100}%` }}
        >
          {formatDuration(tooltipValue)}
        </div>
      )}
    </div>
  );
}
