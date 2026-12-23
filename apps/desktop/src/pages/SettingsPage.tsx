import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { relaunch } from '@tauri-apps/plugin-process';
import {
  ArrowLeft,
  Download,
  ExternalLink,
  FolderOpen,
  Play,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  appFolders,
  appVersion,
  checkUpdate,
  cleanupOrphanProgress,
  clearMetadataCache,
  formatBytes,
  getSettings,
  installUpdate,
  logLocation,
  metadataCacheStats,
  nsfwCandidates,
  openExternal,
  openFolder,
  openLogDir,
  pluginInstall,
  pluginInvoke,
  pluginList,
  pluginSetEnabled,
  pluginUninstall,
  pruneResourceRoots,
  rescanNsfw,
  saveSettings,
  setItemNsfw,
  subscribeUpdateProgress,
  type AppFolder,
  type CacheStats,
  type ItemSummary,
  type LogLocation,
  type PluginInfo,
  type PluginInvocation,
  type PluginOverview,
  type ResourceRoot,
  type Settings,
  type SettingsInput,
  type UpdateCheck,
  type UpdateProgress,
} from '../api';
import ExePicker from '../components/ExePicker';
import NsfwItemManager from '../components/NsfwItemManager';
import PlayerSettingsCenter from '../components/player/PlayerSettingsCenter';
import MessageBar from '../components/MessageBar';
import type { MessageContent } from '../components/MessageBar';
import ChamferBox from '../components/ui/ChamferBox';
import StatusBadge from '../components/ui/StatusBadge';
import TechSwitch from '../components/ui/TechSwitch';
import ThemeStudio from '../components/ui/ThemeStudio';
import type { CustomClashTokens, SurfaceMode } from '../theme/themes';

type PickerTarget = 'cache' | 'player' | 'plugin' | 'plugins';

const PROJECT_HOME_URL = 'https://github.com/mmtkx/HASHITA';

const SETTINGS_SECTIONS: {
  group: string;
  items: { key: string; label: string; children?: { key: string; label: string }[] }[];
}[] = [
  {
    group: '资源与缓存',
    items: [
      { key: 'roots', label: '资源根目录' },
      { key: 'cache-dir', label: '元数据缓存目录' },
      { key: 'folders', label: '文件夹一览' },
    ],
  },
  {
    group: '播放',
    items: [
      { key: 'player', label: '播放器' },
      { key: 'player-settings', label: '播放器设置' },
    ],
  },
  { group: '扩展', items: [{ key: 'plugins', label: '插件' }] },
  {
    group: '界面与内容',
    items: [
      { key: 'theme', label: '和色主题' },
      { key: 'nsfw', label: '成人内容', children: [{ key: 'nsfw-items', label: '条目管理' }] },
      { key: 'window', label: '窗口与托盘' },
    ],
  },
  {
    group: '维护',
    items: [
      { key: 'cache-stats', label: '缓存统计' },
      { key: 'progress', label: '进度清理' },
      { key: 'logs', label: '日志' },
    ],
  },
  { group: '关于', items: [{ key: 'about', label: '关于与更新' }] },
];

interface Props {
  activeThemeId: string;
  surfaceMode: SurfaceMode;
  customTokens: CustomClashTokens | null;
  requestedSection?: { key: string; nonce: number } | null;
  onSelectTheme: (themeId: string) => void;
  onChangeSurfaceMode: (mode: SurfaceMode) => void;
  onChangeCustomTokens: (tokens: CustomClashTokens | null) => void;
  onSaved: () => void;
}

const PICKER_TITLE: Record<PickerTarget, string> = {
  cache: '选择元数据缓存目录',
  player: '选择外部播放器',
  plugin: '选择插件目录（含 manifest.json）',
  plugins: '选择插件根目录',
};

interface SettingsDraft {
  roots: ResourceRoot[];
  cacheDir: string;
  pluginsDir: string;
  playerPath: string;
  playerArgs: string;
  playbackMode: 'embedded' | 'external';
  closeToTray: boolean;
  hideNsfw: boolean;
}

function draftFromSettings(data: Settings): SettingsDraft {
  return {
    roots: data.resourceRoots ?? [],
    cacheDir: data.metadataCacheDirIsDefault ? '' : data.metadataCacheDir,
    pluginsDir: data.pluginsDir ?? '',
    playerPath: data.playerPath ?? '',
    playerArgs: data.playerArgs,
    playbackMode: data.playbackMode ?? 'external',
    closeToTray: data.closeToTray,
    hideNsfw: data.hideNsfw,
  };
}

function buildSettingsInput(draft: SettingsDraft): SettingsInput {
  return {
    animeRoot: null,
    gameRoot: null,
    resourceRoots: draft.roots,
    metadataCacheDir: draft.cacheDir.trim() === '' ? null : draft.cacheDir.trim(),
    playerPath: draft.playerPath.trim() === '' ? null : draft.playerPath.trim(),
    playerArgs: draft.playerArgs.trim() === '' ? null : draft.playerArgs.trim(),
    playbackMode: draft.playbackMode,
    pluginsDir: draft.pluginsDir.trim() === '' ? null : draft.pluginsDir.trim(),
    closeToTray: draft.closeToTray,
    hideNsfw: draft.hideNsfw,
  };
}

const ROOTS_SCAN_NOTICE = '目录已自动保存。正在后台扫描新增目录并自动匹配，稍后回条目库查看。';

const ARGS_PRESETS: { label: string; value: string }[] = [
  { label: 'PotPlayer', value: '/new "{file}" /seek={seconds}' },
  { label: 'mpv', value: '--start={seconds} "{file}"' },
  { label: 'VLC', value: '--start-time={seconds} "{file}"' },
  { label: '从头播放', value: '"{file}"' },
];

export default function SettingsPage({
  activeThemeId,
  surfaceMode,
  customTokens,
  requestedSection,
  onSelectTheme,
  onChangeSurfaceMode,
  onChangeCustomTokens,
  onSaved,
}: Props) {
  const [settings, setSettings] = useState<Settings | null>(null);
  /** 资源根目录列表：扫描与拖入导入都以它为准。 */
  const [roots, setRoots] = useState<ResourceRoot[]>([]);
  const [pruning, setPruning] = useState(false);
  const [cacheDir, setCacheDir] = useState('');
  const [pluginsDir, setPluginsDir] = useState('');
  const [playerPath, setPlayerPath] = useState('');
  const [playerArgs, setPlayerArgs] = useState('');
  const [playbackMode, setPlaybackMode] = useState<'embedded' | 'external'>('external');
  const [closeToTray, setCloseToTray] = useState(true);
  const [hideNsfw, setHideNsfw] = useState(true);
  const [nsfwPending, setNsfwPending] = useState<ItemSummary[]>([]);
  const [nsfwPicked, setNsfwPicked] = useState<string[]>([]);
  const [nsfwBusy, setNsfwBusy] = useState(false);
  const [nsfwNotice, setNsfwNotice] = useState<string | null>(null);
  const [picker, setPicker] = useState<'player' | null>(null);
  const [plugins, setPlugins] = useState<PluginOverview | null>(null);
  const [pluginBusy, setPluginBusy] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogLocation | null>(null);
  const [cache, setCache] = useState<CacheStats | null>(null);
  const [cacheBusy, setCacheBusy] = useState(false);
  const [progressBusy, setProgressBusy] = useState(false);
  const [invokingId, setInvokingId] = useState<string | null>(null);
  const [invokeInput, setInvokeInput] = useState('{"file":"[Group] 夏日重现 - 12 [1080p].mkv"}');
  const [invokeResult, setInvokeResult] = useState<PluginInvocation | null>(null);
  const [invokeError, setInvokeError] = useState<string | null>(null);
  const [invoking, setInvoking] = useState(false);
  const [activeSection, setActiveSection] = useState(() => requestedSection?.key ?? 'roots');

  useEffect(() => {
    if (requestedSection?.key) {
      setActiveSection(requestedSection.key);
    }
  }, [requestedSection]);
  const [folders, setFolders] = useState<AppFolder[]>([]);
  const [foldersError, setFoldersError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [autoSaved, setAutoSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 自动保存：所有设置字段的本地草稿与确认值分离；文本输入防抖/失焦即保存。
  const draftRef = useRef<SettingsDraft | null>(null);
  const confirmedSettingsRef = useRef<Settings | null>(null);
  const draftVersionRef = useRef(0);
  const saveTimerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const pendingSaveRef = useRef(false);

  const message: MessageContent | null = saveError
    ? { kind: 'error', text: saveError }
    : error
      ? { kind: 'error', text: error }
      : notice
        ? { kind: 'info', text: notice }
        : null;
  const dismissMessage = useCallback(() => {
    setSaveError(null);
    setError(null);
    setNotice(null);
  }, []);

  const [version, setVersion] = useState<string | null>(null);
  const [update, setUpdate] = useState<UpdateCheck | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(null);

  useEffect(() => {
    let cancelled = false;
    getSettings()
      .then((data) => {
        if (cancelled) return;
        confirmedSettingsRef.current = data;
        const draft = draftFromSettings(data);
        draftRef.current = draft;
        draftVersionRef.current = 0;
        setSettings(data);
        setRoots(draft.roots);
        setCacheDir(draft.cacheDir);
        setPluginsDir(draft.pluginsDir);
        setPlayerPath(draft.playerPath);
        setPlayerArgs(draft.playerArgs);
        setPlaybackMode(draft.playbackMode);
        setCloseToTray(draft.closeToTray);
        setHideNsfw(draft.hideNsfw);
        setSaveError(null);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    metadataCacheStats()
      .then((data) => {
        if (!cancelled) setCache(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) console.warn('读取缓存统计失败', err);
      });
    logLocation()
      .then((data) => {
        if (!cancelled) setLogs(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) console.warn('读取日志目录失败', err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    pluginList()
      .then((data) => {
        if (!cancelled) setPlugins(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) console.warn('读取插件列表失败', err);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleOpenFolder(path: string) {
    try {
      await openFolder(path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshFolders() {
    try {
      setFolders(await appFolders());
      setFoldersError(null);
    } catch (err) {
      setFoldersError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void refreshFolders();
  }, []);

  function patchDraft(patch: Partial<SettingsDraft>) {
    const current = draftRef.current;
    if (!current) return;
    draftRef.current = { ...current, ...patch };
    draftVersionRef.current += 1;
  }

  function scheduleSave(delay = 0) {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (delay > 0) {
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void performSave();
      }, delay);
      return;
    }
    void performSave();
  }

  async function performSave() {
    const draft = draftRef.current;
    if (!draft) return;
    if (savingRef.current) {
      pendingSaveRef.current = true;
      return;
    }
    savingRef.current = true;
    setSaving(true);
    const version = draftVersionRef.current;
    const beforeRoots = confirmedSettingsRef.current?.resourceRoots ?? [];
    try {
      const saved = await saveSettings(buildSettingsInput(draft));
      confirmedSettingsRef.current = saved;
      setSettings(saved);
      setSaveError(null);
      setAutoSaved(true);
      const rootsChanged =
        JSON.stringify(beforeRoots) !== JSON.stringify(saved.resourceRoots ?? []);
      if (draftVersionRef.current === version) {
        // 期间没有新的本地编辑：用后端规范化后的值回填，保持「当前生效」与输入一致。
        const normalized = draftFromSettings(saved);
        draftRef.current = normalized;
        setRoots(normalized.roots);
        setCacheDir(normalized.cacheDir);
        setPluginsDir(normalized.pluginsDir);
        setPlayerPath(normalized.playerPath);
        setPlayerArgs(normalized.playerArgs);
        setPlaybackMode(normalized.playbackMode);
        setCloseToTray(normalized.closeToTray);
        setHideNsfw(normalized.hideNsfw);
      }
      if (rootsChanged) setNotice(ROOTS_SCAN_NOTICE);
      pluginList()
        .then(setPlugins)
        .catch(() => undefined);
      appFolders()
        .then((rows) => {
          setFolders(rows);
          setFoldersError(null);
        })
        .catch((err: unknown) => {
          setFoldersError(err instanceof Error ? err.message : String(err));
        });
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
      setAutoSaved(false);
    } finally {
      savingRef.current = false;
      setSaving(false);
      if (pendingSaveRef.current) {
        pendingSaveRef.current = false;
        void performSave();
      }
    }
  }

  function updateRoots(nextRoots: ResourceRoot[]) {
    setRoots(nextRoots);
    patchDraft({ roots: nextRoots });
    scheduleSave(0);
  }

  function handleCacheDirChange(value: string) {
    setCacheDir(value);
    patchDraft({ cacheDir: value });
  }

  function handlePluginsDirChange(value: string) {
    setPluginsDir(value);
    patchDraft({ pluginsDir: value });
  }

  function handlePlayerPathChange(value: string) {
    setPlayerPath(value);
    patchDraft({ playerPath: value });
  }

  function handlePlayerArgsChange(value: string, immediate = false) {
    setPlayerArgs(value);
    patchDraft({ playerArgs: value });
    scheduleSave(immediate ? 0 : 450);
  }

  function handlePlaybackModeChange(next: 'embedded' | 'external') {
    setPlaybackMode(next);
    patchDraft({ playbackMode: next });
    scheduleSave(0);
  }

  function handleCloseToTrayChange(next: boolean) {
    setCloseToTray(next);
    patchDraft({ closeToTray: next });
    scheduleSave(0);
  }

  function handleHideNsfwChange(next: boolean) {
    setHideNsfw(next);
    patchDraft({ hideNsfw: next });
    scheduleSave(0);
  }

  async function refreshCache() {
    try {
      setCache(await metadataCacheStats());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleClearCache() {
    if (!window.confirm('清空元数据缓存？条目资料需要重新拉取，条目本身与进度不受影响。')) return;
    setCacheBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await clearMetadataCache();
      setNotice(`已清理 ${result.removedDirs} 个缓存目录，释放 ${formatBytes(result.freedBytes)}`);
      await refreshCache();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCacheBusy(false);
    }
  }

  async function handleCleanupProgress() {
    if (
      !window.confirm(
        '逐条扫描动画目录，删除磁盘上已不存在的集号对应的进度记录？条目与磁盘文件不受影响。',
      )
    ) {
      return;
    }
    setProgressBusy(true);
    setError(null);
    setNotice(null);
    try {
      const removed = await cleanupOrphanProgress();
      setNotice(removed > 0 ? `已清理 ${removed} 条孤立进度` : '没有发现孤立进度，无需清理');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setProgressBusy(false);
    }
  }

  async function handleOpenLogDir() {
    try {
      await openLogDir();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshLogs() {
    try {
      setLogs(await logLocation());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function refreshNsfwPending() {
    try {
      setNsfwPending(await nsfwCandidates());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    void refreshNsfwPending();
  }, []);

  useEffect(() => {
    appVersion()
      .then(setVersion)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!installing) return;
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void subscribeUpdateProgress((progress) => setUpdateProgress(progress)).then((unlisten) => {
      if (cancelled) unlisten();
      else dispose = unlisten;
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [installing]);

  async function handleInstallUpdate() {
    setInstalling(true);
    setUpdateProgress(null);
    setUpdateError(null);
    try {
      await installUpdate();
      // 安装完成后直接重启到新版本；重启失败才退化为提示手动重启。
      try {
        await relaunch();
      } catch {
        setUpdateError('更新已安装，但自动重启失败，请手动重启应用。');
        setInstalling(false);
      }
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
      setInstalling(false);
    }
  }

  async function handleRescanNsfw() {
    setNsfwBusy(true);
    setNsfwNotice(null);
    try {
      const result = await rescanNsfw();
      setNsfwNotice(
        `重新判定完成：成人 ${result.adult} · 正常 ${result.safe} · 跳过 ${result.skipped} · 无法判定 ${result.unmatched}`,
      );
      await refreshNsfwPending();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setNsfwBusy(false);
    }
  }

  async function applyNsfwSelection(markRestSafe: boolean) {
    setNsfwBusy(true);
    setNsfwNotice(null);
    try {
      for (const item of nsfwPending) {
        const picked = nsfwPicked.includes(item.id);
        if (picked) {
          await setItemNsfw(item.id, 'adult');
        } else if (markRestSafe) {
          await setItemNsfw(item.id, 'safe');
        }
      }
      setNsfwPicked([]);
      await refreshNsfwPending();
      setNotice('成人内容标记已更新。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setNsfwBusy(false);
    }
  }

  async function handleOpenUrl(url: string) {
    setError(null);
    try {
      await openExternal(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleCheckUpdate() {
    setUpdateBusy(true);
    setUpdateError(null);
    try {
      setUpdate(await checkUpdate());
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : String(err));
    } finally {
      setUpdateBusy(false);
    }
  }

  async function refreshPlugins() {
    try {
      setPlugins(await pluginList());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleInstallPlugin(path: string) {
    setPluginBusy('install');
    setError(null);
    setNotice(null);
    try {
      setPlugins(await pluginInstall(path));
      setNotice('插件已登记（默认禁用），可在列表里启用。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPluginBusy(null);
    }
  }

  async function handleTogglePlugin(id: string, enabled: boolean) {
    setPluginBusy(id);
    setError(null);
    try {
      setPlugins(await pluginSetEnabled(id, enabled));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPluginBusy(null);
    }
  }

  async function handleUninstallPlugin(id: string) {
    setPluginBusy(id);
    setError(null);
    setNotice(null);
    try {
      setPlugins(await pluginUninstall(id));
      setNotice('已从注册表移除（插件文件保留）。');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPluginBusy(null);
    }
  }

  function openInvoke(plugin: PluginInfo) {
    setInvokingId((current) => (current === plugin.id ? null : plugin.id));
    setInvokeResult(null);
    setInvokeError(null);
  }

  async function handleInvoke(id: string) {
    setInvoking(true);
    setInvokeError(null);
    setInvokeResult(null);
    try {
      const text = invokeInput.trim();
      let input: unknown = null;
      if (text !== '') {
        try {
          input = JSON.parse(text);
        } catch {
          throw new Error('输入不是合法 JSON');
        }
      }
      setInvokeResult(await pluginInvoke(id, input));
    } catch (err) {
      setInvokeError(err instanceof Error ? err.message : String(err));
    } finally {
      setInvoking(false);
    }
  }

  async function pickDirectory(target: Exclude<PickerTarget, 'player'>) {
    const initial =
      target === 'cache'
        ? cacheDir
        : target === 'plugins'
          ? pluginsDir || (settings?.defaultPluginsDir ?? '')
          : (plugins?.root ?? '');
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: PICKER_TITLE[target],
        defaultPath: initial.trim() === '' ? undefined : initial,
      });
      if (typeof picked === 'string' && picked.trim() !== '') {
        handlePick(target, picked);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  /** 添加一个资源根目录；同一路径只允许出现一次（后端也会校验）。 */
  async function addRoot(kind: 'anime' | 'game' | 'video') {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title:
          kind === 'anime'
            ? '添加动画资源目录'
            : kind === 'game'
              ? '添加游戏资源目录'
              : '添加本地视频目录',
      });
      if (typeof picked !== 'string' || picked.trim() === '') return;
      const path = picked.trim();
      const currentRoots = draftRef.current?.roots ?? roots;
      if (currentRoots.some((root) => root.path === path)) {
        setError('这个目录已经在列表里了');
        return;
      }
      const label = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
      updateRoots([...currentRoots, { path, kind, label }]);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  /** 清理磁盘上已经删掉的资源目录；外接盘未连接时会保留。 */
  async function handlePruneRoots() {
    setPruning(true);
    setError(null);
    setNotice(null);
    try {
      const removed = await pruneResourceRoots();
      const data = await getSettings();
      confirmedSettingsRef.current = data;
      setSettings(data);
      const nextRoots = data.resourceRoots ?? [];
      setRoots(nextRoots);
      if (draftRef.current) {
        draftRef.current = { ...draftRef.current, roots: nextRoots };
        draftVersionRef.current += 1;
      }
      setNotice(
        removed.length > 0 ? `已移除 ${removed.length} 个不存在的目录。` : '没有发现不存在的目录。',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPruning(false);
    }
  }

  function handlePick(target: PickerTarget, path: string) {
    if (target === 'player') {
      handlePlayerPathChange(path);
      scheduleSave(0);
    } else if (target === 'cache') {
      handleCacheDirChange(path);
      scheduleSave(0);
    } else if (target === 'plugins') {
      handlePluginsDirChange(path);
      scheduleSave(0);
    } else {
      void handleInstallPlugin(path);
    }
    setPicker(null);
  }

  if (loading) {
    return <div className="py-12 text-center text-sm text-[var(--text-muted)]">正在读取设置…</div>;
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <header className="flex shrink-0 flex-wrap items-end justify-between gap-4">
        <div>
          <div className="font-mono-tech flex items-center gap-2 text-[11px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
            <span className="h-2 w-2 bg-[var(--accent-primary)]" />
            SYSTEM // PREFERENCES & PLUGINS
          </div>
          <h1 className="font-display mt-0.5 text-2xl font-black tracking-wide text-[var(--text-primary)]">
            系统设置
          </h1>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            配置资源根目录、播放器、插件与维护选项，配置项保存在本地 SQLite。
          </p>
        </div>

        <div className="flex items-center gap-3">
          <span
            role="status"
            className="font-mono-tech text-[10px] font-bold tracking-wider text-[var(--text-muted)]"
          >
            {saving
              ? '正在自动保存…'
              : saveError
                ? '自动保存失败'
                : autoSaved
                  ? '已自动保存'
                  : '更改自动保存'}
          </span>
          <button
            type="button"
            onClick={onSaved}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回条目库
          </button>
        </div>
      </header>

      <MessageBar message={message} onDismiss={dismissMessage} />

      <div className="flex min-h-0 flex-1 flex-col gap-5 lg:flex-row">
        {/* 左侧两级分类导航：与右侧内容各自独立滚动 */}
        <nav
          className="max-h-48 min-h-0 w-full shrink-0 space-y-4 overflow-y-auto pr-2 pb-1 lg:max-h-none lg:w-52"
          aria-label="设置分类"
        >
          {SETTINGS_SECTIONS.map((section) => (
            <div key={section.group} className="space-y-1">
              <div className="font-mono-tech px-2 text-[10px] font-bold tracking-[0.18em] text-[var(--text-muted)] uppercase">
                {section.group}
              </div>
              {section.items.map((item) => {
                const active = activeSection === item.key;
                return (
                  <div key={item.key}>
                    <button
                      type="button"
                      onClick={() => setActiveSection(item.key)}
                      className={`clip-chamfer-sm relative flex w-full items-center px-3 py-2 text-left text-xs font-bold transition ${
                        active
                          ? 'bg-[var(--accent-secondary-soft)] text-[var(--text-primary)]'
                          : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {active && (
                        <span
                          aria-hidden
                          className="absolute top-1.5 bottom-1.5 left-0 w-1 bg-[var(--accent-secondary)]"
                        />
                      )}
                      <span className="pl-1.5">{item.label}</span>
                    </button>
                    {item.children && item.children.length > 0 && (
                      <div className="mt-0.5 ml-4 space-y-0.5 border-l border-[var(--border-subtle)] pl-1.5">
                        {item.children.map((child) => {
                          const childActive = activeSection === child.key;
                          return (
                            <button
                              key={child.key}
                              type="button"
                              onClick={() => setActiveSection(child.key)}
                              className={`clip-chamfer-sm relative flex w-full items-center px-2.5 py-1.5 text-left text-[11px] font-bold transition ${
                                childActive
                                  ? 'bg-[var(--accent-secondary-soft)] text-[var(--text-primary)]'
                                  : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              {childActive && (
                                <span
                                  aria-hidden
                                  className="absolute top-1.5 bottom-1.5 left-0 w-0.5 bg-[var(--accent-secondary)]"
                                />
                              )}
                              <span className="pl-1">{child.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </nav>

        {/* 右侧区块内容：独立滚动 */}
        <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto pr-2 pb-4">
          {activeSection === 'roots' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-4">
              <div>
                <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                  资源根目录
                </h2>
                <p className="text-xs text-[var(--text-muted)]">
                  可以添加多个动画 / 游戏 /
                  本地视频目录，目录之间允许嵌套或重叠。扫描会遍历全部目录，
                  拖入导入时会让你选择具体落到哪一个。
                </p>
              </div>

              {roots.length === 0 ? (
                <div className="clip-chamfer-sm border border-dashed border-[var(--border-subtle)] px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                  还没有资源目录。点下方按钮添加，会自动保存并生效。
                </div>
              ) : (
                <ul className="space-y-2">
                  {roots.map((root) => (
                    <li
                      key={root.path}
                      className="clip-chamfer-sm flex items-center gap-3 border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2"
                    >
                      <span
                        className={`clip-skew-badge px-2 py-0.5 text-[10px] font-extrabold ${
                          root.kind === 'anime'
                            ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                            : root.kind === 'game'
                              ? 'bg-[var(--accent-secondary)] text-[var(--text-on-primary)]'
                              : 'bg-[var(--ok)] text-[var(--text-on-primary)]'
                        }`}
                      >
                        {root.kind === 'anime'
                          ? '动画'
                          : root.kind === 'game'
                            ? '游戏'
                            : '本地视频'}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-bold text-[var(--text-primary)]">
                          {root.label}
                        </div>
                        <div className="truncate font-mono-tech text-[11px] text-[var(--text-muted)]">
                          {root.path}
                        </div>
                      </div>
                      <button
                        type="button"
                        title="移除这个目录"
                        onClick={() =>
                          updateRoots(
                            (draftRef.current?.roots ?? roots).filter(
                              (item) => item.path !== root.path,
                            ),
                          )
                        }
                        className="text-[var(--text-muted)] hover:text-[var(--danger)]"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void addRoot('anime')}
                  className="clip-chamfer-sm flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs font-bold hover:border-[var(--accent-secondary)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  添加动画目录
                </button>
                <button
                  type="button"
                  onClick={() => void addRoot('game')}
                  className="clip-chamfer-sm flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs font-bold hover:border-[var(--accent-secondary)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  添加游戏目录
                </button>
                <button
                  type="button"
                  onClick={() => void addRoot('video')}
                  className="clip-chamfer-sm flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs font-bold hover:border-[var(--accent-secondary)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  添加本地视频目录
                </button>
                <button
                  type="button"
                  onClick={() => void handlePruneRoots()}
                  disabled={pruning}
                  title="移除磁盘上已经不存在的目录（外接盘未连接时会保留）"
                  className="clip-chamfer-sm flex items-center gap-1.5 border border-[var(--border-subtle)] px-3 py-2 text-xs font-bold text-[var(--text-muted)] hover:border-[var(--accent-tertiary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${pruning ? 'animate-spin' : ''}`} />
                  清理不存在的目录
                </button>
              </div>
            </ChamferBox>
          )}

          {activeSection === 'cache-dir' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
              <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                元数据缓存目录
              </h2>
              <p className="text-xs text-[var(--text-muted)]">
                留空使用默认位置：
                <span className="font-mono-tech text-[var(--accent-secondary)]">
                  {settings?.defaultMetadataCacheDir}
                </span>
              </p>
              <label className="block space-y-1.5">
                <span className="text-xs font-bold text-[var(--text-muted)]">缓存目录</span>
                <div className="flex flex-wrap gap-2">
                  <input
                    className="clip-chamfer-sm min-w-[200px] flex-1 border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                    placeholder={settings?.defaultMetadataCacheDir ?? ''}
                    value={cacheDir}
                    onChange={(event) => handleCacheDirChange(event.target.value)}
                    onBlur={() => scheduleSave(0)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void pickDirectory('cache')}
                    className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold hover:border-[var(--accent-secondary)]"
                  >
                    浏览…
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handleCacheDirChange('');
                      scheduleSave(0);
                    }}
                    className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    恢复默认
                  </button>
                </div>
              </label>
              <p className="text-xs text-[var(--text-muted)]">
                当前生效：<span className="font-mono-tech">{settings?.metadataCacheDir ?? ''}</span>
                {settings?.metadataCacheDirIsDefault ? '（默认）' : '（自定义）'}
              </p>
            </ChamferBox>
          )}

          {activeSection === 'folders' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                  文件夹一览
                </h2>
                <button
                  type="button"
                  onClick={() => void refreshFolders()}
                  className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold hover:border-[var(--accent-secondary)]"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  刷新
                </button>
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                软件自身用到的目录与资源根目录分开展示；目录不存在时会标灰，点「打开」在资源管理器里定位。
              </p>
              {foldersError && (
                <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-xs">
                  {foldersError}
                </div>
              )}
              {(['app', 'resource'] as const).map((kind) => {
                const rows = folders.filter((folder) => folder.kind === kind);
                return (
                  <div key={kind} className="space-y-2">
                    <h3 className="text-xs font-extrabold tracking-wider text-[var(--accent-secondary)] uppercase">
                      {kind === 'app' ? '软件文件夹' : '资源文件夹'}
                    </h3>
                    {rows.length === 0 ? (
                      <p className="text-xs text-[var(--text-muted)]">尚未配置。</p>
                    ) : (
                      <ul className="space-y-1.5">
                        {rows.map((folder) => (
                          <li
                            key={folder.key}
                            className="clip-chamfer-sm flex items-center gap-3 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs"
                          >
                            <span className="w-28 shrink-0 font-bold text-[var(--text-primary)]">
                              {folder.label}
                            </span>
                            <span
                              className={`font-mono-tech min-w-0 flex-1 truncate ${
                                folder.exists ? 'text-[var(--text-muted)]' : 'opacity-45'
                              }`}
                              title={folder.path}
                            >
                              {folder.path}
                            </span>
                            <button
                              type="button"
                              disabled={!folder.exists}
                              onClick={() => void handleOpenFolder(folder.path)}
                              className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-bold hover:border-[var(--accent-secondary)] disabled:opacity-40"
                            >
                              <FolderOpen className="h-3 w-3" />
                              打开
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </ChamferBox>
          )}

          {activeSection === 'player-settings' && <PlayerSettingsCenter mode="page" />}

          {activeSection === 'player' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-4">
              <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                播放方式
              </h2>
              <div className="flex flex-wrap gap-2">
                {(
                  [
                    { value: 'embedded', label: '内嵌播放器（libmpv）' },
                    { value: 'external', label: '外部 / 系统默认播放器' },
                  ] as const
                ).map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => handlePlaybackModeChange(option.value)}
                    className={`clip-chamfer-sm border px-3.5 py-2 text-xs font-bold transition ${
                      playbackMode === option.value
                        ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                内嵌播放器使用应用内置的 libmpv
                引擎，在窗口内播放并支持进度、音轨与字幕控制；外部播放器继续使用下方配置（留空即系统默认关联程序）。修改后自动保存，下次播放生效。
              </p>

              <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                外部播放器配置
              </h2>
              <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                留空即使用系统默认播放器：按 .mkv
                等扩展名查注册表里的默认打开方式，直接启动关联程序。 若该程序是 PotPlayer / VLC /
                mpv / MPC-HC(BE)，会自动带上断点续播参数；其他程序无法跳转，播放会从头开始。
              </p>

              <label className="block space-y-1.5">
                <span className="text-xs font-bold text-[var(--text-muted)]">播放器路径</span>
                <div className="flex flex-wrap gap-2">
                  <input
                    className="clip-chamfer-sm min-w-[220px] flex-1 border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                    placeholder="例如 C:\Program Files\mpv\mpv.exe"
                    value={playerPath}
                    onChange={(event) => handlePlayerPathChange(event.target.value)}
                    onBlur={() => scheduleSave(0)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setPicker('player')}
                    className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold hover:border-[var(--accent-secondary)]"
                  >
                    浏览…
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handlePlayerPathChange('');
                      scheduleSave(0);
                    }}
                    className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    清除
                  </button>
                </div>
              </label>
              <p className="font-mono-tech text-xs text-[var(--text-muted)]">
                {settings?.playerPath ? `当前：${settings.playerPath}` : '当前：未配置'}
              </p>

              <label className="block space-y-1.5">
                <span className="text-xs font-bold text-[var(--text-muted)]">
                  启动参数模板（断点续播）
                </span>
                <input
                  className="font-mono-tech clip-chamfer-sm w-full border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                  placeholder='例如 "{file}" /seek={seconds} /new'
                  value={playerArgs}
                  onChange={(event) => handlePlayerArgsChange(event.target.value)}
                  onBlur={() => scheduleSave(0)}
                />
              </label>

              <div className="flex flex-wrap gap-2">
                {ARGS_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => handlePlayerArgsChange(preset.value, true)}
                    className={`clip-skew-badge border px-3 py-1 text-xs font-bold transition ${
                      playerArgs === preset.value
                        ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                <span className="font-mono-tech text-[var(--accent-secondary)]">{'{file}'}</span>{' '}
                换成视频路径，
                <span className="font-mono-tech text-[var(--accent-secondary)]">
                  {'{seconds}'}
                </span>{' '}
                换成已看秒数。PotPlayer 必须写成{' '}
                <span className="font-mono-tech">
                  /new &quot;{'{file}'}&quot; /seek={'{seconds}'}
                </span>
                。
              </p>
            </ChamferBox>
          )}

          {activeSection === 'plugins' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                  插件系统（{plugins?.plugins.length ?? 0}）
                </h2>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void refreshPlugins()}
                    className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold hover:border-[var(--accent-secondary)]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    刷新
                  </button>
                  <button
                    type="button"
                    onClick={() => void pickDirectory('plugin')}
                    disabled={pluginBusy !== null}
                    className="clip-chamfer-sm bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-45"
                  >
                    安装插件…
                  </button>
                </div>
              </div>

              <label className="block space-y-1.5">
                <span className="text-xs font-bold text-[var(--text-muted)]">
                  插件根目录（留空使用默认）
                </span>
                <div className="flex flex-wrap gap-2">
                  <input
                    className="clip-chamfer-sm min-w-[200px] flex-1 border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                    placeholder={settings?.defaultPluginsDir ?? ''}
                    value={pluginsDir}
                    onChange={(event) => handlePluginsDirChange(event.target.value)}
                    onBlur={() => scheduleSave(0)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.currentTarget.blur();
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void pickDirectory('plugins')}
                    className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs font-bold"
                  >
                    浏览…
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      handlePluginsDirChange('');
                      scheduleSave(0);
                    }}
                    className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs font-bold text-[var(--text-muted)]"
                  >
                    恢复默认
                  </button>
                </div>
              </label>
              <p className="text-xs text-[var(--text-muted)]">
                当前生效：<span className="font-mono-tech">{plugins?.root ?? ''}</span>
                （修改后自动保存并生效）
              </p>

              {!plugins || plugins.plugins.length === 0 ? (
                <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                  还没有插件。
                </div>
              ) : (
                <div className="space-y-3">
                  {plugins.plugins.map((plugin) => (
                    <div
                      key={plugin.id}
                      className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3.5 space-y-2"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <strong className="text-sm text-[var(--text-primary)]">
                              {plugin.name}
                            </strong>
                            <span className="font-mono-tech text-xs text-[var(--text-muted)]">
                              v{plugin.version}
                            </span>
                            <StatusBadge tone={plugin.kind === 'ui' ? 'primary' : 'clash'}>
                              {plugin.kind === 'ui' ? 'UI' : '能力'}
                            </StatusBadge>
                            <StatusBadge tone={plugin.enabled ? 'ok' : 'neutral'}>
                              {plugin.enabled ? '已启用' : '未启用'}
                            </StatusBadge>
                            {!plugin.installed && <StatusBadge tone="warn">未安装</StatusBadge>}
                          </div>
                          <div className="font-mono-tech text-[11px] text-[var(--text-muted)]">
                            {plugin.id} · API {plugin.apiVersion || '?'}
                            {plugin.permissions.length > 0 &&
                              ` · 权限：${plugin.permissions.join('、')}`}
                            {plugin.capabilities.length > 0 &&
                              ` · 能力：${plugin.capabilities.join('、')}`}
                            {plugin.mount && ` · 挂载点：${plugin.mount}`}
                          </div>
                          {plugin.error && (
                            <div className="text-xs font-bold text-[var(--danger)]">
                              {plugin.error}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5">
                          {plugin.installed ? (
                            <>
                              <button
                                type="button"
                                onClick={() => void handleTogglePlugin(plugin.id, !plugin.enabled)}
                                disabled={pluginBusy !== null || plugin.error !== null}
                                className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-bold hover:border-[var(--accent-secondary)] disabled:opacity-40"
                              >
                                {plugin.enabled ? '禁用' : '启用'}
                              </button>
                              {plugin.kind === 'capability' && plugin.enabled && (
                                <button
                                  type="button"
                                  onClick={() => openInvoke(plugin)}
                                  disabled={pluginBusy !== null}
                                  className="clip-chamfer-sm border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-2.5 py-1 text-xs font-bold"
                                >
                                  运行…
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void handleUninstallPlugin(plugin.id)}
                                disabled={pluginBusy !== null}
                                className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs font-bold text-[var(--danger)] hover:border-[var(--danger)] disabled:opacity-40"
                              >
                                卸载
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void handleInstallPlugin(plugin.dir)}
                              disabled={pluginBusy !== null || plugin.error !== null}
                              className="clip-chamfer-sm bg-[var(--accent-primary)] px-2.5 py-1 text-xs font-bold text-[var(--text-on-primary)]"
                            >
                              安装
                            </button>
                          )}
                        </div>
                      </div>

                      {invokingId === plugin.id && (
                        <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                          <textarea
                            className="font-mono-tech clip-chamfer-sm w-full border border-[var(--border-subtle)] bg-[var(--bg-deep)] p-2.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                            rows={3}
                            value={invokeInput}
                            onChange={(event) => setInvokeInput(event.target.value)}
                            spellCheck={false}
                          />
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => void handleInvoke(plugin.id)}
                              disabled={invoking}
                              className="clip-chamfer-sm inline-flex items-center gap-1 bg-[var(--accent-primary)] px-3 py-1 text-xs font-bold text-[var(--text-on-primary)]"
                            >
                              <Play className="h-3 w-3 fill-current" />
                              {invoking ? '执行中…' : '执行'}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setInvokingId(null);
                                setInvokeResult(null);
                                setInvokeError(null);
                              }}
                              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-bold"
                            >
                              收起
                            </button>
                          </div>
                          {invokeError && (
                            <div className="text-xs font-bold text-[var(--danger)]">
                              {invokeError}
                            </div>
                          )}
                          {invokeResult && (
                            <div className="space-y-2 text-xs">
                              <div className="font-mono-tech text-[var(--text-muted)]">
                                耗时 {invokeResult.durationMs} ms · 指令预算 {invokeResult.fuelUsed}
                              </div>
                              <pre className="font-mono-tech clip-chamfer-sm overflow-x-auto border border-[var(--border-subtle)] bg-[var(--bg-deep)] p-2.5 text-[11px]">
                                {JSON.stringify(invokeResult.output, null, 2)}
                              </pre>
                              {invokeResult.logs.length > 0 && (
                                <pre className="font-mono-tech clip-chamfer-sm overflow-x-auto border border-[var(--border-subtle)] bg-[var(--bg-deep)] p-2.5 text-[11px] text-[var(--accent-secondary)]">
                                  {invokeResult.logs.join('\n')}
                                </pre>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </ChamferBox>
          )}

          {activeSection === 'theme' && (
            <ThemeStudio
              activeThemeId={activeThemeId}
              surfaceMode={surfaceMode}
              customTokens={customTokens}
              onSelectTheme={onSelectTheme}
              onChangeSurfaceMode={onChangeSurfaceMode}
              onChangeCustomTokens={onChangeCustomTokens}
            />
          )}

          {activeSection === 'nsfw' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-4">
              <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                成人内容过滤（NSFW）
              </h2>
              <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                开启后会隐藏标记为成人内容的条目。判定依据依次是 Bangumi 的 nsfw
                标记、条目标签与下方人工裁定。尚未判定的条目照常显示。已自动判定的条目可在左侧
                「成人内容 → 条目管理」里随时改判或恢复自动判定。
              </p>
              <div className="flex items-center justify-between gap-4 border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <span className="text-xs font-bold text-[var(--text-primary)]">
                  隐藏标记为成人内容的条目（条目库与分类页右上角 H 钮可随时切换）
                </span>
                <TechSwitch
                  checked={hideNsfw}
                  onCheckedChange={handleHideNsfwChange}
                  label="隐藏成人内容"
                />
              </div>

              <div className="flex items-center justify-between pt-2">
                <h3 className="text-xs font-extrabold text-[var(--text-primary)]">
                  待人工裁定（{nsfwPending.length}）
                </h3>
                <button
                  type="button"
                  onClick={() => void handleRescanNsfw()}
                  disabled={nsfwBusy}
                  className="clip-chamfer-sm border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3 py-1.5 text-xs font-bold disabled:opacity-45"
                >
                  {nsfwBusy ? '处理中…' : '按已有元数据判定'}
                </button>
              </div>
              {nsfwNotice && <p className="text-xs text-[var(--accent-secondary)]">{nsfwNotice}</p>}
              {nsfwPending.length === 0 ? (
                <div className="py-4 text-center text-xs text-[var(--text-muted)]">
                  没有待裁定的条目。
                </div>
              ) : (
                <>
                  <ul className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                    {nsfwPending.map((item) => (
                      <li
                        key={item.id}
                        className="clip-chamfer-sm flex items-center justify-between border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs"
                      >
                        <label className="flex cursor-pointer items-center gap-2 font-semibold">
                          <input
                            type="checkbox"
                            checked={nsfwPicked.includes(item.id)}
                            onChange={(event) =>
                              setNsfwPicked((picked) =>
                                event.target.checked
                                  ? [...picked, item.id]
                                  : picked.filter((id) => id !== item.id),
                              )
                            }
                            className="accent-[var(--accent-primary)]"
                          />
                          {item.title}
                        </label>
                        <StatusBadge
                          tone={
                            item.kind === 'anime'
                              ? 'primary'
                              : item.kind === 'video'
                                ? 'ok'
                                : 'clash'
                          }
                        >
                          {item.kind === 'anime'
                            ? '动画'
                            : item.kind === 'video'
                              ? '本地视频'
                              : '游戏'}
                        </StatusBadge>
                      </li>
                    ))}
                  </ul>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void applyNsfwSelection(false)}
                      disabled={nsfwBusy || nsfwPicked.length === 0}
                      className="clip-chamfer-sm bg-[var(--accent-primary)] px-3 py-1.5 text-xs font-bold text-[var(--text-on-primary)] disabled:opacity-40"
                    >
                      勾选的标为相关内容（{nsfwPicked.length}）
                    </button>
                    <button
                      type="button"
                      onClick={() => void applyNsfwSelection(true)}
                      disabled={nsfwBusy}
                      className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold"
                    >
                      勾选标为相关内容，其余标为正常
                    </button>
                  </div>
                </>
              )}
            </ChamferBox>
          )}

          {activeSection === 'nsfw-items' && <NsfwItemManager />}

          {activeSection === 'window' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-4">
              <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                窗口与系统托盘
              </h2>
              <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                留驻托盘后应用仍在后台运行：播放会话轮询、进度回写与连播会继续工作。
                要彻底退出，右键托盘图标选「退出」，或取消下面的选项后再关窗口。
              </p>
              <div className="flex items-center justify-between gap-4 border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <span className="text-xs font-bold text-[var(--text-primary)]">
                  关闭主窗口时留驻托盘（取消勾选则关闭即退出应用）
                </span>
                <TechSwitch
                  checked={closeToTray}
                  onCheckedChange={handleCloseToTrayChange}
                  label="关闭主窗口时留驻托盘"
                />
              </div>
            </ChamferBox>
          )}

          {activeSection === 'cache-stats' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                  元数据缓存统计
                </h2>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void refreshCache()}
                    className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold"
                  >
                    刷新
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleClearCache()}
                    disabled={cacheBusy}
                    className="clip-chamfer-sm inline-flex items-center gap-1 bg-[var(--danger)] px-3 py-1.5 text-xs font-bold text-white disabled:opacity-45"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {cacheBusy ? '清理中…' : '清空缓存'}
                  </button>
                </div>
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                每个 Bangumi 条目的资料缓存一个目录；清空只删缓存，不影响条目与进度。
              </p>
              <p className="font-mono-tech text-xs text-[var(--text-muted)]">
                目录：{cache?.dir ?? '读取中…'}
              </p>
              <p className="font-mono-tech text-xs font-bold text-[var(--accent-secondary)]">
                当前占用：{cache ? formatBytes(cache.totalBytes) : '—'} · {cache?.subjectDirs ?? 0}{' '}
                个条目 · {cache?.fileCount ?? 0} 个文件
              </p>
            </ChamferBox>
          )}

          {activeSection === 'progress' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                  孤立进度清理
                </h2>
                <button
                  type="button"
                  onClick={() => void handleCleanupProgress()}
                  disabled={progressBusy}
                  className="clip-chamfer-sm bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-extrabold text-[var(--text-on-primary)] disabled:opacity-45"
                >
                  {progressBusy ? '清理中…' : '清理孤立进度'}
                </button>
              </div>
              <p className="text-xs leading-relaxed text-[var(--text-muted)]">
                补齐缺失集、换压制组或重命名之后，旧集号会留在进度表里。清理会逐条扫描动画目录，删掉磁盘上已不存在的集号对应的进度。只删进度记录：条目、Bangumi
                绑定与磁盘文件都不动。
              </p>
            </ChamferBox>
          )}

          {activeSection === 'logs' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                  运行日志
                </h2>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void handleOpenLogDir()}
                    className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    打开目录
                  </button>
                  <button
                    type="button"
                    onClick={() => void refreshLogs()}
                    className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold"
                  >
                    刷新
                  </button>
                </div>
              </div>
              <p className="text-xs text-[var(--text-muted)]">
                单文件上限 {formatBytes(logs?.maxBytes ?? 0)}，保留最近 {logs?.keepFiles ?? 0}{' '}
                个归档。目录：<span className="font-mono-tech">{logs?.dir ?? '读取中…'}</span>
              </p>
              {logs && logs.files.length > 0 ? (
                <ul className="space-y-1.5">
                  {logs.files.map((file) => (
                    <li
                      key={file.name}
                      className="clip-chamfer-sm flex items-center justify-between border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs"
                    >
                      <span className="font-mono-tech font-bold text-[var(--text-primary)]">
                        {file.name}
                      </span>
                      <span className="font-mono-tech text-[var(--text-muted)]">
                        {formatBytes(file.sizeBytes)} · {file.modifiedAt}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="py-4 text-center text-xs text-[var(--text-muted)]">
                  还没有日志文件。
                </div>
              )}
            </ChamferBox>
          )}

          {activeSection === 'about' && (
            <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
                  关于 HASHITA & 检查更新
                </h2>
                <button
                  type="button"
                  onClick={() => void handleCheckUpdate()}
                  disabled={updateBusy}
                  className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3.5 py-1.5 text-xs font-bold"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${updateBusy ? 'animate-spin' : ''}`} />
                  {updateBusy ? '检查中…' : '检查更新'}
                </button>
              </div>
              <p className="font-mono-tech text-xs text-[var(--text-muted)]">
                当前版本 {version ? `v${version}` : '—'}
                {update ? ` · 最新版本 v${update.latestVersion}` : ''}
              </p>
              {updateError && (
                <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-xs">
                  {updateError}
                </div>
              )}
              {update && !update.hasUpdate && !updateError && (
                <p className="text-xs text-[var(--ok)]">
                  已是最新版本。软件不会自动下载或安装更新。
                </p>
              )}
              {update?.hasUpdate && (
                <div className="clip-chamfer-sm flex flex-wrap items-center justify-between gap-3 border border-[var(--accent-tertiary)] bg-[var(--warn-soft)] px-3.5 py-2.5 text-xs">
                  <span>
                    发现新版本 v{update.latestVersion}
                    {update.autoInstall ? '，可直接下载安装。' : '，需到发布页下载安装包。'}
                  </span>
                  <div className="flex items-center gap-2">
                    {update.autoInstall && (
                      <button
                        type="button"
                        onClick={() => void handleInstallUpdate()}
                        disabled={installing}
                        className="clip-chamfer-sm inline-flex items-center gap-1 bg-[var(--accent-primary)] px-3 py-1 font-extrabold text-[var(--text-on-primary)]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        {installing ? '下载中…' : '下载并安装'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void openExternal(update.releaseUrl)}
                      className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 font-bold"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      打开发布页
                    </button>
                  </div>
                </div>
              )}
              {installing && (
                <p className="font-mono-tech text-xs text-[var(--accent-secondary)]">
                  {updateProgress
                    ? `已下载 ${formatBytes(updateProgress.downloaded)}${
                        updateProgress.total ? ` / ${formatBytes(updateProgress.total)}` : ''
                      } · 下载完成后应用会自动退出并由安装程序重启`
                    : '正在准备下载…'}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2.5 text-xs">
                <span className="text-[var(--text-muted)]">
                  项目主页、使用说明与问题反馈都在 GitHub 仓库。
                </span>
                <button
                  type="button"
                  onClick={() => void handleOpenUrl(PROJECT_HOME_URL)}
                  className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  前往 GitHub 仓库
                </button>
              </div>
              {update?.hasUpdate && update.notes && (
                <p className="whitespace-pre-wrap text-xs text-[var(--text-muted)]">
                  {update.notes}
                </p>
              )}
            </ChamferBox>
          )}
        </div>
      </div>

      {picker === 'player' && (
        <ExePicker
          title={PICKER_TITLE.player}
          initialPath={playerPath}
          onPick={(path) => handlePick('player', path)}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}
