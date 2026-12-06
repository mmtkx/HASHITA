import { Moon, Palette, RotateCcw, Shuffle, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  colorToHex,
  computeContrastInk,
  generateRandomClashPalette,
  isValidSixDigitHex,
  normalizeHex,
  resolveEffectiveTokens,
  THEME_PRESETS,
  WAKON_SWATCHES,
  type ClashColorKey,
  type CustomClashTokens,
  type SurfaceMode,
} from '../../theme/themes';
import ChamferBox from './ChamferBox';
import StatusBadge from './StatusBadge';

interface ThemeStudioProps {
  activeThemeId: string;
  surfaceMode: SurfaceMode;
  customTokens: CustomClashTokens | null;
  onSelectTheme: (themeId: string) => void;
  onChangeSurfaceMode: (mode: SurfaceMode) => void;
  onChangeCustomTokens: (tokens: CustomClashTokens | null) => void;
}

const CLASH_CHANNELS: {
  key: ClashColorKey;
  label: string;
  code: string;
  usage: string;
}[] = [
  {
    key: 'accentPrimary',
    label: '主强调色',
    code: 'PRIMARY',
    usage: '主操作按钮 · 动画态 · 标题斜条',
  },
  {
    key: 'accentSecondary',
    label: '撞色点缀',
    code: 'CLASH',
    usage: '撞色描边 · 游戏态 · 进度高光',
  },
  {
    key: 'accentTertiary',
    label: '高亮辅助',
    code: 'ACCENT',
    usage: '角标徽章 · 提示条 · 关键状态',
  },
];

function isDarkInk(inkColor: string): boolean {
  return inkColor.includes('0.16') || inkColor.includes('0.15') || inkColor.includes('0.18');
}

/**
 * 主题与自定义撞色调色盘工作台（ThemeStudio）：
 * - 画布明暗极性切换（深铁夜色 / 和纸浅色）
 * - 4 套预设和色撞色基底切换
 * - 3 通道自定义撞色调色盘（色轮 + HEX 输入 + 传统和色豆 + 随机撞色 + WCAG 文字对比预览）
 */
export default function ThemeStudio({
  activeThemeId,
  surfaceMode,
  customTokens,
  onSelectTheme,
  onChangeSurfaceMode,
  onChangeCustomTokens,
}: ThemeStudioProps) {
  const effectiveTokens = resolveEffectiveTokens(activeThemeId, surfaceMode, customTokens);
  const hasCustom = Boolean(customTokens && Object.keys(customTokens).length > 0);

  const [hexDrafts, setHexDrafts] = useState<Record<ClashColorKey, string>>(() => ({
    accentPrimary: colorToHex(effectiveTokens.accentPrimary, '#F86754'),
    accentSecondary: colorToHex(effectiveTokens.accentSecondary, '#00A3AF'),
    accentTertiary: colorToHex(effectiveTokens.accentTertiary, '#F8B500'),
  }));

  useEffect(() => {
    setHexDrafts({
      accentPrimary: colorToHex(effectiveTokens.accentPrimary, '#F86754'),
      accentSecondary: colorToHex(effectiveTokens.accentSecondary, '#00A3AF'),
      accentTertiary: colorToHex(effectiveTokens.accentTertiary, '#F8B500'),
    });
  }, [
    effectiveTokens.accentPrimary,
    effectiveTokens.accentSecondary,
    effectiveTokens.accentTertiary,
  ]);

  function updateChannelColor(key: ClashColorKey, colorValue: string) {
    const normalized = normalizeHex(colorValue) ?? colorValue;
    onChangeCustomTokens({
      ...(customTokens ?? {}),
      [key]: normalized,
    });
  }

  function handleHexInput(key: ClashColorKey, raw: string) {
    setHexDrafts((prev) => ({ ...prev, [key]: raw }));
    if (isValidSixDigitHex(raw)) {
      const normalized = normalizeHex(raw);
      if (normalized) {
        updateChannelColor(key, normalized);
      }
    }
  }

  function commitHexOrRevert(key: ClashColorKey) {
    const normalized = normalizeHex(hexDrafts[key]);
    if (normalized) {
      updateChannelColor(key, normalized);
      setHexDrafts((prev) => ({ ...prev, [key]: normalized }));
    } else {
      const currentHex = colorToHex(effectiveTokens[key]);
      setHexDrafts((prev) => ({ ...prev, [key]: currentHex }));
    }
  }

  function handleClearChannel(key: ClashColorKey) {
    if (!customTokens) return;
    const next: CustomClashTokens = { ...customTokens };
    delete next[key];
    onChangeCustomTokens(Object.keys(next).length > 0 ? next : null);
  }

  function handleRandomClash() {
    onChangeCustomTokens(generateRandomClashPalette());
  }

  return (
    <div className="space-y-4">
      <ChamferBox cut="md" tone="clash" cornerTicks innerClassName="p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Palette className="h-4 w-4 text-[var(--accent-primary)]" />
            <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
              和色撞色主题方案（OKLCH 感知均匀空间）
            </h2>
          </div>
          <StatusBadge tone={surfaceMode === 'light' ? 'warn' : 'clash'}>
            {surfaceMode === 'light' ? '和纸浅色模式' : '深铁夜色模式'}
          </StatusBadge>
        </div>

        <p className="text-xs text-[var(--text-muted)]">
          全界面色彩基于 <span className="font-mono-tech">oklch()</span> 与{' '}
          <span className="font-mono-tech">color-mix(in oklch, ...)</span> 衍生，支持「深铁夜色 /
          和纸浅色」双画布极性切换及三通道自由撞色。
        </p>

        {/* 1. 画布明暗方案 */}
        <div className="space-y-2">
          <div className="font-mono-tech text-[11px] font-bold tracking-[0.16em] text-[var(--accent-secondary)] uppercase">
            01 // 画布明暗方案（SURFACE POLARITY）
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => onChangeSurfaceMode('dark')}
              className={`clip-chamfer-md flex items-center justify-between gap-3 border p-3.5 text-left transition ${
                surfaceMode === 'dark'
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] hover:border-[var(--accent-secondary)]'
              }`}
            >
              <div className="flex items-center gap-3">
                <span className="clip-chamfer-sm flex h-9 w-9 shrink-0 items-center justify-center border border-white/15 bg-[#141829] text-[#F86754]">
                  <Moon className="h-4 w-4" />
                </span>
                <div>
                  <div className="font-display text-sm font-black text-[var(--text-primary)]">
                    深铁夜色（Dark）
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    高张力霓虹撞色 · 适合暗光沉浸观影与游戏启动台
                  </div>
                </div>
              </div>
              {surfaceMode === 'dark' && <StatusBadge tone="primary">当前</StatusBadge>}
            </button>

            <button
              type="button"
              onClick={() => onChangeSurfaceMode('light')}
              className={`clip-chamfer-md flex items-center justify-between gap-3 border p-3.5 text-left transition ${
                surfaceMode === 'light'
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] hover:border-[var(--accent-secondary)]'
              }`}
            >
              <div className="flex items-center gap-3">
                <span className="clip-chamfer-sm flex h-9 w-9 shrink-0 items-center justify-center border border-black/15 bg-[#F6F4EE] text-[#00A3AF]">
                  <Sun className="h-4 w-4" />
                </span>
                <div>
                  <div className="font-display text-sm font-black text-[var(--text-primary)]">
                    和纸浅色（Light）
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    日系和纸白练画布 · 深墨高对比文字 · 适合日间阅读管理
                  </div>
                </div>
              </div>
              {surfaceMode === 'light' && <StatusBadge tone="primary">当前</StatusBadge>}
            </button>
          </div>
        </div>

        {/* 2. 预设和色基底 */}
        <div className="space-y-2">
          <div className="font-mono-tech text-[11px] font-bold tracking-[0.16em] text-[var(--accent-secondary)] uppercase">
            02 // 预设和色基底（PRESET BASES）
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            {THEME_PRESETS.map((preset) => {
              const active = preset.id === activeThemeId;
              const baseHex = surfaceMode === 'light' ? '#F6F4EE' : preset.swatches[0];
              const swatches: [string, string, string] = [
                baseHex,
                preset.swatches[1],
                preset.swatches[2],
              ];
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => onSelectTheme(preset.id)}
                  className={`clip-chamfer-md flex flex-col justify-between gap-3 border p-4 text-left transition ${
                    active
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] hover:border-[var(--accent-secondary)]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-display text-sm font-black text-[var(--text-primary)]">
                        {preset.name}
                      </div>
                      <div className="font-mono-tech text-[10px] tracking-wider text-[var(--badge-clash-fg)]">
                        {preset.jaName}
                      </div>
                    </div>
                    {active && <StatusBadge tone="primary">基底</StatusBadge>}
                  </div>
                  <p className="text-xs text-[var(--text-muted)]">{preset.description}</p>
                  <div className="flex items-center gap-2">
                    {swatches.map((hex, index) => (
                      <span
                        key={`${preset.id}-${index}`}
                        className="clip-skew-badge h-4 w-8 border border-[var(--border-subtle)]"
                        style={{ backgroundColor: hex }}
                      />
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </ChamferBox>

      {/* 3. 用户自定义撞色调色盘 */}
      <ChamferBox cut="md" tone="surface" cornerTicks innerClassName="p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-mono-tech text-[11px] font-bold tracking-[0.16em] text-[var(--accent-secondary)] uppercase">
              03 // 用户自定义撞色调色盘（CLASH PALETTE STUDIO）
            </div>
            <h3 className="font-display mt-1 text-base font-extrabold text-[var(--text-primary)]">
              自由调配三色撞色（支持实时持久化与自动对比度校准）
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={hasCustom ? 'ok' : 'neutral'}>
              {hasCustom ? '自定义生效中' : '跟随预设'}
            </StatusBadge>
            <button
              type="button"
              onClick={handleRandomClash}
              className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-clash)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)]"
            >
              <Shuffle className="h-3.5 w-3.5 text-[var(--accent-secondary)]" />
              随机撞色
            </button>
            {hasCustom && (
              <button
                type="button"
                onClick={() => onChangeCustomTokens(null)}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold text-[var(--text-muted)] transition hover:border-[var(--danger)] hover:text-[var(--danger-fg)]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                恢复预设默认
              </button>
            )}
          </div>
        </div>

        <div className="grid gap-3 lg:grid-cols-3">
          {CLASH_CHANNELS.map((channel) => {
            const currentHex = colorToHex(effectiveTokens[channel.key]);
            const isOverridden = Boolean(customTokens?.[channel.key]);
            const ink = computeContrastInk(currentHex);
            const inkLabel = isDarkInk(ink) ? '深墨反字' : '净白反字';

            return (
              <div
                key={channel.key}
                className={`clip-chamfer-md flex flex-col gap-3 border p-4 ${
                  isOverridden
                    ? 'border-[var(--accent-secondary)] bg-[var(--bg-panel)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-panel)]'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5">
                      <span className="font-display text-sm font-black text-[var(--text-primary)]">
                        {channel.label}
                      </span>
                      <span className="font-mono-tech text-[10px] text-[var(--badge-clash-fg)]">
                        {channel.code}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">{channel.usage}</p>
                  </div>
                  {isOverridden && (
                    <button
                      type="button"
                      onClick={() => handleClearChannel(channel.key)}
                      title="恢复此通道为预设色"
                      className="font-mono-tech text-[10px] font-bold text-[var(--text-muted)] hover:text-[var(--danger-fg)]"
                    >
                      还原
                    </button>
                  )}
                </div>

                {/* 取色器 + HEX 手动输入 */}
                <div className="flex items-center gap-2">
                  <label
                    className="clip-chamfer-sm relative flex h-10 w-12 shrink-0 cursor-pointer items-center justify-center overflow-hidden border border-[var(--border-subtle)]"
                    style={{ backgroundColor: currentHex }}
                    title={`点击打开调色板选择${channel.label}`}
                  >
                    <input
                      type="color"
                      aria-label={`选择${channel.label}`}
                      value={currentHex}
                      onChange={(event) => updateChannelColor(channel.key, event.target.value)}
                      className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                    />
                  </label>
                  <input
                    type="text"
                    aria-label={`${channel.label} HEX 色值`}
                    value={hexDrafts[channel.key]}
                    onChange={(event) => handleHexInput(channel.key, event.target.value)}
                    onBlur={() => commitHexOrRevert(channel.key)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        commitHexOrRevert(channel.key);
                      }
                    }}
                    maxLength={7}
                    className="clip-chamfer-sm font-mono-tech min-w-0 flex-1 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-xs font-bold tracking-wider text-[var(--text-primary)] uppercase outline-none focus:border-[var(--accent-secondary)]"
                  />
                  <span
                    className="clip-skew-badge shrink-0 px-2 py-1 text-[10px] font-extrabold"
                    style={{ backgroundColor: currentHex, color: ink }}
                  >
                    {inkLabel}
                  </span>
                </div>

                {/* 传统和色快选豆 */}
                <div className="space-y-1.5">
                  <div className="font-mono-tech text-[10px] text-[var(--text-muted)]">
                    和色快选豆 · WAKON CHIPS
                  </div>
                  <div className="grid grid-cols-6 gap-1.5">
                    {WAKON_SWATCHES.map((swatch) => {
                      const selected = swatch.hex.toUpperCase() === currentHex;
                      return (
                        <button
                          key={`${channel.key}-${swatch.hex}`}
                          type="button"
                          title={`${swatch.name}（${swatch.ja} ${swatch.hex}）`}
                          aria-label={`${channel.label}设为${swatch.name} ${swatch.hex}`}
                          onClick={() => updateChannelColor(channel.key, swatch.hex)}
                          className={`h-6 w-full border transition hover:scale-105 ${
                            selected
                              ? 'scale-105 border-[var(--text-primary)] ring-2 ring-[var(--text-primary)]/40'
                              : 'border-[var(--border-subtle)]'
                          }`}
                          style={{ backgroundColor: swatch.hex }}
                        />
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* 实时撞色预览条 */}
        <div className="clip-chamfer-md border border-[var(--border-clash)] bg-[var(--bg-void)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="clip-skew-badge bg-[var(--accent-primary)] px-3 py-1 text-xs font-black text-[var(--text-on-primary)]">
                主按钮 · PRIMARY
              </span>
              <span className="clip-skew-badge bg-[var(--accent-secondary)] px-3 py-1 text-xs font-black text-[var(--text-on-secondary)]">
                撞色块 · CLASH
              </span>
              <span className="clip-skew-badge bg-[var(--accent-tertiary)] px-3 py-1 text-xs font-black text-[var(--text-on-tertiary)]">
                高亮角标 · ACCENT
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusBadge tone="primary">在看 ANIME</StatusBadge>
              <StatusBadge tone="clash">在玩 GALGAME</StatusBadge>
              <StatusBadge tone="warn">评分 9.2</StatusBadge>
            </div>
          </div>
        </div>
      </ChamferBox>
    </div>
  );
}
