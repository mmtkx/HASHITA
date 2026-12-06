export type SurfaceMode = 'dark' | 'light';

export interface ThemeTokens {
  /** 主背景（深色基底 / 和纸浅底） */
  bgVoid: string;
  /** 卡片与容器底色 */
  bgSurface: string;
  /** 主强调色（和色主调） */
  accentPrimary: string;
  /** 撞色点缀（高饱和对比色） */
  accentSecondary: string;
  /** 第三辅助色（警示/角标/标签） */
  accentTertiary: string;
  /** 主文字 */
  textPrimary: string;
  /** 次要文字 */
  textMuted: string;
  /** 主强调色按钮上的文字颜色（保证 WCAG AA 对比度） */
  textOnPrimary: string;
  /** 撞色按钮上的文字颜色 */
  textOnSecondary: string;
  /** 第三辅助色按钮上的文字颜色 */
  textOnTertiary?: string;
}

export type ClashColorKey = 'accentPrimary' | 'accentSecondary' | 'accentTertiary';

export interface CustomClashTokens {
  accentPrimary?: string;
  accentSecondary?: string;
  accentTertiary?: string;
}

export interface ThemePreset {
  id: string;
  name: string;
  jaName: string;
  description: string;
  swatches: [string, string, string];
  tokens: ThemeTokens;
  lightTokens: ThemeTokens;
}

export interface TraditionalSwatch {
  name: string;
  ja: string;
  hex: string;
}

export const THEME_STORAGE_KEY = 'hashita.theme';
export const SURFACE_MODE_STORAGE_KEY = 'hashita.surfaceMode';
export const CUSTOM_THEME_STORAGE_KEY = 'hashita.customTheme';

/** 传统和色高饱和撞色豆（用于调色盘快选与随机撞色） */
export const WAKON_SWATCHES: TraditionalSwatch[] = [
  { name: '珊瑚', ja: 'SANGO', hex: '#F86754' },
  { name: '浅葱', ja: 'ASAGI', hex: '#00A3AF' },
  { name: '山吹', ja: 'YAMABUKI', hex: '#F8B500' },
  { name: '牡丹', ja: 'BOTAN', hex: '#E03C8A' },
  { name: '瑠璃', ja: 'RURI', hex: '#3E7BFF' },
  { name: '紫苑', ja: 'SHION', hex: '#9A78DC' },
  { name: '若竹', ja: 'WAKATAKE', hex: '#68BE8D' },
  { name: '朱殷', ja: 'SHUAN', hex: '#E0433E' },
  { name: '绀青', ja: 'KONJO', hex: '#284C9B' },
  { name: '松叶', ja: 'MATSUBA', hex: '#3B8A62' },
  { name: '蜜柑', ja: 'MIKAN', hex: '#F08300' },
  { name: '藤紫', ja: 'FUJI', hex: '#B481BB' },
];

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: 'coral-asagi',
    name: '珊瑚 × 浅葱',
    jaName: 'SANGO × ASAGI',
    description: '深铁绀夜幕 / 暖和纸基底配珊瑚红与浅葱青撞色',
    swatches: ['#141829', '#F86754', '#00A3AF'],
    tokens: {
      bgVoid: 'oklch(0.195 0.038 265)',
      bgSurface: 'oklch(0.255 0.044 265)',
      accentPrimary: 'oklch(0.685 0.215 26)',
      accentSecondary: 'oklch(0.665 0.125 204)',
      accentTertiary: 'oklch(0.795 0.172 78)',
      textPrimary: 'oklch(0.955 0.012 260)',
      textMuted: 'oklch(0.745 0.028 260)',
      textOnPrimary: 'oklch(0.16 0.025 260)',
      textOnSecondary: 'oklch(0.15 0.025 220)',
      textOnTertiary: 'oklch(0.18 0.032 78)',
    },
    lightTokens: {
      bgVoid: 'oklch(0.958 0.012 85)',
      bgSurface: 'oklch(0.992 0.005 85)',
      accentPrimary: 'oklch(0.625 0.215 26)',
      accentSecondary: 'oklch(0.585 0.128 204)',
      accentTertiary: 'oklch(0.745 0.172 78)',
      textPrimary: 'oklch(0.22 0.034 265)',
      textMuted: 'oklch(0.46 0.028 260)',
      textOnPrimary: 'oklch(0.985 0.006 85)',
      textOnSecondary: 'oklch(0.985 0.006 205)',
      textOnTertiary: 'oklch(0.18 0.032 78)',
    },
  },
  {
    id: 'ruri-yamabuki',
    name: '瑠璃 × 山吹',
    jaName: 'RURI × YAMABUKI',
    description: '深蓝夜幕 / 瓷白胡粉配瑠璃青与山吹金撞色',
    swatches: ['#12182B', '#3E7BFF', '#F8B500'],
    tokens: {
      bgVoid: 'oklch(0.19 0.042 262)',
      bgSurface: 'oklch(0.25 0.052 260)',
      accentPrimary: 'oklch(0.64 0.205 258)',
      accentSecondary: 'oklch(0.805 0.172 82)',
      accentTertiary: 'oklch(0.685 0.195 24)',
      textPrimary: 'oklch(0.955 0.012 255)',
      textMuted: 'oklch(0.745 0.032 255)',
      textOnPrimary: 'oklch(0.98 0.006 255)',
      textOnSecondary: 'oklch(0.18 0.035 75)',
      textOnTertiary: 'oklch(0.16 0.025 24)',
    },
    lightTokens: {
      bgVoid: 'oklch(0.962 0.011 255)',
      bgSurface: 'oklch(0.993 0.004 255)',
      accentPrimary: 'oklch(0.555 0.215 258)',
      accentSecondary: 'oklch(0.765 0.175 82)',
      accentTertiary: 'oklch(0.625 0.205 24)',
      textPrimary: 'oklch(0.215 0.038 262)',
      textMuted: 'oklch(0.455 0.032 258)',
      textOnPrimary: 'oklch(0.985 0.005 255)',
      textOnSecondary: 'oklch(0.18 0.035 75)',
      textOnTertiary: 'oklch(0.985 0.005 24)',
    },
  },
  {
    id: 'asagi-botan',
    name: '浅葱 × 牡丹',
    jaName: 'ASAGI × BOTAN',
    description: '深玄青 / 浅缥白纸配浅葱青与牡丹洋红撞色',
    swatches: ['#111B24', '#00A3AF', '#E03C8A'],
    tokens: {
      bgVoid: 'oklch(0.195 0.028 228)',
      bgSurface: 'oklch(0.252 0.035 225)',
      accentPrimary: 'oklch(0.675 0.125 202)',
      accentSecondary: 'oklch(0.625 0.232 352)',
      accentTertiary: 'oklch(0.815 0.158 92)',
      textPrimary: 'oklch(0.955 0.01 220)',
      textMuted: 'oklch(0.75 0.025 220)',
      textOnPrimary: 'oklch(0.15 0.025 220)',
      textOnSecondary: 'oklch(0.98 0.006 350)',
      textOnTertiary: 'oklch(0.18 0.032 90)',
    },
    lightTokens: {
      bgVoid: 'oklch(0.964 0.01 208)',
      bgSurface: 'oklch(0.993 0.004 208)',
      accentPrimary: 'oklch(0.575 0.128 202)',
      accentSecondary: 'oklch(0.585 0.232 352)',
      accentTertiary: 'oklch(0.765 0.165 92)',
      textPrimary: 'oklch(0.215 0.032 228)',
      textMuted: 'oklch(0.455 0.028 222)',
      textOnPrimary: 'oklch(0.985 0.005 205)',
      textOnSecondary: 'oklch(0.985 0.005 350)',
      textOnTertiary: 'oklch(0.18 0.032 90)',
    },
  },
  {
    id: 'shion-wakatake',
    name: '紫苑 × 若竹',
    jaName: 'SHION × WAKATAKE',
    description: '深紫绀 / 薄藤和纸配紫苑紫与若竹绿撞色',
    swatches: ['#181629', '#9A78DC', '#68BE8D'],
    tokens: {
      bgVoid: 'oklch(0.195 0.038 286)',
      bgSurface: 'oklch(0.255 0.045 285)',
      accentPrimary: 'oklch(0.68 0.165 292)',
      accentSecondary: 'oklch(0.735 0.135 156)',
      accentTertiary: 'oklch(0.785 0.165 72)',
      textPrimary: 'oklch(0.955 0.012 285)',
      textMuted: 'oklch(0.745 0.028 285)',
      textOnPrimary: 'oklch(0.16 0.028 285)',
      textOnSecondary: 'oklch(0.16 0.032 156)',
      textOnTertiary: 'oklch(0.18 0.032 72)',
    },
    lightTokens: {
      bgVoid: 'oklch(0.962 0.012 288)',
      bgSurface: 'oklch(0.992 0.004 288)',
      accentPrimary: 'oklch(0.565 0.178 292)',
      accentSecondary: 'oklch(0.645 0.145 156)',
      accentTertiary: 'oklch(0.745 0.168 72)',
      textPrimary: 'oklch(0.22 0.036 286)',
      textMuted: 'oklch(0.46 0.03 285)',
      textOnPrimary: 'oklch(0.985 0.005 288)',
      textOnSecondary: 'oklch(0.16 0.032 156)',
      textOnTertiary: 'oklch(0.18 0.032 72)',
    },
  },
];

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function srgbChannelToLinear(channel255: number): number {
  const c = channel255 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(linear: number): number {
  const clamped = clamp01(linear);
  const srgb = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(clamp01(srgb) * 255);
}

function parseHexToRgb(hex: string): [number, number, number] | null {
  const cleaned = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    const r = Number.parseInt(cleaned[0] + cleaned[0], 16);
    const g = Number.parseInt(cleaned[1] + cleaned[1], 16);
    const b = Number.parseInt(cleaned[2] + cleaned[2], 16);
    return [r, g, b];
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    const r = Number.parseInt(cleaned.slice(0, 2), 16);
    const g = Number.parseInt(cleaned.slice(2, 4), 16);
    const b = Number.parseInt(cleaned.slice(4, 6), 16);
    return [r, g, b];
  }
  return null;
}

function oklchToLinearRgb(l: number, c: number, hDeg: number): [number, number, number] {
  const hRad = (hDeg * Math.PI) / 180;
  const a = c * Math.cos(hRad);
  const b = c * Math.sin(hRad);

  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  return [
    clamp01(+4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3),
    clamp01(-1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3),
    clamp01(-0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3),
  ];
}

function parseColorToRelativeLuminance(color: string): number | null {
  const rgb = parseHexToRgb(color);
  if (rgb) {
    const [r, g, b] = rgb.map(srgbChannelToLinear);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const match = color
    .trim()
    .match(/^oklch\(\s*([0-9.]+%?)\s+([0-9.]+)\s+([0-9.]+)(?:deg)?(?:\s*\/\s*[^)]+)?\s*\)$/i);
  if (match) {
    const rawL = match[1].endsWith('%')
      ? Number.parseFloat(match[1]) / 100
      : Number.parseFloat(match[1]);
    const c = Number.parseFloat(match[2]);
    const h = Number.parseFloat(match[3]);
    if (Number.isFinite(rawL) && Number.isFinite(c) && Number.isFinite(h)) {
      const [r, g, b] = oklchToLinearRgb(rawL, c, h);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }
  }
  return null;
}

/** 将任意 hex 或 oklch() 颜色转为标准 #RRGGBB（用于 <input type="color"> 回显） */
export function colorToHex(color: string, fallback = '#F86754'): string {
  const parsedHex = parseHexToRgb(color);
  if (parsedHex) {
    return (
      '#' +
      parsedHex
        .map((n) => clamp01(n / 255))
        .map((n) =>
          Math.round(n * 255)
            .toString(16)
            .padStart(2, '0'),
        )
        .join('')
        .toUpperCase()
    );
  }
  const match = color
    .trim()
    .match(/^oklch\(\s*([0-9.]+%?)\s+([0-9.]+)\s+([0-9.]+)(?:deg)?(?:\s*\/\s*[^)]+)?\s*\)$/i);
  if (match) {
    const rawL = match[1].endsWith('%')
      ? Number.parseFloat(match[1]) / 100
      : Number.parseFloat(match[1]);
    const c = Number.parseFloat(match[2]);
    const h = Number.parseFloat(match[3]);
    if (Number.isFinite(rawL) && Number.isFinite(c) && Number.isFinite(h)) {
      const [lr, lg, lb] = oklchToLinearRgb(rawL, c, h);
      const r = linearToSrgbByte(lr).toString(16).padStart(2, '0');
      const g = linearToSrgbByte(lg).toString(16).padStart(2, '0');
      const b = linearToSrgbByte(lb).toString(16).padStart(2, '0');
      return `#${r}${g}${b}`.toUpperCase();
    }
  }
  return fallback;
}

const DARK_INK = 'oklch(0.16 0.025 265)';
const LIGHT_INK = 'oklch(0.985 0.005 90)';
const DARK_INK_LUMINANCE = parseColorToRelativeLuminance(DARK_INK) ?? 0.0041;
const LIGHT_INK_LUMINANCE = parseColorToRelativeLuminance(LIGHT_INK) ?? 0.9558;

/** 根据背景色相对亮度自动选择深墨/净白，确保最大化 WCAG 对比度 */
export function computeContrastInk(bgColor: string): string {
  const lum = parseColorToRelativeLuminance(bgColor);
  if (lum === null) return DARK_INK;
  const contrastWithDark =
    (Math.max(lum, DARK_INK_LUMINANCE) + 0.05) / (Math.min(lum, DARK_INK_LUMINANCE) + 0.05);
  const contrastWithLight =
    (Math.max(lum, LIGHT_INK_LUMINANCE) + 0.05) / (Math.min(lum, LIGHT_INK_LUMINANCE) + 0.05);
  return contrastWithDark >= contrastWithLight ? DARK_INK : LIGHT_INK;
}

export function isValidHexColor(value: string): boolean {
  return parseHexToRgb(value) !== null;
}

export function isValidSixDigitHex(value: string): boolean {
  return /^[0-9a-fA-F]{6}$/.test(value.trim().replace(/^#/, ''));
}

export function isValidThemeColor(value: string): boolean {
  return parseColorToRelativeLuminance(value) !== null;
}

export function normalizeHex(value: string): string | null {
  const rgb = parseHexToRgb(value);
  if (!rgb) return null;
  return (
    '#' +
    rgb
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

/** 生成一组高辨识度和色撞色三元组 */
export function generateRandomClashPalette(): Required<CustomClashTokens> {
  const pool = [...WAKON_SWATCHES];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return {
    accentPrimary: pool[0].hex,
    accentSecondary: pool[1].hex,
    accentTertiary: pool[2].hex,
  };
}

export function loadSavedThemeId(): string {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved && THEME_PRESETS.some((preset) => preset.id === saved)) {
      return saved;
    }
  } catch {
    // 忽略存储读取失败
  }
  return THEME_PRESETS[0].id;
}

export function loadSavedSurfaceMode(): SurfaceMode {
  try {
    const saved = localStorage.getItem(SURFACE_MODE_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // 忽略存储读取失败
  }
  return 'dark';
}

export function loadCustomTokens(): CustomClashTokens | null {
  try {
    const raw = localStorage.getItem(CUSTOM_THEME_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const next: CustomClashTokens = {};
    if (typeof parsed.accentPrimary === 'string' && isValidThemeColor(parsed.accentPrimary)) {
      next.accentPrimary = parsed.accentPrimary.trim();
    }
    if (typeof parsed.accentSecondary === 'string' && isValidThemeColor(parsed.accentSecondary)) {
      next.accentSecondary = parsed.accentSecondary.trim();
    }
    if (typeof parsed.accentTertiary === 'string' && isValidThemeColor(parsed.accentTertiary)) {
      next.accentTertiary = parsed.accentTertiary.trim();
    }
    return Object.keys(next).length > 0 ? next : null;
  } catch {
    return null;
  }
}

export function saveCustomTokens(customTokens: CustomClashTokens | null): void {
  try {
    if (!customTokens || Object.keys(customTokens).length === 0) {
      localStorage.removeItem(CUSTOM_THEME_STORAGE_KEY);
    } else {
      localStorage.setItem(CUSTOM_THEME_STORAGE_KEY, JSON.stringify(customTokens));
    }
  } catch {
    // 忽略持久化失败
  }
}

export function resolveTheme(themeId: string): ThemePreset {
  return THEME_PRESETS.find((preset) => preset.id === themeId) ?? THEME_PRESETS[0];
}

export function resolveEffectiveTokens(
  themeId: string,
  surfaceMode: SurfaceMode,
  customOverrides?: CustomClashTokens | Partial<ThemeTokens> | null,
): ThemeTokens {
  const preset = resolveTheme(themeId);
  const baseTokens = surfaceMode === 'light' ? preset.lightTokens : preset.tokens;
  const merged: ThemeTokens = {
    ...baseTokens,
    ...(customOverrides ?? {}),
  };

  merged.textOnPrimary = computeContrastInk(merged.accentPrimary);
  merged.textOnSecondary = computeContrastInk(merged.accentSecondary);
  merged.textOnTertiary = computeContrastInk(merged.accentTertiary);

  return merged;
}

export function applyTheme(
  themeId: string,
  customOverrides?: CustomClashTokens | Partial<ThemeTokens> | null,
  surfaceMode: SurfaceMode = loadSavedSurfaceMode(),
): void {
  const preset = resolveTheme(themeId);
  const tokens = resolveEffectiveTokens(preset.id, surfaceMode, customOverrides);
  const root = document.documentElement;
  root.dataset.theme = preset.id;
  root.dataset.surfaceMode = surfaceMode;
  root.style.setProperty('--bg-void', tokens.bgVoid);
  root.style.setProperty('--bg-surface', tokens.bgSurface);
  root.style.setProperty('--accent-primary', tokens.accentPrimary);
  root.style.setProperty('--accent-secondary', tokens.accentSecondary);
  root.style.setProperty('--accent-tertiary', tokens.accentTertiary);
  root.style.setProperty('--text-primary', tokens.textPrimary);
  root.style.setProperty('--text-muted', tokens.textMuted);
  root.style.setProperty('--text-on-primary', tokens.textOnPrimary);
  root.style.setProperty('--text-on-secondary', tokens.textOnSecondary);
  root.style.setProperty(
    '--text-on-tertiary',
    tokens.textOnTertiary ?? computeContrastInk(tokens.accentTertiary),
  );
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preset.id);
    localStorage.setItem(SURFACE_MODE_STORAGE_KEY, surfaceMode);
  } catch {
    // 忽略持久化失败
  }
}
