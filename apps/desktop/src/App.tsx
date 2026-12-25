import { getCurrentWindow } from '@tauri-apps/api/window';
import { relaunch } from '@tauri-apps/plugin-process';
import { Upload } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import {
  bangumiAccount,
  checkUpdate,
  getItemAutoNext,
  importDrop,
  importTargets,
  installUpdate,
  openExternal,
  playNextEpisode,
  subscribeAppEvents,
  subscribeUpdateProgress,
  uiReady,
} from './api';
import type { AccountInfo, ImportTargets, UpdateCheck, UpdateProgress } from './api';
import ImportTargetDialog from './components/ImportTargetDialog';
import IssueBanner from './components/IssueBanner';
import UpdatePrompt from './components/UpdatePrompt';
import PlayerPage from './components/player/PlayerPage';
import AppNav, { type LibraryPresetShortcut, type NavTarget } from './components/ui/AppNav';
import WindowChrome from './components/ui/WindowChrome';
import AccountPage from './pages/AccountPage';
import CategoriesPage from './pages/CategoriesPage';
import ItemDetailPage from './pages/ItemDetailPage';
import LibraryPage from './pages/LibraryPage';
import SettingsPage from './pages/SettingsPage';
import SyncPage from './pages/SyncPage';
import {
  applyTheme,
  loadCustomTokens,
  loadSavedSurfaceMode,
  loadSavedThemeId,
  saveCustomTokens,
  type CustomClashTokens,
  type SurfaceMode,
} from './theme/themes';

type View = { name: NavTarget } | { name: 'detail'; id: string; from: 'library' | 'categories' };

function importKindLabel(kind: 'anime' | 'game' | 'video' | null): string {
  if (kind === 'anime') return '动画';
  if (kind === 'game') return '游戏';
  if (kind === 'video') return '本地视频';
  return '资源';
}

export default function App() {
  const [view, setView] = useState<View>({ name: 'library' });
  // 内嵌播放器以全窗口透明浮层呈现：视频由 libmpv 渲染在 WebView2 下方。
  const [playerItemId, setPlayerItemId] = useState<string | null>(null);
  const [libraryVersion, setLibraryVersion] = useState(0);
  const [themeId, setThemeId] = useState<string>(() => loadSavedThemeId());
  // 侧栏收起状态：跟着用户走，下次启动保持。
  const [navCollapsed, setNavCollapsed] = useState(
    () => window.localStorage.getItem('hashita.navCollapsed') === '1',
  );
  const [surfaceMode, setSurfaceMode] = useState<SurfaceMode>(() => loadSavedSurfaceMode());
  const [customTokens, setCustomTokens] = useState<CustomClashTokens | null>(() =>
    loadCustomTokens(),
  );
  const [shortcutState, setShortcutState] = useState<
    (LibraryPresetShortcut & { nonce: number }) | null
  >(null);
  const [settingsSectionState, setSettingsSectionState] = useState<{
    key: string;
    nonce: number;
  } | null>(null);

  // 拖入导入：拖拽中显示遮罩，导入中显示进度，结束后弹出结果。
  const [dragging, setDragging] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [importIssues, setImportIssues] = useState<string[]>([]);

  // 侧栏顶部的账号卡：未授权时退回应用品牌。
  const [account, setAccount] = useState<AccountInfo | null>(null);
  // 头像加载失败（外链被 CSP 拦或图片 404）时退回字母块，避免出现破图。
  const [avatarFailed, setAvatarFailed] = useState(false);
  // 启动时的静默检查结果：顶栏横幅 + 首次弹窗（弹窗关闭后本次运行不再弹）。
  const [updateNotice, setUpdateNotice] = useState<UpdateCheck | null>(null);
  /** 更新弹窗当前展示的版本；null 表示不显示。 */
  const [updatePrompt, setUpdatePrompt] = useState<UpdateCheck | null>(null);
  // 下载安装由 App 统一驱动：顶栏横幅和弹窗共用同一份进度与状态。
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [installProgress, setInstallProgress] = useState<UpdateProgress | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  /** 拖入时存在多个候选根目录，暂存路径等待用户选择。 */
  const [importChoice, setImportChoice] = useState<{
    paths: string[];
    targets: ImportTargets;
  } | null>(null);

  const handleSelectTheme = useCallback(
    (nextId: string) => {
      setThemeId(nextId);
      applyTheme(nextId, customTokens, surfaceMode);
    },
    [customTokens, surfaceMode],
  );

  const handleChangeSurfaceMode = useCallback(
    (nextMode: SurfaceMode) => {
      setSurfaceMode(nextMode);
      applyTheme(themeId, customTokens, nextMode);
    },
    [themeId, customTokens],
  );

  const handleChangeCustomTokens = useCallback(
    (nextCustom: CustomClashTokens | null) => {
      const normalized =
        nextCustom && Object.keys(nextCustom).length > 0 ? { ...nextCustom } : null;
      setCustomTokens(normalized);
      saveCustomTokens(normalized);
      applyTheme(themeId, normalized, surfaceMode);
    },
    [themeId, surfaceMode],
  );

  useEffect(() => {
    window.localStorage.setItem('hashita.navCollapsed', navCollapsed ? '1' : '0');
  }, [navCollapsed]);

  // 启动后延迟检查更新：开发构建（vite dev）里本地版本必然落后，故跳过。
  useEffect(() => {
    if (!import.meta.env.PROD) return;
    const timer = window.setTimeout(() => {
      checkUpdate()
        .then((result) => {
          if (result.hasUpdate) {
            setUpdateNotice(result);
            setUpdatePrompt(result);
          }
        })
        .catch(() => undefined);
    }, 6000);
    return () => window.clearTimeout(timer);
  }, []);

  const bumpLibrary = useCallback(() => setLibraryVersion((value) => value + 1), []);

  // 安装期间订阅下载进度；关弹窗也不影响，顶栏横幅会接着显示。
  useEffect(() => {
    if (!installingUpdate) return;
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void subscribeUpdateProgress((progress) => setInstallProgress(progress)).then((unlisten) => {
      if (cancelled) unlisten();
      else dispose = unlisten;
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [installingUpdate]);

  /** 下载 → 验签 → 静默安装 → 自动重启到新版本。 */
  const handleInstallUpdate = useCallback(async () => {
    if (installingUpdate) return;
    setInstallingUpdate(true);
    setInstallError(null);
    setInstallProgress(null);
    try {
      await installUpdate();
      try {
        await relaunch();
      } catch {
        setInstallError('更新已安装，但自动重启失败，请手动重启 HASHITA。');
        setInstallingUpdate(false);
      }
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : String(err));
      setInstallingUpdate(false);
    }
  }, [installingUpdate]);

  const reloadAccount = useCallback(() => {
    bangumiAccount()
      .then((info) => {
        setAccount(info);
        setAvatarFailed(false);
      })
      .catch((error: unknown) => console.warn('读取 Bangumi 账号失败', error));
  }, []);

  useEffect(() => {
    reloadAccount();
  }, [reloadAccount]);

  // 回到窗口 / 切回前台时重读账号：开代理后不必重启，切一下窗口卡片就会更新。
  useEffect(() => {
    const onFocus = () => reloadAccount();
    const onVisible = () => {
      if (document.visibilityState === 'visible') reloadAccount();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [reloadAccount]);

  /** 真正执行导入：落到用户选定的根目录。 */
  const runImport = useCallback(
    async (paths: string[], rootId: string) => {
      setImporting(true);
      setImportNotice(null);
      setImportIssues([]);
      try {
        const report = await importDrop(paths, rootId);
        const lines = report.imported.map(
          (item) => `${item.name} → ${importKindLabel(item.kind)}目录`,
        );
        if (report.imported.length > 0) {
          setImportNotice(`已导入 ${report.imported.length} 项，正在刷新目录…`);
          window.localStorage.setItem('hashita.importRoot', rootId);
          bumpLibrary();
        }
        setImportIssues([...lines, ...report.skipped, ...report.failed]);
        if (
          report.imported.length === 0 &&
          report.skipped.length === 0 &&
          report.failed.length === 0
        ) {
          setImportNotice('没有识别到可导入的内容。');
        }
      } catch (err) {
        setImportNotice(null);
        setImportIssues([err instanceof Error ? err.message : String(err)]);
      } finally {
        setImporting(false);
      }
    },
    [bumpLibrary],
  );

  const handleDrop = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      setImporting(true);
      setImportNotice(null);
      setImportIssues([]);
      try {
        const targets = await importTargets(paths);
        if (targets.roots.length === 0) {
          setImportIssues([
            targets.kind
              ? `没有可用的${importKindLabel(targets.kind)}目录，请先在设置里添加。`
              : '还没有配置资源目录，请先在设置里添加。',
          ]);
          setImporting(false);
          return;
        }
        // 无论候选多少都先确认：拖入即搬运不可逆，必须让用户点头并看清目标目录。
        setImporting(false);
        setImportChoice({ paths, targets });
      } catch (err) {
        setImportNotice(null);
        setImportIssues([err instanceof Error ? err.message : String(err)]);
        setImporting(false);
      }
    },
    [runImport],
  );

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;

    getCurrentWindow()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === 'enter') {
          setDragging(payload.paths.length > 0);
        } else if (payload.type === 'over') {
          // 保持当前状态
        } else if (payload.type === 'drop') {
          setDragging(false);
          if (payload.paths.length > 0) void handleDrop(payload.paths);
        } else {
          setDragging(false);
        }
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      })
      .catch((error: unknown) => console.warn('注册拖放监听失败', error));

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [handleDrop]);

  useEffect(() => {
    uiReady().catch((error: unknown) => console.warn('界面就绪打点失败', error));
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    subscribeAppEvents((envelope) => {
      if (envelope.topic.startsWith('library:item:') || envelope.topic === 'scanner:job:finished') {
        bumpLibrary();
      }
      if (envelope.topic === 'bangumi:auth:changed') {
        reloadAccount();
      }
      // 外部播放器的连播放在 App 层：切换页面也继续播放下一集。
      // 内嵌播放器（embedded=true）的自动连播由播放器浮层按本地播放列表驱动，
      // 不使用外部轮询会话的 legacy player:session:finished 事件。
      if (envelope.topic === 'player:session:finished') {
        if (envelope.payload['embedded'] === true) return;
        const itemId = String(envelope.payload['itemId'] ?? '');
        const episode = Number(envelope.payload['episode']);
        if (itemId === '' || !Number.isFinite(episode)) return;
        // 自动连播改为条目级设置（持久化在条目库）：按当前条目读取生效值。
        getItemAutoNext(itemId)
          .then((enabled) => {
            if (!enabled) return null;
            return playNextEpisode(itemId, episode);
          })
          .then((session) => {
            if (session === null) return;
            if (!session) console.warn('已是最后一集，连播结束');
          })
          .catch((error: unknown) => console.warn('连播失败', error));
      }
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      })
      .catch((error: unknown) => {
        console.warn('订阅主干道事件失败', error);
      });

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [bumpLibrary, reloadAccount]);

  const activeNav: NavTarget = view.name === 'detail' ? view.from : view.name;

  function handleNavigate(target: NavTarget) {
    setShortcutState(null);
    if (target !== 'settings') {
      setSettingsSectionState(null);
    }
    setView({ name: target });
  }

  function handleOpenThemeSettings() {
    setSettingsSectionState({ key: 'theme', nonce: Date.now() });
    setView({ name: 'settings' });
  }

  function handleLibraryShortcut(shortcut: LibraryPresetShortcut) {
    setShortcutState({ ...shortcut, nonce: Date.now() });
    setView({ name: 'library' });
  }

  return (
    <div
      className={`flex h-screen w-screen flex-col overflow-hidden text-[var(--text-primary)] ${
        playerItemId ? 'bg-transparent' : 'hashita-grid-bg'
      }`}
    >
      <div className={playerItemId ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
        <WindowChrome
          activeThemeId={themeId}
          surfaceMode={surfaceMode}
          hasCustomTokens={Boolean(customTokens && Object.keys(customTokens).length > 0)}
          onSelectTheme={handleSelectTheme}
          onToggleSurfaceMode={() =>
            handleChangeSurfaceMode(surfaceMode === 'dark' ? 'light' : 'dark')
          }
          onResetCustomTokens={() => handleChangeCustomTokens(null)}
          onOpenThemeSettings={handleOpenThemeSettings}
          updateNotice={updateNotice}
          onOpenRelease={(url) => void openExternal(url)}
          onOpenUpdateDetails={() => setUpdatePrompt(updateNotice)}
          onInstallUpdate={() => void handleInstallUpdate()}
          installingUpdate={installingUpdate}
          updateProgress={installProgress}
          onDismissUpdate={() => setUpdateNotice(null)}
        />

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <AppNav
            activeNav={activeNav}
            account={account}
            avatarFailed={avatarFailed}
            onAvatarError={() => setAvatarFailed(true)}
            onNavigate={handleNavigate}
            onLibraryShortcut={handleLibraryShortcut}
            activeShortcut={
              shortcutState ? { kind: shortcutState.kind, status: shortcutState.status } : null
            }
            collapsed={navCollapsed}
            onToggleCollapsed={() => setNavCollapsed((value) => !value)}
          />

          <main
            className={`min-h-0 min-w-0 flex-1 px-6 py-5 ${
              view.name === 'settings' ? 'overflow-hidden' : 'overflow-y-auto'
            }`}
          >
            <div
              className={
                view.name === 'settings'
                  ? 'mx-auto flex h-full min-h-0 max-w-[1440px] flex-col'
                  : 'mx-auto max-w-[1440px]'
              }
            >
              {view.name === 'library' && (
                <LibraryPage
                  version={libraryVersion}
                  presetShortcut={shortcutState}
                  onOpen={(id) => setView({ name: 'detail', id, from: 'library' })}
                  onConfigure={() => setView({ name: 'settings' })}
                  onOpenPlayer={setPlayerItemId}
                />
              )}
              {view.name === 'detail' && (
                <ItemDetailPage
                  id={view.id}
                  onBack={() =>
                    setView(
                      view.from === 'categories' ? { name: 'categories' } : { name: 'library' },
                    )
                  }
                  onChanged={bumpLibrary}
                  onOpenPlayer={setPlayerItemId}
                />
              )}
              {view.name === 'categories' && (
                <CategoriesPage
                  onOpen={(id) => setView({ name: 'detail', id, from: 'categories' })}
                />
              )}
              {view.name === 'sync' && <SyncPage />}
              {view.name === 'account' && (
                <AccountPage
                  onChanged={reloadAccount}
                  onAccountLoaded={(info) => {
                    setAccount(info);
                    setAvatarFailed(false);
                  }}
                />
              )}
              {view.name === 'settings' && (
                <SettingsPage
                  activeThemeId={themeId}
                  surfaceMode={surfaceMode}
                  customTokens={customTokens}
                  requestedSection={settingsSectionState}
                  onSelectTheme={handleSelectTheme}
                  onChangeSurfaceMode={handleChangeSurfaceMode}
                  onChangeCustomTokens={handleChangeCustomTokens}
                  onSaved={() => setView({ name: 'library' })}
                />
              )}
            </div>
          </main>
        </div>
      </div>

      {/* 系统文件拖入导入遮罩 */}
      {(dragging || importing) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--scrim)] backdrop-blur-sm">
          <div className="clip-chamfer-lg flex flex-col items-center gap-3 border-2 border-dashed border-[var(--accent-secondary)] bg-[var(--bg-surface)] px-10 py-8 text-center shadow-2xl">
            <div className="clip-chamfer-sm flex h-12 w-12 items-center justify-center bg-[var(--accent-secondary-soft)] text-[var(--accent-secondary)]">
              <Upload className="h-6 w-6" />
            </div>
            <div className="font-display text-lg font-extrabold tracking-wide text-[var(--text-primary)]">
              {importing
                ? '正在识别并搬运…'
                : '松开即可导入：自动识别动画 / 游戏，并剪切到对应根目录'}
            </div>
            <div className="font-mono-tech text-xs text-[var(--text-muted)]">
              DROP IMPORT // FOLDER OR ZIP ARCHIVE
            </div>
          </div>
        </div>
      )}

      {/* 启动检测到新版本：弹窗确认；关闭后顶栏横幅保留，可点「详情」重开 */}
      <UpdatePrompt
        update={updatePrompt}
        onClose={() => setUpdatePrompt(null)}
        onOpenRelease={(url) => void openExternal(url)}
        onInstall={() => void handleInstallUpdate()}
        installing={installingUpdate}
        progress={installProgress}
        error={installError}
      />

      {/* 内嵌播放器：全窗口透明浮层，视频由后端 libmpv 渲染在 WebView2 下方 */}
      {playerItemId && <PlayerPage itemId={playerItemId} onClose={() => setPlayerItemId(null)} />}

      {/* 拖入时有多个候选目录：先选落点 */}
      {importChoice && (
        <ImportTargetDialog
          targets={importChoice.targets}
          count={importChoice.paths.length}
          onCancel={() => setImportChoice(null)}
          onConfirm={(rootPath) => {
            const pending = importChoice;
            setImportChoice(null);
            if (pending) void runImport(pending.paths, rootPath);
          }}
        />
      )}

      {/* 拖入导入结果固定浮层 */}
      {(importNotice || importIssues.length > 0) && (
        <div className="fixed right-5 bottom-5 z-50 flex w-[420px] max-w-[90vw] flex-col gap-2">
          {importNotice && (
            <div className="clip-chamfer-sm flex items-center justify-between gap-3 border border-[var(--ok)] bg-[var(--bg-surface)] px-4 py-2.5 text-xs font-bold shadow-xl">
              <span className="text-[var(--ok)]">{importNotice}</span>
              <button
                type="button"
                onClick={() => setImportNotice(null)}
                className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
              >
                知道了
              </button>
            </div>
          )}
          <IssueBanner
            title="导入结果"
            items={importIssues}
            onDismiss={() => setImportIssues([])}
          />
        </div>
      )}
    </div>
  );
}
