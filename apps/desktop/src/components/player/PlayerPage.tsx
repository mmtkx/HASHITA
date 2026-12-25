import { getCurrentWindow } from '@tauri-apps/api/window';
import { ChevronLeft, Maximize, Minimize, Minus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import {
  getItem,
  getPlayerSettings,
  setItemAutoNext,
  listSystemFonts,
  playerGetStats,
  playerSetAspectLock,
  savePlayerSettings,
  type ItemDetail,
  type PlayerSettings,
  type PlayerStats,
} from '../../api';
import { SHORTCUTS_UPDATED_EVENT, actionFromEvent, loadShortcuts } from '../../playerShortcuts';
import AudioTrackPanel from './AudioTrackPanel';
import PlayerControls, { type PlayerMenu } from './PlayerControls';
import { PlayerIconButton } from './PlayerPrimitives';
import PlayerContextMenu from './PlayerContextMenu';
import PlayerSettingsCenter, { type TabKey } from './PlayerSettingsCenter';
import PlaylistPanel from './PlaylistPanel';
import SpeedSelector from './SpeedSelector';
import SubtitlePanel from './SubtitlePanel';
import VideoSurface from './VideoSurface';
import {
  buildPlaylist,
  chapterIndexAt,
  fileNameFromPath,
  formatOsdChapterTime,
  formatOsdClock,
  formatSpeed,
  type PlaylistEntry,
} from './labels';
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
  const [filesLoading, setFilesLoading] = useState(true);
  const [activePanel, setActivePanel] = useState<ActivePanel>(null);
  const [autoNext, setAutoNext] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [previewPosition, setPreviewPosition] = useState<number | null>(null);
  const [chromeVisible, setChromeVisible] = useState(true);
  const [hoveringChrome, setHoveringChrome] = useState(false);
  const [showPerfMonitor, setShowPerfMonitor] = useState(false);
  const [perfStats, setPerfStats] = useState<PlayerStats | null>(null);
  const [playerSettings, setPlayerSettings] = useState<PlayerSettings | null>(null);
  const [videoAspect, setVideoAspect] = useState<number | null>(null);
  const [settingsInitialTab, setSettingsInitialTab] = useState<TabKey>('video');
  const [systemFonts, setSystemFonts] = useState<string[]>([]);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [osd, setOsd] = useState<string[] | null>(null);

  const noticeTimerRef = useRef<number | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const osdTimerRef = useRef<number | null>(null);
  const closingRef = useRef(false);
  const stageDragRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const stagePointerDownRef = useRef(false);
  const suppressStageClickRef = useRef(false);
  const finishedRef = useRef<(info: PlaybackFinishedInfo) => void>(() => undefined);
  const playlistRef = useRef<PlaylistEntry[]>([]);
  const autoNextRef = useRef(autoNext);
  const pausedRef = useRef(false);

  const lastFinishedRef = useRef<{ itemId: string; episode: number; at: number } | null>(null);
  const playerSettingsRef = useRef<PlayerSettings | null>(null);
  const settingsQueueRef = useRef<Promise<void>>(Promise.resolve());
  const shortcutsRef = useRef(loadShortcuts());

  const flashNotice = useCallback((text: string) => {
    setNotice(text);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, NOTICE_MS);
  }, []);

  // 左上角 PotPlayer 风格透明底 OSD：快捷键反馈 / 暂停信息 / 窗口尺寸。
  const showOsd = useCallback((lines: string[], duration = 2600) => {
    if (lines.length === 0) return;
    setOsd(lines);
    if (osdTimerRef.current !== null) window.clearTimeout(osdTimerRef.current);
    osdTimerRef.current = window.setTimeout(() => {
      osdTimerRef.current = null;
      setOsd(null);
    }, duration);
  }, []);

  // 右键菜单 / 设置中心共用的设置保存：乐观更新 + 串行落库，失败时回读后端配置。
  const applyPlayerSettings = useCallback(
    (updater: (prev: PlayerSettings) => PlayerSettings) => {
      const prev = playerSettingsRef.current;
      if (!prev) return;
      const next = updater(prev);
      playerSettingsRef.current = next;
      setPlayerSettings(next);
      setShowPerfMonitor(next.showPerfMonitor);
      settingsQueueRef.current = settingsQueueRef.current.then(async () => {
        try {
          const result = await savePlayerSettings(next);
          if (playerSettingsRef.current === next) {
            playerSettingsRef.current = result.settings;
            setPlayerSettings(result.settings);
            setShowPerfMonitor(result.settings.showPerfMonitor);
          }
          if (result.hints.length > 0) flashNotice(result.hints.join('；'));
        } catch (err) {
          if (playerSettingsRef.current === next) {
            flashNotice(`保存设置失败：${err instanceof Error ? err.message : String(err)}`);
            try {
              const fresh = await getPlayerSettings();
              playerSettingsRef.current = fresh;
              setPlayerSettings(fresh);
              setShowPerfMonitor(fresh.showPerfMonitor);
            } catch {
              // 回读失败时保留乐观值，等待下次打开设置中心时刷新
            }
          }
        }
      });
    },
    [flashNotice],
  );

  const handleFinished = useCallback((info: PlaybackFinishedInfo) => {
    finishedRef.current(info);
  }, []);

  const player = usePlayerState({ itemId, onPlaybackFinished: handleFinished });
  const { openNext, shutdown } = player;

  // 剧集列表只加载一次；播放状态全部由事件驱动。
  useEffect(() => {
    let cancelled = false;
    setFilesLoading(true);
    getItem(itemId)
      .then((data) => {
        if (cancelled) return;
        setDetail(data);
        setAutoNext(data.item.autoNext);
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
    autoNextRef.current = autoNext;
  }, [autoNext]);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      if (osdTimerRef.current !== null) window.clearTimeout(osdTimerRef.current);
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

  // 暂停瞬间在左上角 OSD 展示文件序号、进度百分比与当前章节（类似 PotPlayer）。
  useEffect(() => {
    const pausedNow = status === 'paused' && !loading;
    const wasPaused = pausedRef.current;
    pausedRef.current = pausedNow;
    if (!pausedNow || wasPaused) return;
    const lines: string[] = [];
    if (currentFileName) {
      const total = playlist.length > 0 ? playlist.length : 1;
      const index = currentIndex >= 0 ? currentIndex : 0;
      lines.push(`[${index + 1}/${total}] ${fileNameFromPath(currentFileName)}`);
    }
    const dur = player.duration;
    const pos = player.position;
    if (dur > 0) {
      const pct = Math.floor(Math.min(1, Math.max(0, pos / dur)) * 100);
      lines.push(`${formatOsdClock(pos)}/${formatOsdClock(dur)}(${pct}%)`);
    } else if (pos > 0) {
      lines.push(formatOsdClock(pos));
    }
    const chapters = player.chapters;
    if (chapters.length > 0) {
      const chapterIndex = chapterIndexAt(chapters, pos);
      if (chapterIndex >= 0) {
        const chapter = chapters[chapterIndex];
        lines.push(`${chapter.title} [${formatOsdChapterTime(chapter.timeSeconds)}]`);
      }
    }
    if (lines.length > 0) showOsd(lines, 3600);
  }, [
    status,
    loading,
    currentFileName,
    currentIndex,
    playlist.length,
    player.duration,
    player.position,
    player.chapters,
    showOsd,
  ]);

  // 窗口缩放时实时显示当前窗口尺寸（拖动结束 1.4 秒后淡出）。
  useEffect(() => {
    const handleResize = () => {
      const dpr = window.devicePixelRatio || 1;
      const physicalW = Math.round(window.innerWidth * dpr);
      const physicalH = Math.round(window.innerHeight * dpr);
      const lines = [`窗口尺寸 ${physicalW} × ${physicalH}`];
      if (Math.abs(dpr - 1) > 0.01) {
        lines.push(
          `逻辑尺寸 ${window.innerWidth} × ${window.innerHeight}（缩放 ${Math.round(dpr * 100)}%）`,
        );
      }
      showOsd(lines, 1400);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [showOsd]);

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
    if (!playingNow || activePanel !== null || contextMenu !== null || hoveringChrome) return;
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
  }, [playingNow, activePanel, contextMenu, hoveringChrome]);

  function armChromeHideTimer() {
    if (!playingNow || activePanel !== null || contextMenu !== null || hoveringChrome) return;
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setChromeVisible(false);
    }, CHROME_HIDE_MS);
  }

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
    armChromeHideTimer();
  }

  // 在视频画面空白处或（全屏时的）顶栏空白处按住拖动超过阈值 -> 拖动整个窗口；
  // 全屏时先退出全屏恢复进入前的窗口尺寸并同步状态，再尝试继续拖动。
  function handleRootPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    suppressStageClickRef.current = false;
    stagePointerDownRef.current = false;
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const inStage = Boolean(target.closest('[data-player-stage]'));
    const inHeaderDrag = Boolean(state?.fullscreen && target.closest('[data-player-header]'));
    if (!inStage && !inHeaderDrag) return;
    if (
      target.closest(
        'button, a, input, select, textarea, label, [role="dialog"], [data-player-controls]',
      )
    ) {
      return;
    }
    stagePointerDownRef.current = true;
    stageDragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
  }

  function handleRootPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    handlePointerMove();
    const drag = stageDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (dx * dx + dy * dy < 36) return;
    stageDragRef.current = null;
    suppressStageClickRef.current = true;
    if (player.state?.fullscreen) {
      showOsd(['退出全屏'], 1600);
      void player.setFullscreen(false).then(() => {
        if (!suppressStageClickRef.current || !stagePointerDownRef.current) return;
        void getCurrentWindow()
          .startDragging()
          .catch(() => {
            suppressStageClickRef.current = false;
          });
      });
      return;
    }
    void getCurrentWindow()
      .startDragging()
      .catch(() => {
        suppressStageClickRef.current = false;
      });
  }

  function handleRootPointerEnd() {
    stagePointerDownRef.current = false;
    stageDragRef.current = null;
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
    setContextMenu(null);
    if (menu === 'settings') setSettingsInitialTab('video');
    setActivePanel((current) => (current === menu ? null : menu));
  }, []);

  const handleTogglePlaylist = useCallback(() => {
    setContextMenu(null);
    setActivePanel((current) => (current === 'playlist' ? null : 'playlist'));
  }, []);

  const handleToggleFullscreen = useCallback(() => {
    const target = !(player.state?.fullscreen ?? false);
    void player.setFullscreen(target);
    showOsd([target ? '进入全屏' : '退出全屏'], 1600);
  }, [player, showOsd]);

  const handleMinimize = useCallback(() => {
    void getCurrentWindow()
      .minimize()
      .catch(() => undefined);
  }, []);

  const handleToggleAutoNext = useCallback(
    (checked: boolean) => {
      setAutoNext(checked);
      autoNextRef.current = checked;
      void setItemAutoNext(itemId, checked)
        .then((saved) => {
          setAutoNext(saved);
          autoNextRef.current = saved;
        })
        .catch((err: unknown) => {
          setAutoNext(!checked);
          autoNextRef.current = !checked;
          flashNotice(`保存自动连播失败：${err instanceof Error ? err.message : String(err)}`);
        });
    },
    [flashNotice, itemId],
  );

  const handlePlayerSettingsChange = useCallback((next: PlayerSettings) => {
    playerSettingsRef.current = next;
    setPlayerSettings(next);
    setShowPerfMonitor(next.showPerfMonitor);
  }, []);

  const handleOpenSettingsCenter = useCallback((tab?: TabKey) => {
    setContextMenu(null);
    setSettingsInitialTab(tab ?? 'video');
    setActivePanel('settings');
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

  // 当前集内小数级微调倍速；切换集数/条目时引擎 open 会恢复默认倍速。
  const adjustSpeed = useCallback(
    (delta: number) => {
      const current = player.state?.speed ?? 1;
      const next = Math.min(4, Math.max(0.25, Math.round((current + delta) * 100) / 100));
      if (Math.abs(next - current) < 0.0001) return;
      void player.setSpeed(next);
      showOsd([`倍速 ${formatSpeed(next)}`], 1800);
    },
    [player, showOsd],
  );

  const seekRelative = useCallback(
    (step: number, label: string) => {
      const max = player.duration;
      const targetTime =
        max > 0
          ? Math.min(Math.max(displayPosition + step, 0), max)
          : Math.max(displayPosition + step, 0);
      void player.seek(targetTime);
      const lines = [label];
      if (max > 0) {
        const pct = Math.floor(Math.min(1, Math.max(0, targetTime / max)) * 100);
        lines.push(`${formatOsdClock(targetTime)}/${formatOsdClock(max)}(${pct}%)`);
      } else {
        lines.push(formatOsdClock(targetTime));
      }
      showOsd(lines, 1800);
    },
    [displayPosition, player, showOsd],
  );

  // 键盘快捷键：绑定来自可自定义配置（playerShortcuts），通过 ref 读最新闭包。
  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  keyHandlerRef.current = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (target) {
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
        return;
      }
    }
    if (event.code === 'Escape') {
      event.preventDefault();
      if (contextMenu !== null) {
        setContextMenu(null);
      } else if (activePanel !== null) {
        setActivePanel(null);
      } else if (player.state?.fullscreen) {
        showOsd(['退出全屏'], 1600);
        void player.setFullscreen(false);
      } else {
        void handleClose();
      }
      return;
    }
    if (contextMenu !== null) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const action = actionFromEvent(event, shortcutsRef.current);
    if (!action) {
      // 兼容原有 Shift + 方向键 ±30 秒（组合键未被自定义占用时）。
      if (
        event.shiftKey &&
        status !== 'idle' &&
        (event.code === 'ArrowLeft' || event.code === 'ArrowRight')
      ) {
        event.preventDefault();
        seekRelative(
          (event.code === 'ArrowLeft' ? -1 : 1) * 30,
          event.code === 'ArrowLeft' ? '快退 30 秒' : '快进 30 秒',
        );
      }
      return;
    }

    switch (action) {
      case 'togglePlay': {
        event.preventDefault();
        if (event.repeat) break;
        const previousStatus = player.state?.status ?? 'idle';
        const panelOpen = activePanel !== null;
        handleTogglePlay();
        if (!panelOpen && (previousStatus === 'paused' || previousStatus === 'ended')) {
          showOsd([previousStatus === 'ended' ? '重新播放' : '播放'], 1600);
        }
        break;
      }
      case 'seekBack':
      case 'seekForward': {
        if (status === 'idle') return;
        event.preventDefault();
        seekRelative(
          (action === 'seekBack' ? -1 : 1) * 5,
          action === 'seekBack' ? '快退 5 秒' : '快进 5 秒',
        );
        break;
      }
      case 'volumeUp':
      case 'volumeDown': {
        if (status === 'idle') return;
        event.preventDefault();
        const base = player.state?.volume ?? 100;
        const next = Math.min(100, Math.max(0, base + (action === 'volumeUp' ? 5 : -5)));
        player.setVolume(next);
        showOsd([`音量 ${next}%${player.state?.muted ? '（静音中）' : ''}`], 1600);
        break;
      }
      case 'mute': {
        event.preventDefault();
        if (event.repeat) break;
        const nextMuted = !(player.state?.muted ?? false);
        player.toggleMute();
        showOsd([nextMuted ? '静音' : '取消静音'], 1500);
        break;
      }
      case 'fullscreen':
        event.preventDefault();
        if (!event.repeat) handleToggleFullscreen();
        break;
      case 'speedDown':
        event.preventDefault();
        if (!event.repeat && status !== 'idle') adjustSpeed(-0.1);
        break;
      case 'speedUp':
        event.preventDefault();
        if (!event.repeat && status !== 'idle') adjustSpeed(0.1);
        break;
      case 'toggleChrome': {
        event.preventDefault();
        if (event.repeat) break;
        const nextVisible = !chromeVisible;
        if (hideTimerRef.current !== null) {
          window.clearTimeout(hideTimerRef.current);
          hideTimerRef.current = null;
        }
        setChromeVisible(nextVisible);
        if (nextVisible) armChromeHideTimer();
        showOsd([nextVisible ? '显示播放器界面' : '隐藏播放器界面'], 1500);
        break;
      }
      default:
        break;
    }
  };

  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyHandlerRef.current(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  // 设置中心修改快捷键后同步播放页内存表。
  useEffect(() => {
    const sync = () => {
      shortcutsRef.current = loadShortcuts();
    };
    window.addEventListener(SHORTCUTS_UPDATED_EVENT, sync);
    return () => window.removeEventListener(SHORTCUTS_UPDATED_EVENT, sync);
  }, []);

  // 右键菜单打开时懒加载系统字体，供字幕字体子菜单选择。
  useEffect(() => {
    if (contextMenu === null || systemFonts.length > 0) return;
    let cancelled = false;
    listSystemFonts()
      .then((fonts) => {
        if (!cancelled) setSystemFonts(fonts);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [contextMenu, systemFonts.length]);

  // 性能监控：打开播放器时读取持久化偏好；设置中心变更时同步。
  useEffect(() => {
    let cancelled = false;
    getPlayerSettings()
      .then((data) => {
        if (cancelled) return;
        playerSettingsRef.current = data;
        setPlayerSettings(data);
        setShowPerfMonitor(data.showPerfMonitor);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // 画面填充方式：lock-aspect 需要视频显示宽高比来锁定窗口比例。
  const lockAspectMode = playerSettings?.fillMode === 'lock-aspect';
  const videoLoaded = status === 'playing' || status === 'paused';
  useEffect(() => {
    if (!lockAspectMode || !videoLoaded || !currentFileName) {
      setVideoAspect(null);
      return;
    }
    let cancelled = false;
    let attempts = 0;
    let retryTimer: number | null = null;
    const poll = () => {
      if (cancelled) return;
      attempts += 1;
      playerGetStats()
        .then((stats) => {
          if (cancelled) return;
          const aspect =
            stats.aspect ?? (stats.width && stats.height ? stats.width / stats.height : null);
          if (aspect && aspect > 0.1 && aspect < 10) {
            setVideoAspect(aspect);
            return;
          }
          if (attempts < 12) retryTimer = window.setTimeout(poll, 250);
        })
        .catch(() => {
          if (!cancelled && attempts < 12) retryTimer = window.setTimeout(poll, 250);
        });
    };
    poll();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [lockAspectMode, videoLoaded, currentFileName]);

  useEffect(() => {
    if (!lockAspectMode || videoAspect === null) {
      void playerSetAspectLock(null).catch(() => undefined);
      return;
    }
    void playerSetAspectLock(videoAspect).catch(() => undefined);
    return () => {
      void playerSetAspectLock(null).catch(() => undefined);
    };
  }, [lockAspectMode, videoAspect]);

  useEffect(() => {
    if (!showPerfMonitor || !live) {
      setPerfStats(null);
      return;
    }
    let cancelled = false;
    const refresh = () => {
      playerGetStats()
        .then((stats) => {
          if (!cancelled) setPerfStats(stats);
        })
        .catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [showPerfMonitor, live]);

  const toast = notice ?? player.actionError;
  const chromeShown = chromeVisible;
  const headerInteractive = chromeShown ? 'opacity-100' : 'pointer-events-none opacity-0';
  const cursorHidden = playingNow && !chromeShown && activePanel === null;

  return (
    <div
      data-player-root
      data-player-live={live ? 'true' : 'false'}
      className={`fixed inset-0 z-[70] overflow-hidden text-[var(--text-primary)] select-none ${
        cursorHidden ? 'cursor-none' : ''
      }`}
      onPointerDown={handleRootPointerDown}
      onPointerMove={handleRootPointerMove}
      onPointerUp={handleRootPointerEnd}
      onPointerCancel={handleRootPointerEnd}
      onContextMenu={(event) => {
        if (activePanel !== null) return;
        const target = event.target as HTMLElement | null;
        if (target && target.closest('input, textarea, select')) return;
        event.preventDefault();
        setContextMenu({ x: event.clientX, y: event.clientY });
      }}
      onClickCapture={(event) => {
        if (!suppressStageClickRef.current) return;
        suppressStageClickRef.current = false;
        event.stopPropagation();
      }}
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
        data-player-header
        data-tauri-drag-region={state?.fullscreen ? undefined : ''}
        className={`absolute inset-x-0 top-0 z-40 flex items-start gap-4 px-[clamp(16px,3.2vw,56px)] pt-4 pb-16 transition-opacity duration-300 [text-shadow:0_1px_3px_rgba(0,0,0,0.8)] sm:pt-5 ${headerInteractive}`}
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

        <div className="pointer-events-none min-w-0">
          <div className="font-mono-tech flex items-center gap-1.5 text-[10px] font-bold tracking-[0.2em] text-white/70 uppercase">
            <span className="h-1.5 w-1.5 rotate-45 bg-[var(--accent-primary)]" />
            NOW PLAYING // 内嵌播放器
          </div>
          <h1
            className="font-display mt-0.5 max-w-[46vw] truncate text-base font-extrabold tracking-wide text-white sm:text-lg"
            title={title}
          >
            {title || '正在播放'}
          </h1>
          <div className="mt-0.5 flex items-center gap-2 truncate text-[11px] text-white/70">
            {currentEntry && <span className="font-bold text-white">{currentEntry.label}</span>}
            {currentEntry && currentFileName && <span className="opacity-50">·</span>}
            <span className="truncate">
              {currentFileName ? fileNameFromPath(currentFileName) : ' '}
            </span>
          </div>
        </div>

        {/* 顶栏空白可拖动无边框窗口（全屏时交给自定义拖动先退出全屏） */}
        <div
          data-tauri-drag-region={state?.fullscreen ? undefined : ''}
          className="min-w-6 flex-1 self-stretch"
        />

        <div className="flex shrink-0 items-center gap-2">
          {autoNext && (
            <span className="clip-chamfer-sm font-mono-tech hidden items-center gap-1.5 border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-panel)_82%,transparent)] px-2.5 py-1 text-[10px] font-bold tracking-wider text-[var(--text-muted)] lg:inline-flex">
              自动连播
            </span>
          )}
          {state?.hwdec && state.hwdec !== 'no' && (
            <span className="clip-chamfer-sm font-mono-tech hidden items-center gap-1.5 border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-panel)_82%,transparent)] px-2.5 py-1 text-[10px] font-bold tracking-wider text-[var(--text-muted)] md:inline-flex">
              <span className="h-1.5 w-1.5 rotate-45 bg-[var(--ok)]" />
              {state.hwdec.toUpperCase()}
            </span>
          )}
          <PlayerIconButton label="最小化" tone="glass" onClick={handleMinimize}>
            <Minus className="h-[19px] w-[19px]" />
          </PlayerIconButton>
          <PlayerIconButton
            label={state?.fullscreen ? '退出全屏' : '全屏'}
            tone="glass"
            onClick={handleToggleFullscreen}
          >
            {state?.fullscreen ? (
              <Minimize className="h-[19px] w-[19px]" />
            ) : (
              <Maximize className="h-[19px] w-[19px]" />
            )}
          </PlayerIconButton>
        </div>
      </header>

      {/* 左上角透明底 OSD：快捷键反馈 / 暂停信息 / 窗口尺寸 */}
      {osd && (
        <div
          data-player-osd
          className={`font-mono-tech player-fade-in pointer-events-none absolute z-[60] max-w-[min(72vw,640px)] bg-black/40 px-2.5 py-1.5 text-[12px] leading-[1.5] font-semibold text-[#a9c7ff] [text-shadow:0_1px_2px_rgba(0,0,0,0.95)] ${
            chromeShown ? 'top-[88px] left-[clamp(16px,3.2vw,56px)]' : 'top-3 left-3'
          }`}
        >
          {osd.map((line, index) => (
            <div key={index} className="truncate">
              {line}
            </div>
          ))}
        </div>
      )}

      {/* 性能监控浮层（可在播放器设置中心 → 性能设置里开关） */}
      {showPerfMonitor && live && perfStats && (
        <aside
          className="font-mono-tech pointer-events-none absolute top-24 right-4 z-30 hidden min-w-[190px] px-3 py-2.5 text-[10px] leading-relaxed text-white/90 [text-shadow:0_1px_3px_rgba(0,0,0,0.9)] sm:block"
          aria-label="播放性能监控"
        >
          <div className="mb-1 flex items-center gap-1.5 text-[9px] font-bold tracking-[0.18em] text-white/75 uppercase">
            <span className="h-1.5 w-1.5 rotate-45 bg-[var(--ok)]" />
            PERF // MONITOR
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-white/65">FPS</span>
            <span className="font-bold text-white/95">
              {(() => {
                const fps = perfStats.fps ?? perfStats.containerFps;
                return fps != null ? fps.toFixed(1) : '—';
              })()}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-white/65">分辨率</span>
            <span className="font-bold text-white/95">
              {perfStats.width && perfStats.height ? `${perfStats.width}×${perfStats.height}` : '—'}
              {perfStats.pixelFormat ? ` · ${perfStats.pixelFormat}` : ''}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-white/65">视频编码</span>
            <span className="max-w-[150px] truncate font-bold text-white/95">
              {perfStats.videoCodec ? perfStats.videoCodec.split(' ')[0] : '—'}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-white/65">硬件解码</span>
            <span className="font-bold text-white/95">
              {perfStats.hwdec && perfStats.hwdec !== 'no' ? perfStats.hwdec.toUpperCase() : '软件'}
            </span>
          </div>
          <div className="flex justify-between gap-4">
            <span className="text-white/65">缓存</span>
            <span className="font-bold text-white/95">
              {perfStats.cacheDurationSeconds != null
                ? `${perfStats.cacheDurationSeconds.toFixed(1)}s`
                : '—'}
              {perfStats.cacheSpeedBytes != null && perfStats.cacheSpeedBytes > 0
                ? ` · ${(perfStats.cacheSpeedBytes / (1024 * 1024)).toFixed(1)}MB/s`
                : ''}
            </span>
          </div>
        </aside>
      )}

      {/* 轻量提示 */}
      {toast && !stageError && (
        <div className="pointer-events-none absolute top-24 left-1/2 z-50 -translate-x-1/2 px-4">
          <div className="player-fade-in clip-chamfer-sm border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-panel)_92%,transparent)] px-4 py-2 text-xs font-bold text-[var(--text-primary)] shadow-[var(--shadow-float)]">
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
        <PlayerSettingsCenter
          mode="overlay"
          initialTab={settingsInitialTab}
          autoNext={autoNext}
          onAutoNextChange={handleToggleAutoNext}
          onSettingsChange={handlePlayerSettingsChange}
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
          loading={filesLoading}
          onSelect={handleSelectEntry}
          onClose={() => setActivePanel(null)}
        />
      )}

      {contextMenu && activePanel === null && (
        <>
          <div
            className="absolute inset-0 z-[80]"
            aria-hidden="true"
            onPointerDown={(event) => {
              event.stopPropagation();
              setContextMenu(null);
            }}
            onClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setContextMenu(null);
            }}
          />
          <PlayerContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            state={state}
            tracks={player.tracks}
            settings={playerSettings}
            systemFonts={systemFonts}
            autoNext={autoNext}
            playlistOpen={activePanel === 'playlist'}
            hasPrevious={hasPrevious}
            hasNext={hasNext}
            onClose={() => setContextMenu(null)}
            onTogglePlay={handleTogglePlay}
            onPrevious={handlePrevious}
            onNext={handleNext}
            onToggleFullscreen={handleToggleFullscreen}
            onTogglePlaylist={handleTogglePlaylist}
            onToggleAutoNext={handleToggleAutoNext}
            onSelectTrack={(kind, trackId) => {
              if (kind === 'subtitle') handleSelectSubtitle(trackId);
              else handleSelectAudio(trackId);
            }}
            onSelectSpeed={handleSpeedSelect}
            onAdjustSpeed={adjustSpeed}
            onSetVolume={player.setVolume}
            onToggleMute={player.toggleMute}
            onApplySettings={applyPlayerSettings}
            onOpenSettingsCenter={handleOpenSettingsCenter}
          />
        </>
      )}

      <PlayerControls
        state={state}
        position={displayPosition}
        duration={player.duration}
        chapters={player.chapters}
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
        onScrub={(seconds) => player.scrub(seconds)}
        onPreview={setPreviewPosition}
        onTogglePlay={handleTogglePlay}
        onPrevious={handlePrevious}
        onNext={handleNext}
        onSetVolume={player.setVolume}
        onToggleMute={player.toggleMute}
        onToggleMenu={handleToggleMenu}
        onTogglePlaylist={handleTogglePlaylist}
        onChromeEnter={() => setHoveringChrome(true)}
        onChromeLeave={() => setHoveringChrome(false)}
        chromeVisible={chromeShown}
      />
    </div>
  );
}
