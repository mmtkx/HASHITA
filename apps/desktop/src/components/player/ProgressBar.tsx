import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

import { formatDuration, playerPreviewFrame, type PlayerChapter } from '../../api';

interface Props {
  position: number;
  duration: number;
  chapters: PlayerChapter[];
  disabled?: boolean;
  onSeek: (seconds: number) => void;
  onScrub?: (seconds: number) => void;
  onPreview?: (seconds: number | null) => void;
}

const PREVIEW_MIN_INTERVAL_MS = 50;
/// 指针停在同一时间点超过该时长后，再补一帧精确 seek 的画面。
const PREVIEW_EXACT_DELAY_MS = 150;

function chapterAt(
  chapters: PlayerChapter[],
  time: number,
): { chapter: PlayerChapter; index: number } | null {
  let found: { chapter: PlayerChapter; index: number } | null = null;
  for (let index = 0; index < chapters.length; index += 1) {
    if (chapters[index].timeSeconds <= time + 0.05) {
      found = { chapter: chapters[index], index };
    } else {
      break;
    }
  }
  return found;
}

/**
 * 自绘进度条：指针拖拽期间只显示预览时间，松手才提交 seek；
 * 真实位置始终来自后端推送，不把拖动位置当成播放位置。
 * 拖动/悬停时由独立无窗口 libmpv 句柄截取该时间点画面，小窗实时预览。
 */
export default function ProgressBar({
  position,
  duration,
  chapters,
  disabled = false,
  onSeek,
  onScrub,
  onPreview,
}: Props) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef(false);
  const [dragValue, setDragValue] = useState<number | null>(null);
  const [hoverValue, setHoverValue] = useState<number | null>(null);
  const [frame, setFrame] = useState<{ time: number; src: string } | null>(null);

  const mountedRef = useRef(true);
  const activeTimeRef = useRef<number | null>(null);
  const pendingRef = useRef<{ time: number; exact: boolean } | null>(null);
  const runningRef = useRef(false);
  const lastStartRef = useRef(0);
  const timerRef = useRef<number | null>(null);
  const dwellTimerRef = useRef<number | null>(null);
  const runRef = useRef<() => void>(() => undefined);

  const canSeek = !disabled && Number.isFinite(duration) && duration > 0;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeTimeRef.current = null;
      pendingRef.current = null;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (dwellTimerRef.current !== null) {
        window.clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
    };
  }, []);

  // 两段式预览：快速移动/悬停只请求关键帧（exact=false，快、省资源）；
  // 串行拉取：同一时间只允许一个请求在飞，期间只记最新目标。
  runRef.current = () => {
    if (runningRef.current) return;
    const request = pendingRef.current;
    if (request === null) return;
    const now = performance.now();
    const wait = Math.max(0, PREVIEW_MIN_INTERVAL_MS - (now - lastStartRef.current));
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (runningRef.current) return;
      const next = pendingRef.current;
      if (next === null) return;
      pendingRef.current = null;
      runningRef.current = true;
      lastStartRef.current = performance.now();
      void playerPreviewFrame(next.time, next.exact)
        .then((src) => {
          if (mountedRef.current && activeTimeRef.current !== null) {
            setFrame({ time: next.time, src });
          }
        })
        .catch(() => undefined)
        .finally(() => {
          runningRef.current = false;
          if (!mountedRef.current) return;
          if (pendingRef.current !== null) runRef.current();
        });
    }, wait);
  };

  const activeTime = dragValue ?? hoverValue;

  useEffect(() => {
    if (!canSeek || activeTime === null) {
      activeTimeRef.current = null;
      pendingRef.current = null;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (dwellTimerRef.current !== null) {
        window.clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
      setFrame(null);
      return;
    }
    activeTimeRef.current = activeTime;
    pendingRef.current = { time: activeTime, exact: false };
    if (dwellTimerRef.current !== null) {
      window.clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
    dwellTimerRef.current = window.setTimeout(() => {
      dwellTimerRef.current = null;
      if (!mountedRef.current || activeTimeRef.current === null) return;
      pendingRef.current = { time: activeTimeRef.current, exact: true };
      if (!runningRef.current) runRef.current();
    }, PREVIEW_EXACT_DELAY_MS);
    if (!runningRef.current) runRef.current();
  }, [activeTime, canSeek]);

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
    onScrub?.(next);
  }

  function finishDrag(clientX: number | null) {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    const finalValue = clientX === null ? null : valueAt(clientX);
    setDragValue(null);
    setHoverValue(null);
    onPreview?.(null);
    if (finalValue !== null) onSeek(finalValue);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!canSeek || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingRef.current = true;
    setHoverValue(null);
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
  const previewChapter =
    tooltipValue !== null && chapters.length > 0 ? chapterAt(chapters, tooltipValue) : null;
  const frameSrc = frame?.src ?? null;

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
        {/* 章节刻度 */}
        {duration > 0 &&
          chapters.map((chapter, index) => {
            const chapterRatio = chapter.timeSeconds / duration;
            if (chapterRatio <= 0.004 || chapterRatio >= 0.996) return null;
            return (
              <div
                key={`${chapter.timeSeconds}-${index}`}
                aria-hidden="true"
                className="pointer-events-none absolute -inset-y-0.5 w-[2px] -translate-x-1/2 bg-[color-mix(in_oklch,var(--text-primary)_78%,transparent)] shadow-[0_0_2px_rgba(0,0,0,0.55)]"
                style={{ left: `${chapterRatio * 100}%` }}
              />
            );
          })}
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

      {/* 拖动/悬停预览小窗：章节标题 + 实时画面 + 时间；帧未就绪时不显示占位块，拖动过快时保留上一帧 */}
      {tooltipRatio !== null && tooltipValue !== null && canSeek && frameSrc && (
        <div
          className="pointer-events-none absolute bottom-full z-30 mb-2 -translate-x-1/2"
          style={{ left: `clamp(116px, ${tooltipRatio * 100}%, calc(100% - 116px))` }}
        >
          <div className="relative w-[224px] overflow-hidden rounded-[3px] border border-white/25 bg-black shadow-[0_8px_24px_rgba(0,0,0,0.65)]">
            <img
              src={frameSrc}
              alt=""
              draggable={false}
              className="block aspect-video w-full object-cover"
            />
            <div className="pointer-events-none absolute inset-0 flex flex-col justify-between bg-gradient-to-b from-black/45 via-transparent to-black/55 p-1.5">
              <div className="truncate text-center text-[13px] font-bold text-white [text-shadow:0_1px_3px_rgba(0,0,0,0.95)]">
                {previewChapter ? previewChapter.chapter.title : '\u00a0'}
              </div>
              <div className="font-mono text-center text-[13px] font-bold text-white [text-shadow:0_1px_3px_rgba(0,0,0,0.95)]">
                {formatDuration(tooltipValue)}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
