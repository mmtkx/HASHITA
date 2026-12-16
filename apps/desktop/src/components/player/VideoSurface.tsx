import {
  AlertTriangle,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import { useEffect, useRef } from 'react';

import { PlayerGlassPanel } from './PlayerPrimitives';

interface Props {
  /** 原生视频层（libmpv/DirectComposition）此时是否透出到窗口。 */
  live: boolean;
  status: string;
  loading: boolean;
  error: string | null;
  ended: boolean;
  paused: boolean;
  hasNext: boolean;
  hasPrevious: boolean;
  fileName: string | null;
  episodeLabel: string | null;
  onTogglePlay: () => void;
  onToggleFullscreen: () => void;
  onReplay: () => void;
  onRetry: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
}

/**
 * 视频舞台：本身不承载任何 `<video>` 元素。
 * 实际画面由 libmpv 经 DirectComposition 渲染在 WebView2 透明区域下方；
 * 这里只负责透明/暗底切换、点击与双击手势、加载/错误/播完三态浮层。
 */
export default function VideoSurface({
  live,
  status,
  loading,
  error,
  ended,
  paused,
  hasNext,
  hasPrevious,
  fileName,
  episodeLabel,
  onTogglePlay,
  onToggleFullscreen,
  onReplay,
  onRetry,
  onNext,
  onPrevious,
  onClose,
}: Props) {
  const clickTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
    };
  }, []);

  // 单击延迟 220ms 生效，用来和双击全屏区分开。
  function handleStageClick() {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
      return;
    }
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      onTogglePlay();
    }, 220);
  }

  function handleStageDoubleClick() {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    onToggleFullscreen();
  }

  return (
    <div
      data-player-stage
      data-video-live={live ? 'true' : 'false'}
      data-player-status={status}
      className="absolute inset-0 z-0 overflow-hidden"
    >
      {/* 未出画时铺深色底；出画后完全透明，把下方 DirectComposition 视频层让出来 */}
      {!live && <div className="player-stage-backdrop absolute inset-0" aria-hidden="true" />}

      {/* 点击手势层：位于浮层下方，不拦截按钮 */}
      <div
        className="absolute inset-0"
        aria-hidden="true"
        onClick={handleStageClick}
        onDoubleClick={handleStageDoubleClick}
      />

      {/* 暂停时中央的轻量播放提示 */}
      {live && paused && !loading && !ended && !error && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="clip-chamfer-md flex h-16 w-16 items-center justify-center border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-panel)_76%,transparent)] text-[var(--text-primary)]">
            <Play className="ml-1 h-6 w-6 fill-current text-[var(--accent-primary)]" />
          </div>
        </div>
      )}

      {loading && !error && (
        <div
          role="status"
          aria-live="polite"
          className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-[color-mix(in_oklch,var(--bg-void)_72%,transparent)]"
        >
          <div className="clip-chamfer-sm relative flex h-14 w-14 items-center justify-center border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-panel)_86%,transparent)]">
            <Loader2 className="h-7 w-7 animate-spin text-[var(--accent-primary)]" />
          </div>
          <div className="text-center">
            <div className="font-display text-sm font-extrabold tracking-wide text-[var(--text-primary)]">
              正在载入媒体…
            </div>
            <div className="font-mono-tech mt-1 max-w-[70vw] truncate text-[11px] text-[var(--text-muted)]">
              {fileName ?? '准备播放引擎'}
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="absolute inset-0 flex items-center justify-center bg-[color-mix(in_oklch,var(--bg-void)_78%,transparent)] px-4">
          <PlayerGlassPanel className="w-[min(460px,92vw)]" role="alert">
            <div className="flex flex-col items-center gap-4 px-6 py-7 text-center">
              <div className="clip-chamfer-sm flex h-12 w-12 items-center justify-center border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger-fg)]">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <div>
                <div className="font-mono-tech text-[9px] font-bold tracking-[0.22em] text-[var(--danger-fg)] uppercase">
                  PLAYBACK ERROR
                </div>
                <div className="font-display mt-1 text-lg font-black tracking-wide text-[var(--text-primary)]">
                  无法播放此文件
                </div>
                <p className="mt-2 text-xs leading-relaxed break-words text-[var(--text-muted)]">
                  {error}
                </p>
                {fileName && (
                  <p className="font-mono-tech mt-2 truncate text-[10px] text-[var(--text-muted)]">
                    {fileName}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-4 py-2 text-xs font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-secondary)]"
                >
                  返回详情
                </button>
                <button
                  type="button"
                  onClick={onRetry}
                  className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-primary)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-primary)] transition hover:brightness-110"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重新加载
                </button>
              </div>
            </div>
          </PlayerGlassPanel>
        </div>
      )}

      {ended && !error && !loading && (
        <div className="absolute inset-0 flex items-center justify-center bg-[color-mix(in_oklch,var(--bg-void)_78%,transparent)] px-4 -[2px]">
          <div className="player-fade-in clip-chamfer-md flex flex-col items-center gap-4 border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-panel)_88%,transparent)] px-8 py-7 text-center">
            <div className="font-mono-tech text-[10px] font-bold tracking-[0.26em] text-[var(--accent-secondary)] uppercase">
              PLAYBACK FINISHED
            </div>
            <div className="font-display text-2xl font-black tracking-wide text-[var(--text-primary)]">
              本集播放结束
            </div>
            {episodeLabel && (
              <div className="text-xs font-bold text-[var(--text-muted)]">{episodeLabel}</div>
            )}
            <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
              {hasPrevious && (
                <button
                  type="button"
                  onClick={onPrevious}
                  className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-4 py-2 text-xs font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-secondary)]"
                >
                  <SkipBack className="h-3.5 w-3.5 fill-current" />
                  上一集
                </button>
              )}
              <button
                type="button"
                onClick={onReplay}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-4 py-2 text-xs font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-secondary)]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重播本集
              </button>
              {hasNext ? (
                <button
                  type="button"
                  onClick={onNext}
                  className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-primary)] px-5 py-2 text-xs font-extrabold text-[var(--text-on-primary)] transition hover:brightness-110"
                >
                  下一集
                  <SkipForward className="h-3.5 w-3.5 fill-current" />
                </button>
              ) : (
                <span className="text-[11px] font-bold text-[var(--text-muted)]">
                  已经是最后一集
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
