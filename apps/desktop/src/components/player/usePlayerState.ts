import { useCallback, useEffect, useRef, useState } from 'react';

import {
  playerAddSubtitle,
  playerFullscreen,
  playerGetChapters,
  playerGetState,
  playerGetTracks,
  playerNext,
  playerOpen,
  playerPause,
  playerPlay,
  playerScrub,
  playerSeek,
  playerScheduleRelease,
  playerSelectTrack,
  playerSetMute,
  playerSetSpeed,
  playerSetVolume,
  playerStop,
  subscribeAppEvents,
  type PlayerChapter,
  type PlayerState,
  type PlayerTrack,
} from '../../api';

export type OpenNextResult = 'opened' | 'end' | 'error';

export interface PlaybackFinishedInfo {
  itemId: string;
  episode: number;
  reason: string;
}

interface Options {
  itemId: string;
  onPlaybackFinished?: (info: PlaybackFinishedInfo) => void;
}

const ACTIVE_STATUSES = new Set(['opening', 'playing', 'paused']);
/// 拖动进度条时主画面实时跳转的最小间隔；忙时只保留最新目标，过快时画面保留上一帧。
const SCRUB_MIN_INTERVAL_MS = 100;

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return typeof err === 'string' && err !== '' ? err : '操作失败';
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function parseTracks(value: unknown): PlayerTrack[] {
  if (!Array.isArray(value)) return [];
  const tracks: PlayerTrack[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue;
    const item = raw as Record<string, unknown>;
    const id = num(item['id']);
    const kind = str(item['kind']);
    if (
      id === null ||
      (kind !== 'video' && kind !== 'audio' && kind !== 'subtitle' && kind !== 'unknown')
    ) {
      continue;
    }
    tracks.push({
      id,
      kind,
      title: str(item['title']),
      lang: str(item['lang']),
      codec: str(item['codec']),
      selected: bool(item['selected'], false),
      default: bool(item['default'], false),
      forced: bool(item['forced'], false),
      external: bool(item['external'], false),
      externalFileName: str(item['externalFileName']),
    });
  }
  return tracks;
}

/**
 * 内嵌播放器的唯一状态源：后端 PlayerState + 主干道事件。
 *
 * - 后端是播放事实（位置、暂停、轨道、倍速、音量）的唯一来源；
 * - 本地只保留拖拽/切集期间需要的临时状态（seek 覆盖位置、transient 错误提示），
 *   绝不把 UI 乐观状态写回成播放状态；
 * - 订阅只建立一次，卸载时取消；不轮询，时间由 player:time:updated 推送。
 */
export function usePlayerState({ itemId, onPlaybackFinished }: Options) {
  const [state, setState] = useState<PlayerState | null>(null);
  const [tracks, setTracks] = useState<PlayerTrack[]>([]);
  const [chapters, setChapters] = useState<PlayerChapter[]>([]);
  const [ready, setReady] = useState(false);
  const [renderReady, setRenderReady] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [seekOverride, setSeekOverride] = useState<number | null>(null);

  const stateRef = useRef<PlayerState | null>(null);
  const aliveRef = useRef(true);
  const onFinishedRef = useRef(onPlaybackFinished);
  const openSeqRef = useRef(0);
  const seekTimerRef = useRef<number | null>(null);
  const errorTimerRef = useRef<number | null>(null);
  const scrubPendingRef = useRef<number | null>(null);
  const scrubBusyRef = useRef(false);
  const scrubTimerRef = useRef<number | null>(null);
  const scrubLastStartRef = useRef(0);
  const scrubInFlightRef = useRef<Promise<void> | null>(null);
  const scrubRunRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    onFinishedRef.current = onPlaybackFinished;
  }, [onPlaybackFinished]);

  const applyState = useCallback((next: PlayerState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const showActionError = useCallback((message: string) => {
    setActionError(message);
    if (errorTimerRef.current !== null) window.clearTimeout(errorTimerRef.current);
    errorTimerRef.current = window.setTimeout(() => {
      errorTimerRef.current = null;
      setActionError(null);
    }, 6000);
  }, []);

  const applySnapshot = useCallback(
    (snap: PlayerState) => {
      if (snap.itemId !== null && snap.itemId !== itemId) return;
      stateRef.current = snap;
      setState(snap);
      setTracks(snap.tracks);
      if (snap.status === 'playing' || snap.status === 'paused') {
        setRenderReady(true);
        setPlayerError(null);
      } else if (snap.status === 'opening') {
        setRenderReady(false);
      }
      if (snap.error) setPlayerError(snap.error);
    },
    [itemId],
  );

  useEffect(() => {
    aliveRef.current = true;
    stateRef.current = null;
    setState(null);
    setTracks([]);
    setChapters([]);
    setReady(false);
    setRenderReady(false);
    setSwitching(false);
    setActionError(null);
    setPlayerError(null);
    setSeekOverride(null);
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const matches = (payload: Record<string, unknown>, checkEpisode: boolean): boolean => {
      const payloadItem = str(payload['itemId']);
      if (payloadItem !== null && payloadItem !== itemId) return false;
      const current = stateRef.current;
      if (checkEpisode && current && current.episode !== null) {
        const episode = num(payload['episode']);
        if (episode !== null && episode !== current.episode) return false;
      }
      return true;
    };

    const handleEvent = (topic: string, payload: Record<string, unknown>) => {
      switch (topic) {
        case 'player:state:changed': {
          const current = stateRef.current;
          if (!current || !matches(payload, false)) return;
          const status = str(payload['status']) ?? current.status;
          const episode = num(payload['episode']) ?? current.episode;
          const fileName = str(payload['fileName']) ?? current.fileName;
          const next: PlayerState = {
            ...current,
            itemId: str(payload['itemId']) ?? current.itemId,
            episode,
            fileName,
            status,
            paused: bool(payload['paused'], current.paused),
            volume: num(payload['volume']) ?? current.volume,
            muted: bool(payload['muted'], current.muted),
            speed: num(payload['speed']) ?? current.speed,
            fullscreen: bool(payload['fullscreen'], current.fullscreen),
            audioTrackId: num(payload['audioTrackId']),
            subtitleTrackId: num(payload['subtitleTrackId']),
            videoTrackId: num(payload['videoTrackId']),
            positionSeconds: num(payload['positionSeconds']) ?? current.positionSeconds,
            durationSeconds: num(payload['durationSeconds']) ?? current.durationSeconds,
            active: ACTIVE_STATUSES.has(status),
          };
          const switched = episode !== current.episode || fileName !== current.fileName;
          if (switched || status === 'opening') setRenderReady(false);
          if (status === 'playing' || status === 'paused') setPlayerError(null);
          applyState(next);
          break;
        }
        case 'player:time:updated': {
          const current = stateRef.current;
          if (!current || !matches(payload, true)) return;
          const position = num(payload['positionSeconds']);
          if (position === null) return;
          const duration = num(payload['durationSeconds']);
          applyState({
            ...current,
            positionSeconds: position,
            durationSeconds: duration ?? current.durationSeconds,
          });
          setSeekOverride((override) => {
            if (override === null) return override;
            return Math.abs(override - position) <= 1.2 ? null : override;
          });
          break;
        }
        case 'player:track:changed': {
          const current = stateRef.current;
          if (!current || !matches(payload, true)) return;
          const nextTracks = parseTracks(payload['tracks']);
          setTracks(nextTracks);
          applyState({
            ...current,
            audioTrackId: num(payload['audioTrackId']),
            subtitleTrackId: num(payload['subtitleTrackId']),
            videoTrackId: num(payload['videoTrackId']),
            tracks: nextTracks,
          });
          break;
        }
        case 'player:video:changed': {
          const current = stateRef.current;
          if (!current || !matches(payload, true)) return;
          const videoTrackId = num(payload['videoTrackId']);
          if (videoTrackId !== null) applyState({ ...current, videoTrackId });
          break;
        }
        case 'player:render:ready': {
          if (!matches(payload, true)) return;
          setRenderReady(true);
          break;
        }
        case 'player:error:occurred': {
          if (!matches(payload, false)) return;
          const message = str(payload['message']);
          if (message) setPlayerError(message);
          setRenderReady(false);
          break;
        }
        case 'player:playback:finished': {
          if (!matches(payload, false)) return;
          const episode = num(payload['episode']);
          const reason = str(payload['reason']) ?? 'unknown';
          if (episode !== null) onFinishedRef.current?.({ itemId, episode, reason });
          break;
        }
        default:
          break;
      }
    };

    const setup = async () => {
      try {
        const dispose = await subscribeAppEvents((envelope) => {
          if (disposed) return;
          if (!envelope.topic.startsWith('player:')) return;
          handleEvent(envelope.topic, envelope.payload);
        });
        if (disposed) {
          dispose();
          return;
        }
        unlisten = dispose;
        const snapshot = await playerGetState();
        if (disposed) return;
        if (snapshot.itemId === null || snapshot.itemId === itemId) {
          applySnapshot(snapshot);
          const list = await playerGetTracks();
          if (!disposed) setTracks(list);
        }
        setReady(true);
      } catch (err) {
        if (!disposed) {
          showActionError(errorMessage(err));
          setReady(true);
        }
      }
    };
    void setup();

    return () => {
      disposed = true;
      aliveRef.current = false;
      unlisten?.();
      if (seekTimerRef.current !== null) {
        window.clearTimeout(seekTimerRef.current);
        seekTimerRef.current = null;
      }
      if (errorTimerRef.current !== null) {
        window.clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
      scrubPendingRef.current = null;
      if (scrubTimerRef.current !== null) {
        window.clearTimeout(scrubTimerRef.current);
        scrubTimerRef.current = null;
      }
    };
  }, [itemId, applySnapshot, applyState, showActionError]);

  const withSnapshot = useCallback(
    async (action: () => Promise<PlayerState>) => {
      try {
        const snap = await action();
        if (aliveRef.current) applySnapshot(snap);
      } catch (err) {
        if (aliveRef.current) showActionError(errorMessage(err));
      }
    },
    [applySnapshot, showActionError],
  );

  const play = useCallback(() => withSnapshot(playerPlay), [withSnapshot]);
  const pause = useCallback(() => withSnapshot(playerPause), [withSnapshot]);
  const setMute = useCallback(
    (muted: boolean) => withSnapshot(() => playerSetMute(muted)),
    [withSnapshot],
  );
  const setSpeed = useCallback(
    (speed: number) => withSnapshot(() => playerSetSpeed(speed)),
    [withSnapshot],
  );

  const togglePlay = useCallback(async () => {
    const current = stateRef.current;
    if (!current) return;
    if (current.paused || current.status === 'paused') {
      await withSnapshot(playerPlay);
    } else {
      await withSnapshot(playerPause);
    }
  }, [withSnapshot]);

  const setVolume = useCallback(
    (volume: number) => {
      const clamped = Math.min(100, Math.max(0, volume));
      void withSnapshot(() => playerSetVolume(clamped));
    },
    [withSnapshot],
  );

  const toggleMute = useCallback(() => {
    const current = stateRef.current;
    if (!current) return;
    void withSnapshot(() => playerSetMute(!current.muted));
  }, [withSnapshot]);

  // 拖动进度条时让主画面实时跟随：单请求在飞 + 只保留最新目标；拖动过快时保留上一帧等待新图。
  scrubRunRef.current = () => {
    if (scrubBusyRef.current) return;
    const target = scrubPendingRef.current;
    if (target === null) return;
    const wait = Math.max(
      0,
      SCRUB_MIN_INTERVAL_MS - (performance.now() - scrubLastStartRef.current),
    );
    if (scrubTimerRef.current !== null) {
      window.clearTimeout(scrubTimerRef.current);
      scrubTimerRef.current = null;
    }
    scrubTimerRef.current = window.setTimeout(() => {
      scrubTimerRef.current = null;
      if (scrubBusyRef.current) return;
      const next = scrubPendingRef.current;
      if (next === null) return;
      scrubPendingRef.current = null;
      scrubBusyRef.current = true;
      scrubLastStartRef.current = performance.now();
      const request = playerScrub(next).catch(() => undefined);
      scrubInFlightRef.current = request;
      void request.finally(() => {
        scrubBusyRef.current = false;
        if (scrubInFlightRef.current === request) scrubInFlightRef.current = null;
        if (!aliveRef.current) return;
        if (scrubPendingRef.current !== null) scrubRunRef.current();
      });
    }, wait);
  };

  const scrub = useCallback((seconds: number) => {
    const target = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    scrubPendingRef.current = target;
    scrubRunRef.current();
  }, []);

  const seek = useCallback(
    async (seconds: number) => {
      const target = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
      setSeekOverride(target);
      if (seekTimerRef.current !== null) window.clearTimeout(seekTimerRef.current);
      seekTimerRef.current = window.setTimeout(() => {
        seekTimerRef.current = null;
        if (aliveRef.current) setSeekOverride(null);
      }, 900);
      // 取消尚未发出的实时跳转，并等待在途请求结束，确保最终 seek 排在后面执行。
      scrubPendingRef.current = null;
      if (scrubTimerRef.current !== null) {
        window.clearTimeout(scrubTimerRef.current);
        scrubTimerRef.current = null;
      }
      const inFlight = scrubInFlightRef.current;
      if (inFlight) {
        try {
          await inFlight;
        } catch {
          // 忽略实时跳转失败，继续最终定位
        }
      }
      try {
        await playerSeek(target);
      } catch (err) {
        if (seekTimerRef.current !== null) {
          window.clearTimeout(seekTimerRef.current);
          seekTimerRef.current = null;
        }
        if (aliveRef.current) {
          setSeekOverride(null);
          showActionError(errorMessage(err));
        }
      }
    },
    [showActionError],
  );

  const selectTrack = useCallback(
    (kind: 'audio' | 'subtitle' | 'video', trackId: number | null) =>
      withSnapshot(() => playerSelectTrack(kind, trackId)),
    [withSnapshot],
  );

  const addSubtitleFile = useCallback(
    (path: string) => withSnapshot(() => playerAddSubtitle(path)),
    [withSnapshot],
  );

  const setFullscreen = useCallback(
    (enabled: boolean) => withSnapshot(() => playerFullscreen(enabled)),
    [withSnapshot],
  );

  const openFile = useCallback(
    async (fileName: string): Promise<boolean> => {
      const seq = ++openSeqRef.current;
      setSwitching(true);
      setPlayerError(null);
      setActionError(null);
      setSeekOverride(null);
      setRenderReady(false);
      try {
        await playerOpen(itemId, fileName);
        if (!aliveRef.current || seq !== openSeqRef.current) return false;
        const snapshot = await playerGetState();
        if (!aliveRef.current || seq !== openSeqRef.current) return false;
        applySnapshot(snapshot);
        setSwitching(false);
        return true;
      } catch (err) {
        if (aliveRef.current && seq === openSeqRef.current) {
          setSwitching(false);
          showActionError(errorMessage(err));
        }
        return false;
      }
    },
    [itemId, applySnapshot, showActionError],
  );

  /** 按 HASHITA 条目解析结果播放指定集之后的下一集；没有下一集返回 'end'。 */
  const openNext = useCallback(
    async (episode: number): Promise<OpenNextResult> => {
      const seq = ++openSeqRef.current;
      setSwitching(true);
      setPlayerError(null);
      setActionError(null);
      setSeekOverride(null);
      try {
        const session = await playerNext(itemId, episode);
        if (!aliveRef.current || seq !== openSeqRef.current) return 'error';
        if (!session) {
          setSwitching(false);
          return 'end';
        }
        setRenderReady(false);
        const snapshot = await playerGetState();
        if (!aliveRef.current || seq !== openSeqRef.current) return 'error';
        applySnapshot(snapshot);
        setSwitching(false);
        return 'opened';
      } catch (err) {
        if (aliveRef.current && seq === openSeqRef.current) {
          setSwitching(false);
          showActionError(errorMessage(err));
        }
        return 'error';
      }
    },
    [itemId, applySnapshot, showActionError],
  );

  /** 关闭播放器时收尾：先退全屏再停止会话（停止会写最终进度并广播结束事件）。 */
  const shutdown = useCallback(async () => {
    openSeqRef.current += 1;
    const current = stateRef.current;
    if (current?.fullscreen) {
      try {
        await playerFullscreen(false);
      } catch {
        // 忽略退出全屏失败，继续停止播放
      }
    }
    try {
      await playerStop();
    } catch {
      // 会话已结束时停止会返回错误，忽略
    }
    try {
      await playerScheduleRelease();
    } catch {
      // 释放计时启动失败不影响关闭播放器
    }
    if (aliveRef.current) setSwitching(false);
  }, []);

  const position = seekOverride ?? state?.positionSeconds ?? 0;
  const duration = state?.durationSeconds ?? 0;
  const fatalError = state?.status === 'error' ? (playerError ?? state.error ?? '播放失败') : null;

  // 文件加载完成（playing/paused）后拉取章节；切换集数或换文件会重新拉取。
  const chapterFileName = state?.fileName ?? null;
  const chapterStatus = state?.status ?? 'idle';
  useEffect(() => {
    if (!chapterFileName || (chapterStatus !== 'playing' && chapterStatus !== 'paused')) {
      setChapters([]);
      return;
    }
    let cancelled = false;
    playerGetChapters()
      .then((list) => {
        if (!cancelled) setChapters(list);
      })
      .catch(() => {
        if (!cancelled) setChapters([]);
      });
    return () => {
      cancelled = true;
    };
  }, [chapterFileName, chapterStatus]);

  return {
    state,
    tracks,
    chapters,
    ready,
    renderReady,
    switching,
    actionError,
    fatalError,
    position,
    duration,
    openFile,
    openNext,
    play,
    pause,
    togglePlay,
    seek,
    scrub,
    setVolume,
    setMute,
    toggleMute,
    setSpeed,
    selectTrack,
    addSubtitleFile,
    setFullscreen,
    shutdown,
  };
}
