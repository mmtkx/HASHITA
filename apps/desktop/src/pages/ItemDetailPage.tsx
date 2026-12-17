import {
  ArrowLeft,
  Check,
  Copy,
  Database,
  ExternalLink,
  Film,
  FolderOpen,
  Gamepad2,
  ImagePlus,
  Link2,
  Play,
  Search,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  ApiError,
  activeSessions,
  bangumiAccount,
  bangumiSubjectPreview,
  bindBangumiSubject,
  cacheMetadata,
  formatBytes,
  formatDuration,
  gameStatus as fetchGameStatus,
  getItem,
  itemCategories,
  itemCover,
  listCategories,
  listProgress,
  openExternal,
  openInExplorer,
  playEpisode,
  pullItemNow,
  searchBangumi,
  setCollection,
  setGameBinding,
  setItemAutoNext,
  setItemCategories,
  setItemCoverImage,
  setProgress as saveProgress,
  startGame,
  subscribeAppEvents,
  type ActiveSession,
  type Category,
  type GameStatus,
  type ItemDetail,
  type ProgressRow,
  type SubjectPreview,
  type SubjectSearchHit,
} from '../api';
import DeleteItemDialog from '../components/DeleteItemDialog';
import ExePicker from '../components/ExePicker';
import ItemFilesPanel from '../components/ItemFilesPanel';
import MessageBar from '../components/MessageBar';
import type { MessageContent } from '../components/MessageBar';
import ChamferBox from '../components/ui/ChamferBox';
import StatusBadge from '../components/ui/StatusBadge';
import TechSwitch from '../components/ui/TechSwitch';
import { mountUiPlugins, type MountedPlugin } from '../plugins/host';

const SUBJECT_TYPE_LABEL: Record<number, string> = {
  1: '书籍',
  2: '动画',
  3: '音乐',
  4: '游戏',
  6: '三次元',
};

const COLLECTION_LABELS: Record<number, string> = {
  1: '想看',
  2: '看过',
  3: '在看',
  4: '搁置',
  5: '抛弃',
};

const GAME_COLLECTION_LABELS: Record<number, string> = {
  1: '想玩',
  2: '玩过',
  3: '在玩',
  4: '搁置',
  5: '抛弃',
};

interface Props {
  id: string;
  onBack: () => void;
  onChanged: () => void;
  /** 内嵌播放：打开全窗口播放器浮层（真正的播放已由 playEpisode 启动）。 */
  onOpenPlayer: (itemId: string) => void;
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return window.btoa(binary);
}

function payloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' ? value : null;
}

function parseDuration(input: string): number | null {
  const text = input.trim();
  if (text === '') return null;
  if (!text.includes(':')) {
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : null;
  }
  const parts = text.split(':');
  if (parts.length !== 2) return null;
  const minutes = Number(parts[0]);
  const seconds = Number(parts[1]);
  if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
  if (minutes < 0 || seconds < 0 || seconds >= 60) return null;
  return Math.floor(minutes) * 60 + Math.floor(seconds);
}

export default function ItemDetailPage({ id, onBack, onChanged, onOpenPlayer }: Props) {
  const [detail, setDetail] = useState<ItemDetail | null>(null);
  const [game, setGame] = useState<GameStatus | null>(null);
  const [progress, setProgress] = useState<ProgressRow[]>([]);
  const [sessions, setSessions] = useState<ActiveSession[]>([]);
  const [subjectInput, setSubjectInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [savingSubject, setSavingSubject] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const message: MessageContent | null = error
    ? { kind: 'error', text: error }
    : notice
      ? { kind: 'info', text: notice }
      : null;
  const dismissMessage = useCallback(() => {
    setError(null);
    setNotice(null);
  }, []);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [autoNext, setAutoNext] = useState(false);
  const [activeEpisode, setActiveEpisode] = useState<number | null>(null);
  const [cover, setCover] = useState<string | null>(null);
  const [coverBusy, setCoverBusy] = useState(false);
  const coverInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    itemCover(id)
      .then((data) => {
        if (!cancelled) setCover(data);
      })
      .catch((err: unknown) => {
        console.warn('读取封面失败', err);
        if (!cancelled) setCover(null);
      });
    return () => {
      cancelled = true;
    };
  }, [id, detail?.item.bangumiSubjectId]);

  const [editing, setEditing] = useState<{ episode: number; value: string } | null>(null);
  const [collectionStatus, setCollectionStatus] = useState('');
  const [rating, setRating] = useState('');
  const [savingCollection, setSavingCollection] = useState(false);
  const [cachingMeta, setCachingMeta] = useState(false);
  const [pullingCloud, setPullingCloud] = useState(false);
  const [searching, setSearching] = useState(false);
  const [candidates, setCandidates] = useState<SubjectSearchHit[] | null>(null);
  const [preview, setPreview] = useState<SubjectPreview | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<number | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<number | null>(null);

  const pluginContainerRef = useRef<HTMLDivElement | null>(null);
  const [pluginPanelCount, setPluginPanelCount] = useState(0);

  const [allCategories, setAllCategories] = useState<Category[]>([]);
  const [mineCategories, setMineCategories] = useState<Category[]>([]);
  const [categoryPick, setCategoryPick] = useState('');
  const [savingCategories, setSavingCategories] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getItem(id);
      setDetail(data);
      setSubjectInput(
        data.item.bangumiSubjectId === null ? '' : String(data.item.bangumiSubjectId),
      );
      setCollectionStatus(
        data.item.collectionStatus === null ? '' : String(data.item.collectionStatus),
      );
      setRating(data.item.rating === null ? '' : String(data.item.rating));
      setAutoNext(data.item.autoNext);
      if (data.item.kind === 'game') {
        setGame(await fetchGameStatus(id));
      } else {
        setProgress(await listProgress(id));
        const active = await activeSessions();
        setSessions(active.filter((session) => session.itemId === id));
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // 挂载 UI 插件面板；插件异常只影响自身容器。
  useEffect(() => {
    const container = pluginContainerRef.current;
    if (!container) return;
    let disposed = false;
    let mounted: MountedPlugin[] = [];
    container.replaceChildren();
    void (async () => {
      const result = await mountUiPlugins('library.item.detail.panel', container, { itemId: id });
      if (disposed) {
        result.forEach((item) => item.dispose());
        return;
      }
      mounted = result;
      setPluginPanelCount(result.length);
    })();
    return () => {
      disposed = true;
      mounted.forEach((item) => item.dispose());
      container.replaceChildren();
      setPluginPanelCount(0);
    };
  }, [id, loading]);

  const refreshGame = useCallback(async () => {
    try {
      setGame(await fetchGameStatus(id));
    } catch (err) {
      console.warn('刷新游戏状态失败', err);
    }
  }, [id]);

  const refreshPlayback = useCallback(async () => {
    try {
      setProgress(await listProgress(id));
      const active = await activeSessions();
      setSessions(active.filter((session) => session.itemId === id));
    } catch (err) {
      console.warn('刷新播放进度失败', err);
    }
  }, [id]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    subscribeAppEvents((envelope) => {
      if (payloadString(envelope.payload, 'itemId') !== id) return;
      if (envelope.topic.startsWith('launcher:game:')) {
        void refreshGame();
      } else if (envelope.topic.startsWith('player:session:')) {
        void refreshPlayback();
      }
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      })
      .catch((err: unknown) => console.warn('订阅事件失败', err));

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [id, refreshGame, refreshPlayback]);

  const refreshCategories = useCallback(async () => {
    const [all, mine] = await Promise.all([listCategories(), itemCategories(id)]);
    setAllCategories(all);
    setMineCategories(mine);
  }, [id]);

  useEffect(() => {
    refreshCategories().catch((err: unknown) => console.warn('读取分类失败', err));
  }, [refreshCategories]);

  async function addCategory(categoryId: string) {
    if (categoryId === '') return;
    setSavingCategories(true);
    setError(null);
    try {
      await setItemCategories(id, [...mineCategories.map((row) => row.id), categoryId]);
      setCategoryPick('');
      await refreshCategories();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCategories(false);
    }
  }

  async function removeCategory(categoryId: string) {
    setSavingCategories(true);
    setError(null);
    try {
      await setItemCategories(
        id,
        mineCategories.map((row) => row.id).filter((value) => value !== categoryId),
      );
      await refreshCategories();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCategories(false);
    }
  }

  async function submitSubject(nextValue: number | null) {
    setSavingSubject(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await bindBangumiSubject(id, nextValue);
      setDetail((current) => (current ? { ...current, item: updated } : current));
      setSubjectInput(updated.bangumiSubjectId === null ? '' : String(updated.bangumiSubjectId));
      onChanged();

      if (updated.bangumiSubjectId === null) {
        setNotice('已解除绑定');
        return;
      }

      try {
        const pulled = await pullItemNow(id);
        setDetail((current) => (current ? { ...current, item: pulled } : current));
        setCollectionStatus(
          pulled.collectionStatus === null ? '' : String(pulled.collectionStatus),
        );
        setRating(pulled.rating === null ? '' : String(pulled.rating));
        setNotice(
          pulled.collectionStatus === null && pulled.rating === null
            ? `已绑定 #${updated.bangumiSubjectId}；云端没有收藏记录，保持未设置`
            : `已绑定 #${updated.bangumiSubjectId}，并已补上云端收藏与评分`,
        );
      } catch (err) {
        if (err instanceof ApiError && err.code === 'sync_not_authorized') {
          setNotice(`已绑定 #${updated.bangumiSubjectId}；授权 Bangumi 后可自动补上收藏数据`);
        } else {
          setNotice(`已绑定 #${updated.bangumiSubjectId}（拉取云端失败，可稍后重试）`);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingSubject(false);
    }
  }

  function handleBind() {
    const raw = subjectInput.trim();
    if (raw === '') {
      setError('请输入 Bangumi 条目 ID');
      return;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      setError('Bangumi 条目 ID 必须是正整数');
      return;
    }
    void submitSubject(parsed);
  }

  async function handlePreview(subjectId: number) {
    setPreviewLoadingId(subjectId);
    setPreviewTarget(subjectId);
    setPreviewError(null);
    try {
      setPreview(await bangumiSubjectPreview(subjectId));
    } catch (err) {
      setPreview(null);
      setPreviewError(
        err instanceof ApiError && err.code === 'sync_not_authorized'
          ? '尚未授权 Bangumi，请先到账号页完成授权。'
          : err instanceof Error
            ? err.message
            : String(err),
      );
    } finally {
      setPreviewLoadingId(null);
    }
  }

  async function handleOpenSubjectPage(url: string) {
    try {
      await openExternal(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSearchBangumi() {
    setSearching(true);
    setError(null);
    setNotice(null);
    setCandidates(null);
    try {
      const hits = await searchBangumi(id);
      setCandidates(hits);
      if (hits.length === 0) setNotice('没有搜到结果，可以换个关键词或直接填 Bangumi ID。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  }

  async function handleBindCandidate(subjectId: number) {
    setCandidates(null);
    await submitSubject(subjectId);
  }

  async function handleStart() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const running = await startGame(id);
      setNotice(`已启动「${running.title}」，pid ${running.pid}`);
      await refreshGame();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'binding_missing') {
        setNotice('该游戏还没有绑定可执行文件，请先选择。');
        setPickerOpen(true);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handlePickedExe(exePath: string) {
    setPickerOpen(false);
    setBusy(true);
    setError(null);
    try {
      await setGameBinding(id, exePath);
      setNotice('已绑定可执行文件。');
      await refreshGame();
      await handleStart();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function handleCoverFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setCoverBusy(true);
    setError(null);
    setNotice(null);
    try {
      const data = toBase64(await file.arrayBuffer());
      const url = await setItemCoverImage(id, file.name, data);
      setCover(url);
      setNotice('封面已更新');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCoverBusy(false);
    }
  }

  async function handleOpenFolder() {
    setError(null);
    try {
      await openInExplorer(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRevealFile(fileName: string) {
    setError(null);
    try {
      await openInExplorer(id, fileName);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCopyPath() {
    const path = detail?.item.folderPath ?? '';
    if (path === '') return;
    setError(null);
    try {
      await navigator.clipboard.writeText(path);
      setNotice('目录路径已复制');
    } catch {
      const helper = document.createElement('textarea');
      helper.value = path;
      document.body.appendChild(helper);
      helper.select();
      const ok = document.execCommand('copy');
      helper.remove();
      if (ok) setNotice('目录路径已复制');
      else setError('复制失败，请手动选中路径复制');
    }
  }

  async function handlePlay(fileName: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const session = await playEpisode(id, fileName);
      if (session.pid === 0) {
        // 内嵌 libmpv 会话（pid 固定为 0）：播放已由后端启动，交给全窗口播放器界面接管。
        setNotice(null);
        setActiveEpisode(session.episode);
        onOpenPlayer(id);
        await refreshPlayback();
        return;
      }
      let resumeHint = '';
      if (session.startSeconds > 0) {
        resumeHint = session.resumeApplied
          ? `，从 ${formatDuration(session.startSeconds)} 继续`
          : `（该播放器不支持跳转，已从头播放；上次进度 ${formatDuration(session.startSeconds)}）`;
      }
      setNotice(`已开始播放第 ${session.episode} 集${resumeHint}（pid ${session.pid}）`);
      setActiveEpisode(session.episode);
      await refreshPlayback();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'player_not_configured') {
        setError('尚未配置播放器，请到设置页填写播放器路径。');
      } else if (err instanceof ApiError && err.code === 'player_default_handler_not_found') {
        setError(
          '系统没有为这种视频设置默认播放器。请到设置页指定一个播放器，或在系统里设置默认应用。',
        );
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveProgress(episode: number, raw: string) {
    const seconds = parseDuration(raw);
    if (seconds === null) {
      setError('请输入秒数或 mm:ss 格式，例如 754 或 12:34');
      return;
    }
    try {
      await saveProgress(id, episode, seconds);
      setEditing(null);
      setNotice(`第 ${episode} 集进度已校正为 ${formatDuration(seconds)}`);
      await refreshPlayback();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveCollection() {
    setSavingCollection(true);
    setError(null);
    setNotice(null);
    try {
      const statusValue = collectionStatus === '' ? null : Number(collectionStatus);
      const ratingValue = rating === '' ? null : Number(rating);
      const info = await setCollection(id, statusValue, ratingValue);
      setDetail((current) =>
        current
          ? {
              ...current,
              item: {
                ...current.item,
                collectionStatus: info.collectionStatus,
                rating: info.rating,
                collectionUpdatedAt: info.collectionUpdatedAt,
              },
            }
          : current,
      );
      setNotice('收藏与评分已保存，并已进入同步队列（推送需在「同步」页手动触发）。');
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingCollection(false);
    }
  }

  function handleDeleted() {
    setDeleteOpen(false);
    onChanged();
    onBack();
  }

  async function handlePullCloud() {
    setPullingCloud(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await pullItemNow(id);
      setDetail((current) => (current ? { ...current, item: updated } : current));
      setCollectionStatus(
        updated.collectionStatus === null ? '' : String(updated.collectionStatus),
      );
      setRating(updated.rating === null ? '' : String(updated.rating));
      if (updated.collectionStatus === null && updated.rating === null) {
        let who = '';
        try {
          const account = await bangumiAccount();
          const name = account.nickname || account.username;
          if (account.authorized && name) who = `（当前账号 ${name}）`;
        } catch {
          // 忽略
        }
        setNotice(
          `云端没有这条目的收藏记录${who}，本地保持为空。若网页上确实已收藏，请确认这里授权的是同一个账号。`,
        );
      } else {
        setNotice('已拉取云端收藏与评分。');
      }
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'sync_not_authorized') {
        setError('尚未授权 Bangumi，请先到账号页完成授权后再拉取。');
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setPullingCloud(false);
    }
  }

  async function handleCacheMetadata() {
    setCachingMeta(true);
    setError(null);
    setNotice(null);
    try {
      const result = await cacheMetadata(id);
      setNotice(`元数据已缓存到 ${result.cachedPath}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCachingMeta(false);
    }
  }

  if (loading) {
    return (
      <div className="py-12 text-center text-sm text-[var(--text-muted)]">正在读取条目详情…</div>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          返回
        </button>
        <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-4 py-3 text-xs text-[var(--text-primary)]">
          {error ?? '条目不存在'}
        </div>
      </div>
    );
  }

  const { item, files } = detail;
  const isGame = item.kind === 'game';
  const isVideo = item.kind === 'video';
  const collectionLabels = isGame ? GAME_COLLECTION_LABELS : COLLECTION_LABELS;
  const progressByEpisode = new Map(progress.map((row) => [row.episode, row]));
  const activeSession = sessions[0];

  return (
    <div className="space-y-4 pb-10">
      {/* 详情页顶部斜切英雄头栏 */}
      <ChamferBox cut="hero" tone="clash" cornerTicks innerClassName="p-5">
        <div className="flex flex-col gap-5 md:flex-row">
          {cover ? (
            <img
              src={cover}
              alt={`${item.title} 封面`}
              loading="lazy"
              className="clip-chamfer-md h-52 w-36 shrink-0 border border-[var(--border-clash)] object-cover shadow-lg"
            />
          ) : (
            <div className="clip-chamfer-md hashita-stripes flex h-52 w-36 shrink-0 items-center justify-center border border-[var(--border-subtle)] bg-[var(--bg-void)] text-[var(--accent-primary)]">
              {isGame ? <Gamepad2 className="h-10 w-10" /> : <Film className="h-10 w-10" />}
            </div>
          )}

          <div className="min-w-0 flex-1 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={onBack}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                返回
              </button>
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge tone={isGame ? 'clash' : isVideo ? 'ok' : 'primary'}>
                  {isGame ? '游戏 // GAL' : isVideo ? '本地视频 // VIDEO' : '动画 // ANIME'}
                </StatusBadge>
                {item.bangumiSubjectId !== null && (
                  <StatusBadge tone="clash">BGM #{item.bangumiSubjectId}</StatusBadge>
                )}
                {isGame && game?.runningPid != null && (
                  <StatusBadge tone="ok">运行中 · pid {game.runningPid}</StatusBadge>
                )}
                {!isGame && activeSession && activeEpisode !== null && (
                  <StatusBadge tone="ok">第 {activeEpisode} 集播放中</StatusBadge>
                )}
              </div>
            </div>

            <h1 className="font-display text-2xl font-black tracking-wide text-[var(--text-primary)]">
              {item.title}
            </h1>

            <div
              className="font-mono-tech truncate text-xs text-[var(--text-muted)]"
              title={item.folderPath}
            >
              {item.folderPath}
            </div>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => void handleOpenFolder()}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
              >
                <FolderOpen className="h-3.5 w-3.5 text-[var(--accent-secondary)]" />
                打开目录
              </button>
              <button
                type="button"
                onClick={() => void handleCopyPath()}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
              >
                <Copy className="h-3.5 w-3.5 text-[var(--accent-secondary)]" />
                复制路径
              </button>
              {isVideo && (
                <button
                  type="button"
                  onClick={() => coverInputRef.current?.click()}
                  disabled={coverBusy}
                  className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)] disabled:opacity-50"
                >
                  <ImagePlus className="h-3.5 w-3.5 text-[var(--accent-secondary)]" />
                  {coverBusy ? '保存中…' : '自定义封面'}
                </button>
              )}

              {!isGame && detail.files.some((file) => file.episode !== null) && (
                <div
                  className="clip-chamfer-sm flex items-center gap-2 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1"
                  title="播完自动播放下一集"
                >
                  <span className="text-xs font-bold text-[var(--text-primary)]">自动连播</span>
                  <TechSwitch
                    checked={autoNext}
                    onCheckedChange={(checked) => {
                      setAutoNext(checked);
                      void setItemAutoNext(item.id, checked)
                        .then((saved) => setAutoNext(saved))
                        .catch((err: unknown) => {
                          setAutoNext(!checked);
                          setError(
                            `保存自动连播设置失败：${err instanceof Error ? err.message : String(err)}`,
                          );
                        });
                    }}
                    label="自动连播"
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </ChamferBox>

      <MessageBar message={message} onDismiss={dismissMessage} />

      {/* 所属分类 */}
      <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
        <div>
          <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
            所属分类
          </h2>
          <p className="text-xs text-[var(--text-muted)]">
            分类是本地组织方式，不影响条目本身，也不会同步到 Bangumi。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {mineCategories.length === 0 && (
            <span className="text-xs text-[var(--text-muted)]">还没有加入任何分类</span>
          )}
          {mineCategories.map((category) => (
            <span
              key={category.id}
              className="clip-skew-badge inline-flex items-center gap-1.5 border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3 py-1 text-xs font-bold text-[var(--text-primary)]"
            >
              {category.name}
              <button
                type="button"
                title="从该分类移出"
                disabled={savingCategories}
                onClick={() => void removeCategory(category.id)}
                className="text-[var(--text-muted)] hover:text-[var(--danger)] disabled:opacity-40"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </span>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={categoryPick}
            onChange={(event) => setCategoryPick(event.target.value)}
            className="clip-chamfer-sm min-w-[200px] border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
          >
            <option value="">选择分类…</option>
            {allCategories
              .filter((category) => !mineCategories.some((mine) => mine.id === category.id))
              .map((category) => (
                <option key={category.id} value={category.id}>
                  {'　'.repeat(Math.max(0, category.depth - 1))}
                  {category.name}
                </option>
              ))}
          </select>
          <button
            type="button"
            disabled={savingCategories || categoryPick === ''}
            onClick={() => void addCategory(categoryPick)}
            className="clip-chamfer-sm border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--accent-secondary)] hover:text-[var(--text-on-secondary)] disabled:opacity-40"
          >
            加入分类
          </button>
        </div>
      </ChamferBox>

      {/* 游戏启动与可执行绑定 */}
      {isGame && (
        <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
          <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
            游戏启动与可执行绑定
          </h2>
          {game?.binding ? (
            <dl className="grid gap-2 text-xs sm:grid-cols-3">
              <div className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <dt className="text-[var(--text-muted)]">可执行文件</dt>
                <dd className="font-mono-tech mt-1 break-all text-[var(--text-primary)]">
                  {game.binding.resolvedExePath}
                  {!game.binding.exeExists && (
                    <span className="ml-1 font-bold text-[var(--danger)]">
                      （文件不存在，请重新绑定）
                    </span>
                  )}
                </dd>
              </div>
              <div className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <dt className="text-[var(--text-muted)]">绑定记录</dt>
                <dd className="font-mono-tech mt-1 break-all text-[var(--text-primary)]">
                  {game.binding.exePath}
                </dd>
              </div>
              <div className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <dt className="text-[var(--text-muted)]">上次启动</dt>
                <dd className="font-mono-tech mt-1 text-[var(--text-primary)]">
                  {game.binding.lastLaunchedAt ?? '未启动过'}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="text-xs text-[var(--text-muted)]">
              还没有绑定可执行文件，首次启动会引导你选择。
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleStart()}
              disabled={busy || game?.runningPid != null}
              className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-primary)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-45"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {game?.runningPid != null ? '运行中' : busy ? '处理中…' : '启动游戏'}
            </button>
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              disabled={busy}
              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
            >
              {game?.binding ? '更改可执行文件' : '选择可执行文件'}
            </button>
          </div>
          <p className="text-xs text-[var(--text-muted)]">
            运行状态由进程树轮询判定（每 2 秒）。退出游戏窗口后，状态会自动变为未运行。
          </p>
        </ChamferBox>
      )}

      {/* Bangumi 绑定与搜索预览（本地视频不参与 Bangumi） */}
      {!isVideo && (
        <>
          <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
            <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
              Bangumi 绑定
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              保存条目 ID；收藏、评分与播放进度会进入本地同步队列，联网推送需完成 OAuth
              授权后在「同步」页手动触发。
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                className="clip-chamfer-sm w-56 border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                inputMode="numeric"
                placeholder="Bangumi subject id，例如 400602"
                value={subjectInput}
                onChange={(event) => setSubjectInput(event.target.value)}
              />
              <button
                type="button"
                onClick={handleBind}
                disabled={savingSubject}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-primary)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-50"
              >
                <Link2 className="h-3.5 w-3.5" />
                {savingSubject ? '保存中…' : '绑定'}
              </button>
              <button
                type="button"
                onClick={() => void submitSubject(null)}
                disabled={savingSubject || item.bangumiSubjectId === null}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold text-[var(--text-muted)] hover:border-[var(--danger)] hover:text-[var(--danger)] disabled:opacity-40"
              >
                <Unlink className="h-3.5 w-3.5" />
                解除绑定
              </button>
              <button
                type="button"
                onClick={() => void handleSearchBangumi()}
                disabled={searching}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--accent-secondary)] hover:text-[var(--text-on-secondary)] disabled:opacity-50"
              >
                <Search className="h-3.5 w-3.5" />
                {searching ? '搜索中…' : '搜索 Bangumi'}
              </button>
              {candidates && (
                <button
                  type="button"
                  onClick={() => {
                    setCandidates(null);
                    setPreview(null);
                    setPreviewError(null);
                  }}
                  className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  收起结果
                </button>
              )}
            </div>

            {candidates && candidates.length > 0 && (
              <div className="grid gap-4 pt-2 lg:grid-cols-2">
                <div className="max-h-96 space-y-2 overflow-y-auto pr-1">
                  {candidates.map((hit) => (
                    <div
                      key={hit.id}
                      onClick={() => void handlePreview(hit.id)}
                      className={`clip-chamfer-sm flex cursor-pointer items-center justify-between gap-3 border p-3 transition ${
                        preview?.id === hit.id
                          ? 'border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] hover:border-[var(--accent-primary)]'
                      }`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="truncate text-xs font-bold text-[var(--text-primary)]">
                          {hit.nameCn ?? hit.name}
                        </div>
                        <div className="font-mono-tech flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                          {hit.nameCn && hit.name !== hit.nameCn && (
                            <span className="truncate">{hit.name}</span>
                          )}
                          <span>#{hit.id}</span>
                          {hit.score !== null && <span>★ {hit.score.toFixed(1)}</span>}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {previewLoadingId === hit.id && (
                          <span className="text-[11px] text-[var(--text-muted)]">读取中…</span>
                        )}
                        <button
                          type="button"
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleBindCandidate(hit.id);
                          }}
                          className="clip-chamfer-sm bg-[var(--accent-primary)] px-2.5 py-1 text-[11px] font-bold text-[var(--text-on-primary)] hover:brightness-110"
                        >
                          绑定
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                <aside className="clip-chamfer-md border border-[var(--border-clash)] bg-[var(--bg-panel)] p-4">
                  {previewLoadingId !== null ? (
                    <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                      正在读取条目概览…
                    </div>
                  ) : previewError ? (
                    <div className="space-y-3">
                      <p className="text-xs text-[var(--danger)]">{previewError}</p>
                      {previewTarget !== null && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleOpenSubjectPage(`https://bgm.tv/subject/${previewTarget}`)
                          }
                          className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-bold"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          在浏览器打开
                        </button>
                      )}
                    </div>
                  ) : !preview ? (
                    <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                      点左侧任意结果查看概览
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="flex gap-3">
                        {preview.cover ? (
                          <img
                            src={preview.cover}
                            alt={preview.name}
                            className="clip-chamfer-sm h-28 w-20 shrink-0 object-cover"
                          />
                        ) : (
                          <div className="clip-chamfer-sm flex h-28 w-20 shrink-0 items-center justify-center bg-[var(--bg-deep)] text-[10px] text-[var(--text-muted)]">
                            无封面
                          </div>
                        )}
                        <div className="min-w-0 space-y-1">
                          <div className="text-sm font-extrabold text-[var(--text-primary)]">
                            {preview.nameCn || preview.name}
                          </div>
                          {preview.nameCn !== '' && preview.name !== preview.nameCn && (
                            <div className="truncate text-xs text-[var(--text-muted)]">
                              {preview.name}
                            </div>
                          )}
                          <div className="font-mono-tech text-[11px] text-[var(--text-muted)]">
                            {SUBJECT_TYPE_LABEL[preview.subjectType] ?? '其他'}
                            {preview.eps !== null ? ` · ${preview.eps} 话` : ''}
                            {preview.date ? ` · ${preview.date}` : ''}
                          </div>
                          <div className="font-mono-tech text-xs font-bold text-[var(--accent-tertiary)]">
                            {preview.score !== null ? `★ ${preview.score.toFixed(1)}` : '暂无评分'}
                            {preview.rank !== null ? ` · Rank #${preview.rank}` : ''}
                            {preview.ratingTotal > 0 ? ` · ${preview.ratingTotal} 人` : ''}
                          </div>
                        </div>
                      </div>

                      {preview.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {preview.tags.map((tag) => (
                            <span
                              key={tag.name}
                              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] text-[var(--text-muted)]"
                            >
                              {tag.name}
                            </span>
                          ))}
                        </div>
                      )}

                      {preview.summary !== '' && (
                        <p className="line-clamp-4 text-xs leading-relaxed text-[var(--text-muted)]">
                          {preview.summary}
                        </p>
                      )}

                      {preview.related.length > 0 && (
                        <div className="space-y-1">
                          <div className="text-[11px] font-bold text-[var(--text-muted)]">
                            关联条目
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {preview.related.slice(0, 10).map((row) => (
                              <button
                                key={row.id}
                                type="button"
                                onClick={() => void handlePreview(row.id)}
                                className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] hover:border-[var(--accent-secondary)]"
                              >
                                <span className="mr-1 text-[var(--accent-secondary)]">
                                  {row.relation || '关联'}
                                </span>
                                <span>{row.nameCn || row.name}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="flex flex-wrap gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => void handleOpenSubjectPage(preview.url)}
                          className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-bold"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          在浏览器打开
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleBindCandidate(preview.id)}
                          className="clip-chamfer-sm bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-extrabold text-[var(--text-on-primary)] hover:brightness-110"
                        >
                          绑定此条目
                        </button>
                      </div>
                    </div>
                  )}
                </aside>
              </div>
            )}
          </ChamferBox>

          {/* 收藏与评分 */}
          <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
            <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
              收藏与评分
            </h2>
            {item.bangumiSubjectId === null ? (
              <p className="text-xs text-[var(--text-muted)]">
                先绑定 Bangumi 条目 ID，才能记录收藏状态与评分。
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2.5">
                  <label className="flex items-center gap-2 text-xs">
                    <span className="font-bold text-[var(--text-muted)]">收藏状态</span>
                    <select
                      value={collectionStatus}
                      onChange={(event) => setCollectionStatus(event.target.value)}
                      className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                    >
                      <option value="">未设置</option>
                      {[1, 2, 3, 4, 5].map((value) => (
                        <option key={value} value={value}>
                          {collectionLabels[value]}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="flex items-center gap-2 text-xs">
                    <span className="font-bold text-[var(--text-muted)]">评分</span>
                    <select
                      value={rating}
                      onChange={(event) => setRating(event.target.value)}
                      className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                    >
                      <option value="">未评分</option>
                      {Array.from({ length: 11 }, (_, index) => index).map((value) => (
                        <option key={value} value={value}>
                          {value} 分
                        </option>
                      ))}
                    </select>
                  </label>

                  <button
                    type="button"
                    onClick={() => void handleSaveCollection()}
                    disabled={savingCollection}
                    className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-primary)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {savingCollection ? '保存中…' : '保存'}
                  </button>

                  <button
                    type="button"
                    onClick={() => void handlePullCloud()}
                    disabled={pullingCloud}
                    className="clip-chamfer-sm border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--accent-secondary)] hover:text-[var(--text-on-secondary)] disabled:opacity-50"
                  >
                    {pullingCloud ? '拉取中…' : '从 Bangumi 拉取'}
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleCacheMetadata()}
                    disabled={cachingMeta}
                    className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)] disabled:opacity-50"
                  >
                    <Database className="h-3.5 w-3.5" />
                    {cachingMeta ? '缓存中…' : '缓存元数据'}
                  </button>
                </div>

                <p className="text-xs text-[var(--text-muted)]">
                  当前：
                  {item.collectionStatus === null
                    ? '未设置收藏'
                    : (collectionLabels[item.collectionStatus] ?? `#${item.collectionStatus}`)}
                  {' · '}
                  {item.rating === null ? '未评分' : `${item.rating} 分`}
                  {item.collectionUpdatedAt ? ` · 上次同步 ${item.collectionUpdatedAt}` : ''}
                </p>
              </>
            )}
          </ChamferBox>
        </>
      )}

      {/* 文件与剧集表 */}
      <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
        <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
          文件清单（{files.length}）
        </h2>
        {files.length === 0 ? (
          <p className="text-xs text-[var(--text-muted)]">
            目录内没有可识别的文件，可能已被移动或删除。
          </p>
        ) : !isGame ? (
          <ItemFilesPanel
            item={item}
            files={files}
            progress={progress}
            activeSessionEpisode={activeSession?.episode ?? null}
            activeEpisode={activeEpisode}
            busy={busy}
            editing={editing}
            onEditingChange={setEditing}
            onSaveProgress={(episode, value) => void handleSaveProgress(episode, value)}
            onPlay={(fileName) => void handlePlay(fileName)}
            onReveal={(fileName) => void handleRevealFile(fileName)}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[11px] font-bold text-[var(--text-muted)] uppercase">
                  <th className="px-3 py-2">名称</th>
                  {!isGame && <th className="px-3 py-2">来源</th>}
                  <th className="w-24 px-3 py-2">大小</th>
                  <th className="w-32 px-3 py-2">{isGame ? '可执行' : '集号'}</th>
                  {!isGame && <th className="w-28 px-3 py-2">进度</th>}
                  {!isGame && <th className="w-56 px-3 py-2 text-right">操作</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {files.map((file, index) => {
                  const episode = file.episode ?? index + 1;
                  const row = progressByEpisode.get(episode);
                  const isEditing = editing?.episode === episode;
                  const isPlayingThis =
                    activeSession?.episode === episode || activeEpisode === episode;
                  return (
                    <tr
                      key={file.name}
                      className={
                        isPlayingThis
                          ? 'bg-[var(--accent-primary-soft)]'
                          : 'hover:bg-[var(--bg-hover)]'
                      }
                    >
                      <td
                        className="max-w-[320px] truncate px-3 py-2.5 font-semibold text-[var(--text-primary)]"
                        title={file.name}
                      >
                        {file.name.split('/').pop() ?? file.name}
                      </td>
                      {!isGame && (
                        <td
                          className="max-w-[140px] truncate px-3 py-2.5 text-[var(--text-muted)]"
                          title={file.group ?? '主目录'}
                        >
                          {file.group ?? '主目录'}
                        </td>
                      )}
                      <td className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]">
                        {formatBytes(file.sizeBytes)}
                      </td>
                      <td className="font-mono-tech px-3 py-2.5">
                        {isGame ? (
                          <StatusBadge tone="clash">可启动</StatusBadge>
                        ) : file.special ? (
                          <StatusBadge tone="warn">特典 {file.specialIndex ?? episode}</StatusBadge>
                        ) : file.episode === null ? (
                          `第 ${episode} 集（按序号）`
                        ) : (
                          `第 ${episode} 集`
                        )}
                      </td>
                      {!isGame && (
                        <td className="font-mono-tech px-3 py-2.5 text-[var(--accent-secondary)]">
                          {row
                            ? row.source === 'cloud' && row.watchedSeconds <= 1
                              ? '看过（云端）'
                              : row.completed
                                ? `${formatDuration(row.watchedSeconds)}（已看完）`
                                : row.watchedSeconds > 0
                                  ? `观看中 · ${formatDuration(row.watchedSeconds)}`
                                  : '—'
                            : '—'}
                        </td>
                      )}
                      {!isGame && (
                        <td className="px-3 py-2.5 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {isEditing ? (
                              <>
                                <input
                                  className="clip-chamfer-sm w-24 border border-[var(--accent-secondary)] bg-[var(--bg-deep)] px-2 py-1 text-xs text-[var(--text-primary)] focus:outline-none"
                                  placeholder="12:34 或 754"
                                  value={editing.value}
                                  onChange={(event) =>
                                    setEditing({ episode, value: event.target.value })
                                  }
                                  onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                      void handleSaveProgress(episode, editing.value);
                                    }
                                    if (event.key === 'Escape') setEditing(null);
                                  }}
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleSaveProgress(episode, editing.value)}
                                  className="clip-chamfer-sm bg-[var(--accent-primary)] px-2.5 py-1 font-bold text-[var(--text-on-primary)]"
                                >
                                  保存
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditing(null)}
                                  className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1"
                                >
                                  取消
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  onClick={() => void handlePlay(file.name)}
                                  disabled={busy}
                                  title={
                                    row && row.watchedSeconds > 0
                                      ? row.completed
                                        ? '已看完，从头重新播放'
                                        : `从 ${formatDuration(row.watchedSeconds)} 继续播放`
                                      : '从头播放'
                                  }
                                  className="clip-chamfer-sm inline-flex items-center gap-1 bg-[var(--accent-primary)] px-2.5 py-1 font-bold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-45"
                                >
                                  <Play className="h-3 w-3 fill-current" />
                                  {row && row.completed
                                    ? '重播'
                                    : row && row.watchedSeconds > 0
                                      ? '继续'
                                      : '播放'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setEditing({
                                      episode,
                                      value: row ? String(row.watchedSeconds) : '',
                                    })
                                  }
                                  className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 font-bold hover:border-[var(--accent-secondary)]"
                                >
                                  校正
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleRevealFile(file.name)}
                                  title="在资源管理器中定位该文件"
                                  className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 font-bold hover:border-[var(--accent-secondary)]"
                                >
                                  定位
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </ChamferBox>

      {/* 插件挂载容器（无插件时隐藏，必须保持 ref 可挂载） */}
      <ChamferBox
        cut="md"
        tone="clash"
        className={pluginPanelCount === 0 ? 'hidden' : ''}
        innerClassName="p-5 space-y-3"
      >
        <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
          扩展插件面板
        </h2>
        <div ref={pluginContainerRef} className="space-y-3" />
      </ChamferBox>

      {/* 记录与危险操作 */}
      <div className="grid gap-4 lg:grid-cols-2">
        <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
          <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
            条目元数据
          </h2>
          <dl className="space-y-2 text-xs">
            <div className="flex justify-between gap-4 border-b border-[var(--border-subtle)] pb-1.5">
              <dt className="text-[var(--text-muted)]">条目 ID</dt>
              <dd className="font-mono-tech select-all text-[var(--text-primary)]">{item.id}</dd>
            </div>
            <div className="flex justify-between gap-4 border-b border-[var(--border-subtle)] pb-1.5">
              <dt className="text-[var(--text-muted)]">创建时间</dt>
              <dd className="font-mono-tech text-[var(--text-primary)]">{item.createdAt}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-[var(--text-muted)]">更新时间</dt>
              <dd className="font-mono-tech text-[var(--text-primary)]">{item.updatedAt}</dd>
            </div>
          </dl>
        </ChamferBox>

        <ChamferBox cut="md" tone="danger" innerClassName="p-5 space-y-3">
          <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
            危险操作
          </h2>
          <p className="text-xs leading-relaxed text-[var(--text-muted)]">
            删除会移除整个条目目录（含所有视频/游戏文件）并清除本地记录；默认移入系统回收站，永久删除不可恢复。
          </p>
          <button
            type="button"
            onClick={() => setDeleteOpen(true)}
            disabled={busy}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--danger)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-danger)] hover:brightness-110 disabled:opacity-45"
          >
            <Trash2 className="h-3.5 w-3.5" />
            删除资源…
          </button>
        </ChamferBox>
      </div>

      {pickerOpen && (
        <ExePicker
          title="选择可执行文件"
          initialPath={item.folderPath}
          onPick={(path) => void handlePickedExe(path)}
          onClose={() => setPickerOpen(false)}
        />
      )}

      <input
        ref={coverInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/bmp,image/gif"
        className="hidden"
        onChange={(event) => void handleCoverFile(event)}
      />

      {deleteOpen && (
        <DeleteItemDialog
          itemId={item.id}
          title={item.title}
          folderPath={item.folderPath}
          onClose={() => setDeleteOpen(false)}
          onDeleted={() => handleDeleted()}
        />
      )}
    </div>
  );
}
