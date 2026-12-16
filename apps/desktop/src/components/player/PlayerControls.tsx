import {
  AudioLines,
  Captions,
  ListVideo,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  Settings2,
  SkipBack,
  SkipForward,
} from 'lucide-react';

import { formatDuration, type PlayerState } from '../../api';
import ProgressBar from './ProgressBar';
import VolumeControl from './VolumeControl';
import { PlayerIconButton } from './PlayerPrimitives';
import { formatSpeed } from './labels';

export type PlayerMenu = 'subtitle' | 'audio' | 'speed' | 'settings';

interface Props {
  state: PlayerState | null;
  position: number;
  duration: number;
  switching: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  activeMenu: PlayerMenu | null;
  playlistOpen: boolean;
  onSeek: (seconds: number) => void;
  onPreview: (seconds: number | null) => void;
  onTogglePlay: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onSetVolume: (volume: number) => void;
  onToggleMute: () => void;
  onToggleMenu: (menu: PlayerMenu) => void;
  onTogglePlaylist: () => void;
  onToggleFullscreen: () => void;
  onChromeEnter: () => void;
  onChromeLeave: () => void;
  chromeVisible: boolean;
}

export default function PlayerControls({
  state,
  position,
  duration,
  switching,
  hasPrevious,
  hasNext,
  activeMenu,
  playlistOpen,
  onSeek,
  onPreview,
  onTogglePlay,
  onPrevious,
  onNext,
  onSetVolume,
  onToggleMute,
  onToggleMenu,
  onTogglePlaylist,
  onToggleFullscreen,
  onChromeEnter,
  onChromeLeave,
  chromeVisible,
}: Props) {
  const paused = state ? state.paused || state.status === 'paused' : true;
  const ended = state?.status === 'ended';
  const playDisabled = !state || switching || state.status === 'idle';
  const stepDisabled = switching || !state || state.status === 'idle';
  const canSeek = state?.status === 'playing' || state?.status === 'paused';
  const subtitleActive = state?.subtitleTrackId !== null && state?.subtitleTrackId !== undefined;
  const fullscreen = state?.fullscreen ?? false;

  let playIcon;
  let playLabel: string;
  if (ended) {
    playIcon = <RotateCcw className="h-5 w-5" />;
    playLabel = '重播本集';
  } else if (paused) {
    playIcon = <Play className="ml-0.5 h-5 w-5 fill-current" />;
    playLabel = '播放';
  } else {
    playIcon = <Pause className="h-5 w-5 fill-current" />;
    playLabel = '暂停';
  }

  return (
    <div
      className={`absolute inset-x-0 bottom-0 z-40 bg-gradient-to-t from-[color-mix(in_oklch,var(--bg-void)_94%,transparent)] via-[color-mix(in_oklch,var(--bg-void)_58%,transparent)] to-transparent px-[clamp(16px,3.2vw,56px)] pt-20 pb-[clamp(16px,2.4vh,34px)] transition-opacity duration-300 ${
        chromeVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
      }`}
      onPointerEnter={onChromeEnter}
      onPointerLeave={onChromeLeave}
    >
      <div className="relative mx-auto flex w-full max-w-none flex-col gap-1">
        {/* 斜切控制条底板：用独立背景层实现，避免 clip-path 裁掉进度条悬浮提示 */}
        <div
          aria-hidden="true"
          className="clip-chamfer-md pointer-events-none absolute -inset-x-3 -inset-y-2 bg-[var(--border-subtle)] p-[1.5px]"
        >
          <div className="h-full w-full clip-chamfer-md bg-[color-mix(in_oklch,var(--bg-panel)_88%,transparent)]" />
        </div>

        <div className="relative flex flex-col gap-1">
          <ProgressBar
            position={position}
            duration={duration}
            disabled={!canSeek}
            onSeek={onSeek}
            onPreview={onPreview}
          />

          <div className="flex items-center justify-between gap-3 2xl:gap-4">
            {/* 左侧：传输控制 + 时间 */}
            <div className="flex min-w-0 items-center gap-1 sm:gap-1.5">
              <PlayerIconButton
                label="上一集"
                size="sm"
                onClick={onPrevious}
                disabled={!hasPrevious || stepDisabled}
              >
                <SkipBack className="h-[18px] w-[18px] fill-current" />
              </PlayerIconButton>

              <button
                type="button"
                onClick={onTogglePlay}
                disabled={playDisabled}
                aria-label={playLabel}
                title={playLabel}
                className="clip-chamfer-sm inline-flex h-12 w-12 shrink-0 items-center justify-center bg-[var(--accent-primary)] text-[var(--text-on-primary)] shadow-[var(--shadow-float)] transition hover:brightness-110 active:translate-y-px focus-visible:ring-2 focus-visible:ring-[var(--accent-secondary)] focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
              >
                {playIcon}
              </button>

              <PlayerIconButton
                label="下一集"
                size="sm"
                onClick={onNext}
                disabled={!hasNext || stepDisabled}
              >
                <SkipForward className="h-[18px] w-[18px] fill-current" />
              </PlayerIconButton>

              <div className="font-mono-tech ml-1.5 flex items-baseline gap-1.5 text-xs tabular-nums sm:ml-2.5">
                <span className="font-bold text-[var(--text-primary)]">
                  {formatDuration(position)}
                </span>
                <span className="text-[var(--text-muted)] opacity-60">/</span>
                <span className="text-[var(--text-muted)]">
                  {duration > 0 ? formatDuration(duration) : '--:--'}
                </span>
              </div>
            </div>

            {/* 右侧：音量、倍速、字幕、音轨、设置、列表、全屏 */}
            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
              <VolumeControl
                volume={state?.volume ?? 100}
                muted={state?.muted ?? false}
                onVolume={onSetVolume}
                onToggleMute={onToggleMute}
              />

              <button
                type="button"
                onClick={() => onToggleMenu('speed')}
                aria-label="播放倍速"
                title="播放倍速"
                aria-pressed={activeMenu === 'speed'}
                className={`clip-chamfer-sm inline-flex h-10 min-w-14 items-center justify-center border px-3 transition duration-150 focus-visible:ring-2 focus-visible:ring-[var(--accent-secondary)] focus-visible:outline-none ${
                  activeMenu === 'speed'
                    ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
                    : 'border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-panel)_82%,transparent)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <span className="font-mono-tech text-xs font-bold">
                  {formatSpeed(state?.speed ?? 1)}
                </span>
              </button>

              <div className="mx-0.5 hidden h-5 w-px bg-[var(--border-subtle)] sm:block" />

              <PlayerIconButton
                label="字幕"
                active={activeMenu === 'subtitle'}
                indicator={subtitleActive}
                onClick={() => onToggleMenu('subtitle')}
              >
                <Captions className="h-[19px] w-[19px]" />
              </PlayerIconButton>

              <PlayerIconButton
                label="音轨"
                active={activeMenu === 'audio'}
                onClick={() => onToggleMenu('audio')}
              >
                <AudioLines className="h-[19px] w-[19px]" />
              </PlayerIconButton>

              <PlayerIconButton
                label="播放设置"
                active={activeMenu === 'settings'}
                onClick={() => onToggleMenu('settings')}
              >
                <Settings2 className="h-[19px] w-[19px]" />
              </PlayerIconButton>

              <PlayerIconButton
                label={playlistOpen ? '收起播放列表' : '播放列表'}
                active={playlistOpen}
                onClick={onTogglePlaylist}
              >
                <ListVideo className="h-[19px] w-[19px]" />
              </PlayerIconButton>

              <PlayerIconButton
                label={fullscreen ? '退出全屏' : '全屏'}
                onClick={onToggleFullscreen}
              >
                {fullscreen ? (
                  <Minimize className="h-[19px] w-[19px]" />
                ) : (
                  <Maximize className="h-[19px] w-[19px]" />
                )}
              </PlayerIconButton>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
