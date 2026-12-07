import { getCurrentWindow } from '@tauri-apps/api/window';
import { Download, Minus, Moon, Palette, RotateCcw, Square, Sun, X } from 'lucide-react';
import { useState } from 'react';

import type { UpdateCheck, UpdateProgress } from '../../api';
import { THEME_PRESETS, type SurfaceMode, type ThemePreset } from '../../theme/themes';

interface WindowChromeProps {
  activeThemeId: string;
  surfaceMode: SurfaceMode;
  hasCustomTokens: boolean;
  onSelectTheme: (themeId: string) => void;
  onToggleSurfaceMode: () => void;
  onResetCustomTokens: () => void;
  onOpenThemeSettings: () => void;
  updateNotice: UpdateCheck | null;
  onOpenRelease: (url: string) => void;
  /** 重新打开更新详情弹窗（横幅上的「详情」）。 */
  onOpenUpdateDetails: () => void;
  /** 直接下载并安装；签名包可用时横幅主按钮走这里。 */
  onInstallUpdate: () => void;
  installingUpdate: boolean;
  updateProgress: UpdateProgress | null;
  onDismissUpdate: () => void;
}

/**
 * 无边框窗口顶栏（WindowChrome）：
 * - 左上角「HASHITA」高张力几何排版标志
 * - 留白区挂载 data-tauri-drag-region 实现原生窗口拖拽与双击最大化
 * - 内置浅色/深色快捷切换 + 和色撞色主题速切浮窗 + 自定义最小化/最大化/关闭按钮
 */
export default function WindowChrome({
  activeThemeId,
  surfaceMode,
  hasCustomTokens,
  onSelectTheme,
  onToggleSurfaceMode,
  onResetCustomTokens,
  onOpenThemeSettings,
  updateNotice,
  onOpenRelease,
  onOpenUpdateDetails,
  onInstallUpdate,
  installingUpdate,
  updateProgress,
  onDismissUpdate,
}: WindowChromeProps) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const installPercent =
    updateProgress && updateProgress.total && updateProgress.total > 0
      ? Math.min(100, Math.round((updateProgress.downloaded / updateProgress.total) * 100))
      : null;

  async function handleMinimize() {
    try {
      await getCurrentWindow().minimize();
    } catch {
      // 浏览器预览下忽略窗口 API 错误
    }
  }

  async function handleToggleMaximize() {
    try {
      await getCurrentWindow().toggleMaximize();
    } catch {
      // 浏览器预览下忽略窗口 API 错误
    }
  }

  async function handleClose() {
    try {
      await getCurrentWindow().close();
    } catch {
      // 浏览器预览下忽略窗口 API 错误
    }
  }

  return (
    <header className="relative z-40 flex h-12 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--chrome-bg)] px-3 select-none">
      {/* 左侧品牌高张力几何排版 + 拖拽区 */}
      <div
        data-tauri-drag-region
        onDoubleClick={() => void handleToggleMaximize()}
        className="flex h-full min-w-0 flex-1 items-center gap-3 pr-4"
      >
        <div
          data-tauri-drag-region
          className="clip-skew-badge flex items-center gap-2 bg-[var(--accent-primary)] px-3 py-1 text-[var(--text-on-primary)]"
        >
          <svg
            aria-hidden="true"
            className="pointer-events-none h-3.5 w-3.5"
            viewBox="0 0 16 16"
            fill="currentColor"
          >
            <polygon points="1,1 5,1 5,6 11,6 11,1 15,1 15,15 11,15 11,10 5,10 5,15 1,15" />
          </svg>
          <span className="font-display pointer-events-none text-sm font-black tracking-[0.22em]">
            HASHITA
          </span>
        </div>

        <div
          data-tauri-drag-region
          className="font-mono-tech hidden items-center gap-2 text-[10px] font-bold tracking-[0.18em] text-[var(--text-muted)] uppercase sm:flex"
        >
          <span className="h-1.5 w-1.5 bg-[var(--accent-secondary)]" />
          <span data-tauri-drag-region>ハシタ // LOCAL ANIME & GALGAME DECK</span>
        </div>
      </div>

      {/* 更新提醒徽标 + 浅色/深色切换 + 主题速切 + 窗口三键 */}
      <div className="flex items-center gap-2">
        {updateNotice && (
          <div className="clip-chamfer-sm flex items-center gap-2 border border-[var(--accent-tertiary)] bg-[var(--warn-soft)] px-2.5 py-1 text-[11px]">
            <Download className="h-3.5 w-3.5 text-[var(--accent-tertiary)]" />
            <span className="font-bold text-[var(--text-primary)]">
              发现新版本 v{updateNotice.latestVersion}
            </span>
            <button
              type="button"
              onClick={onOpenUpdateDetails}
              className="clip-skew-badge border border-[var(--accent-tertiary)] px-2 py-0.5 text-[10px] font-extrabold text-[var(--accent-tertiary)] hover:bg-[var(--accent-tertiary-soft)]"
            >
              详情
            </button>
            {updateNotice.autoInstall ? (
              <button
                type="button"
                onClick={onInstallUpdate}
                disabled={installingUpdate}
                className="clip-skew-badge bg-[var(--accent-tertiary)] px-2 py-0.5 text-[10px] font-extrabold text-[var(--text-on-tertiary)] hover:brightness-110 disabled:opacity-70"
              >
                {installingUpdate
                  ? installPercent === null
                    ? '更新中…'
                    : `更新中 ${installPercent}%`
                  : '立即更新'}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onOpenRelease(updateNotice.releaseUrl)}
                className="clip-skew-badge bg-[var(--accent-tertiary)] px-2 py-0.5 text-[10px] font-extrabold text-[var(--text-on-tertiary)] hover:brightness-110"
              >
                去下载
              </button>
            )}
            <button
              type="button"
              onClick={onDismissUpdate}
              className="text-[10px] font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              忽略
            </button>
          </div>
        )}

        {/* 浅色 / 深色画布速切 */}
        <button
          type="button"
          onClick={onToggleSurfaceMode}
          title={surfaceMode === 'dark' ? '切换为和纸浅色背景' : '切换为深铁夜色背景'}
          aria-label={surfaceMode === 'dark' ? '切换为和纸浅色背景' : '切换为深铁夜色背景'}
          className="clip-chamfer-sm flex h-8 items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-bold text-[var(--text-muted)] transition hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]"
        >
          {surfaceMode === 'dark' ? (
            <>
              <Sun className="h-3.5 w-3.5 text-[var(--accent-tertiary)]" />
              <span className="hidden lg:inline">浅色</span>
            </>
          ) : (
            <>
              <Moon className="h-3.5 w-3.5 text-[var(--accent-secondary)]" />
              <span className="hidden lg:inline">深色</span>
            </>
          )}
        </button>

        {/* 主题切换器 */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setPaletteOpen((prev) => !prev)}
            title="切换和色撞色主题"
            className={`clip-chamfer-sm flex h-8 items-center gap-1.5 border px-2.5 text-xs font-bold transition ${
              paletteOpen
                ? 'border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Palette className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
            <span className="hidden md:inline">和色主题</span>
            {hasCustomTokens && (
              <span className="h-1.5 w-1.5 bg-[var(--accent-secondary)]" title="已应用自定义撞色" />
            )}
          </button>

          {paletteOpen && (
            <>
              <div
                className="fixed inset-0 z-40"
                aria-hidden="true"
                onClick={() => setPaletteOpen(false)}
              />
              <div className="clip-chamfer-md absolute top-10 right-0 z-50 w-80 border border-[var(--border-clash)] bg-[var(--bg-surface)] p-3 shadow-2xl">
                <div className="font-mono-tech mb-2 flex items-center justify-between text-[10px] font-bold tracking-[0.18em] text-[var(--accent-secondary)] uppercase">
                  <span>OKLCH THEME // PRESETS</span>
                  <span>{THEME_PRESETS.length} 套</span>
                </div>

                {/* 明暗基底速切条 */}
                <div className="mb-2.5 grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      if (surfaceMode !== 'dark') onToggleSurfaceMode();
                    }}
                    className={`clip-chamfer-sm flex items-center justify-center gap-1.5 border py-1.5 text-[11px] font-bold transition ${
                      surfaceMode === 'dark'
                        ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Moon className="h-3 w-3" />
                    深铁夜色
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (surfaceMode !== 'light') onToggleSurfaceMode();
                    }}
                    className={`clip-chamfer-sm flex items-center justify-center gap-1.5 border py-1.5 text-[11px] font-bold transition ${
                      surfaceMode === 'light'
                        ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Sun className="h-3 w-3" />
                    和纸浅色
                  </button>
                </div>

                <div className="space-y-1.5">
                  {THEME_PRESETS.map((preset: ThemePreset) => {
                    const active = preset.id === activeThemeId;
                    const baseSwatch = surfaceMode === 'light' ? '#F6F4EE' : preset.swatches[0];
                    const swatches: [string, string, string] = [
                      baseSwatch,
                      preset.swatches[1],
                      preset.swatches[2],
                    ];
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          onSelectTheme(preset.id);
                          setPaletteOpen(false);
                        }}
                        className={`clip-chamfer-sm flex w-full items-center justify-between gap-2 border px-2.5 py-2 text-left transition ${
                          active
                            ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] hover:border-[var(--accent-secondary)]'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-[var(--text-primary)]">
                            {preset.name}
                          </div>
                          <div className="font-mono-tech text-[10px] text-[var(--text-muted)]">
                            {preset.jaName}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {swatches.map((hex, index) => (
                            <span
                              key={`${preset.id}-${index}`}
                              className="h-3.5 w-3.5 border border-[var(--border-subtle)]"
                              style={{ backgroundColor: hex }}
                            />
                          ))}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* 自定义撞色提示与快捷入口 */}
                <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 text-[11px]">
                  {hasCustomTokens ? (
                    <>
                      <span className="font-bold text-[var(--accent-secondary)]">
                        已启用自定义撞色
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={onResetCustomTokens}
                          className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-0.5 font-bold text-[var(--text-muted)] hover:border-[var(--danger)] hover:text-[var(--danger-fg)]"
                        >
                          <RotateCcw className="h-3 w-3" />
                          重置
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setPaletteOpen(false);
                            onOpenThemeSettings();
                          }}
                          className="clip-chamfer-sm bg-[var(--accent-primary)] px-2 py-0.5 font-bold text-[var(--text-on-primary)]"
                        >
                          调色盘
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <span className="text-[var(--text-muted)]">可在设置自由混搭三色撞色</span>
                      <button
                        type="button"
                        onClick={() => {
                          setPaletteOpen(false);
                          onOpenThemeSettings();
                        }}
                        className="clip-chamfer-sm border border-[var(--border-clash)] bg-[var(--bg-panel)] px-2 py-0.5 font-bold text-[var(--text-primary)] hover:border-[var(--accent-primary)]"
                      >
                        自定义撞色
                      </button>
                    </>
                  )}
                </div>
              </div>
            </>
          )}
        </div>

        {/* 自定义最小化 / 最大化 / 关闭按钮 */}
        <div className="ml-1 flex items-center gap-1 border-l border-[var(--border-subtle)] pl-2">
          <button
            type="button"
            aria-label="最小化窗口"
            onClick={() => void handleMinimize()}
            className="clip-chamfer-sm flex h-7 w-8 items-center justify-center text-[var(--text-muted)] transition hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="最大化或还原窗口"
            onClick={() => void handleToggleMaximize()}
            className="clip-chamfer-sm flex h-7 w-8 items-center justify-center text-[var(--text-muted)] transition hover:bg-[var(--bg-surface)] hover:text-[var(--accent-secondary)]"
          >
            <Square className="h-3 w-3" />
          </button>
          <button
            type="button"
            aria-label="关闭窗口"
            onClick={() => void handleClose()}
            className="clip-chamfer-sm flex h-7 w-8 items-center justify-center text-[var(--text-muted)] transition hover:bg-[var(--danger)] hover:text-[var(--text-on-danger)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </header>
  );
}
