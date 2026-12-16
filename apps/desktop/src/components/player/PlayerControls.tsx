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

  const menuButtonClass = (active: boolean) =>
    `inline-flex h-10 items-center justify-center rounded-full px-3 transition duration-150 focus-visible:ring-2 focus-visible:ring-white/80 focus-visible:outline-none ${
      active ? 'bg-white/16 text-white' : 'text-white/75 hover:bg-white/12 hover:text-white'
    }`;

  return (
    <div
      className={`absolute inset-x-0 bottom-0 z-40 bg-gradient-to-t from-black/95 via-black/65 to-transparent px-4 pt-20 pb-4 transition-opacity duration-300 sm:px-6 sm:pb-5 ${
        chromeVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
      }`}
      onPointerEnter={onChromeEnter}
      onPointerLeave={onChromeLeave}
    >
      <div className="mx-auto flex max-w-[1720px] flex-col gap-1">
        <ProgressBar
          position={position}
          duration={duration}
          disabled={!canSeek}
          onSeek={onSeek}
          onPreview={onPreview}
        />

        <div className="flex items-center justify-between gap-3">
          {/* 左侧：传输控制 + 时间 */}
          <div className="flex min-w-0 items-center gap-1 sm:gap-2">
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
              className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-[var(--accent-primary)] text-[var(--text-on-primary)] shadow-[0_10px_28px_color-mix(in_oklch,var(--accent-primary)_35%,transparent)] transition hover:brightness-110 active:scale-95 focus-visible:ring-2 focus-visible:ring-white/85 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40"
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
              <span className="font-bold text-white">{formatDuration(position)}</span>
              <span className="text-white/30">/</span>
              <span className="text-white/55">
                {duration > 0 ? formatDuration(duration) : '--:--'}
              </span>
            </div>
          </div>

          {/* 右侧：音量、倍速、字幕、音轨、设置、列表、全屏 */}
          <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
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
              className={`${menuButtonClass(activeMenu === 'speed')} min-w-14`}
            >
              <span className="font-mono-tech text-xs font-bold">
                {formatSpeed(state?.speed ?? 1)}
              </span>
            </button>

            <div className="mx-0.5 hidden h-5 w-px bg-white/15 sm:block" />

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

            <PlayerIconButton label={fullscreen ? '退出全屏' : '全屏'} onClick={onToggleFullscreen}>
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
  );
}
