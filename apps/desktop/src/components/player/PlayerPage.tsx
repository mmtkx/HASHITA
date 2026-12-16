import { ChevronLeft } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getItem, listProgress, type ItemDetail } from '../../api';
import { readAutoNext, writeAutoNext } from '../../playerPrefs';
import AudioTrackPanel from './AudioTrackPanel';
import PlayerControls, { type PlayerMenu } from './PlayerControls';
import { PlayerIconButton } from './PlayerPrimitives';
import PlayerSettings from './PlayerSettings';
import PlaylistPanel from './PlaylistPanel';
import SpeedSelector from './SpeedSelector';
import SubtitlePanel from './SubtitlePanel';
import VideoSurface from './VideoSurface';
import { buildPlaylist, fileNameFromPath, type PlaylistEntry } from './labels';
import { usePlayerState, type PlaybackFinishedInfo } from './usePlayerState';

type ActivePanel = PlayerMenu | 'playlist' | null;

interface Props {
  itemId: string;
  onClose: () => void;
}

const CHROME_HIDE_MS = 3000;
const NOTICE_MS = 3600;

const POPOVER_CLASS =
  'absolute right-4 bottom-[108px] z-50 w-[360px] max-w-[calc(100vw-32px)] max-h-[min(62vh,520px)] sm:right-6';

export default function PlayerPage({ itemId, onClose }: Props) {
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [watched, setWatched] = useState<Map<number, number>>(new Map());
  const [filesLoading, setFilesLoading] = useState(true);
  const [activePanel, setActivePanel] = useState<ActivePanel>(null);
  const [autoNext, setAutoNext] = useState(() => readAutoNext());
  const [notice, setNotice] = useState<string | null>(null);
  const [previewPosition, setPreviewPosition] = useState<number | null>(null);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [hoveringChrome, setHoveringChrome] = useState(false);

  const noticeTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const finishedRef = useRef<(info: PlaybackFinishedInfo) => void>(() => undefined);
  const playlistRef = useRef<PlaylistEntry[]>([]);
  const autoNextRef = useRef(autoNext);

  const lastFinishedRef = useRef<{ itemId: string; episode: number; at: number } | null>(null);

  const flashNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, NOTICE_MS);
  }, []);

  const handleFinished = useCallback((info: PlaybackFinishedInfo) => {
    finishedRef.current(info);
  }, []);

  const player = usePlayerState({ itemId, onPlaybackFinished: handleFinished });
  const { openNext, shutdown } = player;

  const refreshWatched = useCallback(() => {
    listProgress(itemId)
      .then((rows) => {
        setWatched(
          new Map(
            rows
              .filter((row) => row.watchedSeconds > 0)
              .map((row) => [row.episode, row.watchedSeconds] as const),
          ),
        );
      })
      .catch(() => undefined);
  }, [itemId]);

  // 剧集列表与已看进度只加载一次；播放状态全部由事件驱动。
  useEffect(() => {
    let cancelled = false;
    setFilesLoading(true);
    Promise.all([getItem(itemId), listProgress(itemId).catch(() => [])])
      .then(([data, rows]) => {
        if (cancelled) return;
        setDetail(data);
        setWatched(
          new Map(
            rows
              .filter((row) => row.watchedSeconds > 0)
              .map((row) => [row.episode, row.watchedSeconds] as const),
          ),
        );
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          flashNotice(`读取剧集列表失败：${err instanceof Error ? err.message : String(err)}`);
        }
      })
      .finally(() => {
        if (!cancelled) setFilesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [itemId, flashNotice]);

  useEffect(() => {
    writeAutoNext(autoNext);
    autoNextRef.current = autoNext;
  }, [autoNext]);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    };
  }, []);

  const playlist = useMemo(() => buildPlaylist(detail?.files ?? []), [detail]);
  useEffect(() => {
    playlistRef.current = playlist;
  }, [playlist]);

  const state = player.state;
  const status = state?.status ?? 'idle';
  const currentFileName = state?.fileName ?? null;
  const currentEpisode = state?.episode ?? null;

  const currentIndex = useMemo(() => {
    if (playlist.length === 0) return -1;
    if (currentFileName) {
      const byName = playlist.findIndex((entry) => entry.file.name === currentFileName);
      if (byName >= 0) return byName;
    }
    if (currentEpisode !== null) {
      const byEpisode = playlist.findIndex((entry) => entry.episode === currentEpisode);
      if (byEpisode >= 0) return byEpisode;
    }
    return -1;
  }, [playlist, currentFileName, currentEpisode]);

  const currentEntry = currentIndex >= 0 ? playlist[currentIndex] : undefined;
  const hasPrevious = currentIndex > 0;
  const hasNext = currentIndex >= 0 && currentIndex < playlist.length - 1;
  const title = detail?.item.title ?? '';
  const displayPosition = previewPosition ?? player.position;
  const live = status === 'playing' || status === 'paused' || status === 'ended';
  const playingNow = status === 'playing' || status === 'opening';
  const stageError =
    player.fatalError ??
    (status === 'idle' && !player.switching && player.actionError ? player.actionError : null);
  const loading =
    !player.ready ||
    player.switching ||
    status === 'opening' ||
    (status === 'idle' && stageError === null);
  const ended = status === 'ended' && stageError === null;

  // 播放中由统一播放结束事件驱动自动连播；下一集由 HASHITA 条目解析结果决定（后端 player_next）。
  finishedRef.current = (info) => {
    if (info.reason !== 'eof') return;
    const now = Date.now();
    const last = lastFinishedRef.current;
    if (
      last &&
      last.itemId === info.itemId &&
      last.episode === info.episode &&
      now - last.at < 2000
    ) {
      return; // 同一集重复结束事件不重复触发下一集
    }
    lastFinishedRef.current = { itemId: info.itemId, episode: info.episode, at: now };
    refreshWatched();
    if (!autoNextRef.current) {
      flashNotice('本集播放结束');
      return;
    }
    void openNext(info.episode).then((result) => {
      if (result === 'opened') flashNotice('自动播放下一集');
      else if (result === 'end') flashNotice('已经是最后一集');
    });
  };

  // 原生视频层透明时需要整页背景透明，视频才透得上来。
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('player-live', live);
    return () => root.classList.remove('player-live');
  }, [live]);

  // 控件自动隐藏：播放中 3 秒无操作淡出；暂停、面板打开或指针停在控件上时保持可见。
  useEffect(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    setChromeVisible(true);
    if (!playingNow || activePanel !== null || hoveringChrome) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setChromeVisible(false);
    }, CHROME_HIDE_MS);
    return () => {
      if (hideTimerRef.current !== null) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };
  }, [playingNow, activePanel, hoveringChrome]);

  function handlePointerMove() {
    if (!playingNow) {
      setChromeVisible(true);
      return;
    }
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (!chromeVisible) setChromeVisible(true);
    if (activePanel === null && !hoveringChrome) {
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        setChromeVisible(false);
      }, CHROME_HIDE_MS);
    }
  }

  const handleClose = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    await shutdown();
    onClose();
  }, [shutdown, onClose]);

  const handleSelectEntry = useCallback(
    (entry: PlaylistEntry) => {
      if (entry.file.name === (player.state?.fileName ?? null)) return;
      setActivePanel(null);
      void player.openFile(entry.file.name);
    },
    [player],
  );

  const handleTogglePlay = useCallback(() => {
    if (activePanel !== null) {
      setActivePanel(null);
      return;
    }
    const targetStatus = player.state?.status ?? 'idle';
    if (targetStatus === 'ended' || targetStatus === 'error') {
      const target = player.state?.fileName ?? playlistRef.current[0]?.file.name;
      if (target) void player.openFile(target);
      return;
    }
    void player.togglePlay();
  }, [activePanel, player]);

  const handleReplay = useCallback(() => {
    const target = player.state?.fileName ?? playlistRef.current[0]?.file.name;
    if (target) void player.openFile(target);
  }, [player]);

  const handlePrevious = useCallback(() => {
    const entries = playlistRef.current;
    if (currentIndex > 0) void player.openFile(entries[currentIndex - 1].file.name);
  }, [currentIndex, player]);

  const handleNext = useCallback(() => {
    const entries = playlistRef.current;
    if (currentIndex >= 0 && currentIndex < entries.length - 1) {
      void player.openFile(entries[currentIndex + 1].file.name);
    }
  }, [currentIndex, player]);

  const handleToggleMenu = useCallback((menu: PlayerMenu) => {
    setActivePanel((current) => (current === menu ? null : menu));
  }, []);

  const handleTogglePlaylist = useCallback(() => {
    setActivePanel((current) => (current === 'playlist' ? null : 'playlist'));
  }, []);

  const handleToggleFullscreen = useCallback(() => {
    const target = !(player.state?.fullscreen ?? false);
    void player.setFullscreen(target);
  }, [player]);

  const handleToggleAutoNext = useCallback((checked: boolean) => {
    setAutoNext(checked);
  }, []);

  const handleSelectSubtitle = useCallback(
    (trackId: number | null) => {
      void player.selectTrack('subtitle', trackId);
    },
    [player],
  );

  const handleSelectAudio = useCallback(
    (trackId: number | null) => {
      void player.selectTrack('audio', trackId);
    },
    [player],
  );

  const handleAddSubtitle = useCallback(
    async (path: string) => {
      await player.addSubtitleFile(path);
    },
    [player],
  );

  const handleSpeedSelect = useCallback(
    (speed: number) => {
      setActivePanel(null);
      void player.setSpeed(speed);
    },
    [player],
  );

  // 键盘快捷键；通过 ref 读最新闭包，避免 200ms 时间事件反复重绑监听。
  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keyHandlerRef.current = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (target) {
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
        return;
      }
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    switch (event.code) {
      case 'Space':
      case 'KeyK':
        event.preventDefault();
        if (!event.repeat) handleTogglePlay();
        break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        if (status === 'idle') return;
        event.preventDefault();
        const step = (event.shiftKey ? 30 : 5) * (event.code === 'ArrowLeft' ? -1 : 1);
        const max = player.duration;
        const targetTime =
          max > 0
            ? Math.min(Math.max(displayPosition + step, 0), max)
            : Math.max(displayPosition + step, 0);
        void player.seek(targetTime);
        break;
      }
      case 'ArrowUp':
      case 'ArrowDown': {
        if (status === 'idle') return;
        event.preventDefault();
        const base = player.state?.volume ?? 100;
        player.setVolume(Math.min(100, Math.max(0, base + (event.code === 'ArrowUp' ? 5 : -5))));
        break;
      }
      case 'KeyM':
        if (!event.repeat) player.toggleMute();
        break;
      case 'KeyF':
        if (!event.repeat) handleToggleFullscreen();
        break;
      case 'Escape':
        if (activePanel !== null) {
          setActivePanel(null);
        } else if (player.state?.fullscreen) {
          void player.setFullscreen(false);
        } else {
          void handleClose();
        }
        break;
      default:
        break;
    }
  };

  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyHandlerRef.current(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const toast = notice ?? player.actionError;
  const chromeShown = chromeVisible;
  const headerInteractive = chromeShown ? 'opacity-100' : 'pointer-events-none opacity-0';
  const cursorHidden = playingNow && !chromeShown && activePanel === null;

  return (
    <div
      data-player-root
      data-player-live={live ? 'true' : 'false'}
      className={`fixed inset-0 z-[70] overflow-hidden text-white select-none ${
        cursorHidden ? 'cursor-none' : ''
      }`}
      onPointerMove={handlePointerMove}
    >
      <VideoSurface
        live={live}
        status={status}
        loading={loading}
        error={stageError}
        ended={ended}
        paused={state?.paused ?? false}
        hasNext={hasNext}
        hasPrevious={hasPrevious}
        fileName={currentFileName}
        episodeLabel={currentEntry?.label ?? null}
        onTogglePlay={handleTogglePlay}
        onToggleFullscreen={handleToggleFullscreen}
        onReplay={handleReplay}
        onRetry={handleReplay}
        onNext={handleNext}
        onPrevious={handlePrevious}
        onClose={() => void handleClose()}
      />

      {/* 顶栏：返回、作品与当前集信息 */}
      <header
        className={`absolute inset-x-0 top-0 z-40 flex items-start gap-4 bg-gradient-to-b from-black/85 via-black/40 to-transparent px-4 pt-4 pb-16 transition-opacity duration-300 sm:px-6 sm:pt-5 ${headerInteractive}`}
        onPointerEnter={() => setHoveringChrome(true)}
        onPointerLeave={() => setHoveringChrome(false)}
      >
        <PlayerIconButton
          label={state?.fullscreen ? '退出全屏并返回详情' : '返回详情'}
          tone="glass"
          onClick={() => void handleClose()}
        >
          <ChevronLeft className="h-5 w-5" />
        </PlayerIconButton>

        <div className="min-w-0">
          <div className="font-mono-tech flex items-center gap-2 text-[10px] font-bold tracking-[0.2em] text-white/55 uppercase">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-primary)]" />
            NOW PLAYING // 内嵌播放器
          </div>
          <h1
            className="font-display mt-0.5 max-w-[46vw] truncate text-base font-extrabold tracking-wide text-white drop-shadow sm:text-lg"
            title={title}
          >
            {title || '正在播放'}
          </h1>
          <div className="mt-0.5 flex items-center gap-2 truncate text-[11px] text-white/55">
            {currentEntry && <span className="font-bold text-white/80">{currentEntry.label}</span>}
            {currentEntry && currentFileName && <span className="text-white/25">·</span>}
            <span className="truncate">
              {currentFileName ? fileNameFromPath(currentFileName) : ' '}
            </span>
          </div>
        </div>

        {/* 顶栏空白可拖动无边框窗口 */}
        <div data-tauri-drag-region className="min-w-6 flex-1 self-stretch" />

        <div className="flex shrink-0 items-center gap-2">
          {autoNext && (
            <span className="clip-chamfer-sm hidden items-center gap-1.5 border border-white/10 bg-black/30 px-2.5 py-1 font-mono-tech text-[10px] font-bold tracking-wider text-white/60 backdrop-blur-md lg:inline-flex">
              自动连播
            </span>
          )}
          {state?.hwdec && state.hwdec !== 'no' && (
            <span className="clip-chamfer-sm hidden items-center gap-1.5 border border-white/10 bg-black/30 px-2.5 py-1 font-mono-tech text-[10px] font-bold tracking-wider text-white/60 backdrop-blur-md md:inline-flex">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--ok)]" />
              {state.hwdec.toUpperCase()}
            </span>
          )}
        </div>
      </header>

      {/* 轻量提示 */}
      {toast && !stageError && (
        <div className="pointer-events-none absolute top-24 left-1/2 z-50 -translate-x-1/2 px-4">
          <div className="player-fade-in clip-chamfer-sm border border-white/15 bg-black/80 px-4 py-2 text-xs font-bold text-white shadow-xl backdrop-blur-md">
            {toast}
          </div>
        </div>
      )}

      {/* 浮层菜单的点击空白关闭层；位于上下控制栏之下，避免挡住控件 */}
      {activePanel !== null && activePanel !== 'playlist' && (
        <div
          className="absolute inset-0 z-30"
          aria-hidden="true"
          onClick={() => setActivePanel(null)}
        />
      )}

      {activePanel === 'subtitle' && (
        <SubtitlePanel
          className={POPOVER_CLASS}
          tracks={player.tracks}
          selectedId={state?.subtitleTrackId ?? null}
          disabled={!state}
          onSelect={handleSelectSubtitle}
          onAddSubtitle={handleAddSubtitle}
          onClose={() => setActivePanel(null)}
        />
      )}

      {activePanel === 'audio' && (
        <AudioTrackPanel
          className={POPOVER_CLASS}
          tracks={player.tracks}
          selectedId={state?.audioTrackId ?? null}
          disabled={!state}
          onSelect={handleSelectAudio}
          onClose={() => setActivePanel(null)}
        />
      )}

      {activePanel === 'speed' && (
        <SpeedSelector
          className={`${POPOVER_CLASS} w-[300px]`}
          speed={state?.speed ?? 1}
          onSelect={handleSpeedSelect}
          onClose={() => setActivePanel(null)}
        />
      )}

      {activePanel === 'settings' && (
        <PlayerSettings
          className={`${POPOVER_CLASS} w-[380px]`}
          state={state}
          fileName={currentFileName}
          autoNext={autoNext}
          onToggleAutoNext={handleToggleAutoNext}
          onClose={() => setActivePanel(null)}
        />
      )}

      {activePanel === 'playlist' && (
        <PlaylistPanel
          className="absolute top-3 right-3 bottom-[104px] z-50 w-[360px] max-w-[86vw]"
          title={title}
          entries={playlist}
          currentFileName={currentFileName}
          currentEpisode={currentEpisode}
          watchedByEpisode={watched}
          loading={filesLoading}
          autoNext={autoNext}
          onSelect={handleSelectEntry}
          onClose={() => setActivePanel(null)}
        />
      )}

      <PlayerControls
        state={state}
        position={displayPosition}
        duration={player.duration}
        switching={player.switching}
        hasPrevious={hasPrevious}
        hasNext={hasNext}
        activeMenu={
          activePanel === 'subtitle' ||
          activePanel === 'audio' ||
          activePanel === 'speed' ||
          activePanel === 'settings'
            ? activePanel
            : null
        }
        playlistOpen={activePanel === 'playlist'}
        onSeek={(seconds) => void player.seek(seconds)}
        onPreview={setPreviewPosition}
        onTogglePlay={handleTogglePlay}
        onPrevious={handlePrevious}
        onNext={handleNext}
        onSetVolume={player.setVolume}
        onToggleMute={player.toggleMute}
        onToggleMenu={handleToggleMenu}
        onTogglePlaylist={handleTogglePlaylist}
        onToggleFullscreen={handleToggleFullscreen}
        onChromeEnter={() => setHoveringChrome(true)}
        onChromeLeave={() => setHoveringChrome(false)}
        chromeVisible={chromeShown}
      />
    </div>
  );
}
