import { Check, ChevronRight } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';

import type { PlayerSettings, PlayerState, PlayerTrack } from '../../api';
import { formatShortcutKey, loadShortcuts } from '../../playerShortcuts';
import {
  SPEED_OPTIONS,
  formatSpeed,
  subtitleTrackLabel,
  subtitleTrackMeta,
  trackMeta,
  trackTitle,
} from './labels';
import type { TabKey } from './PlayerSettingsCenter';

type MenuEntry =
  | { type: 'divider' }
  | {
      type: 'item';
      label: string;
      hint?: string;
      disabled?: boolean;
      checked?: boolean;
      keepOpen?: boolean;
      onSelect: () => void;
    }
  | {
      type: 'submenu';
      label: string;
      hint?: string;
      disabled?: boolean;
      scroll?: boolean;
      children: MenuEntry[];
    };

export interface PlayerContextMenuProps {
  x: number;
  y: number;
  state: PlayerState | null;
  tracks: PlayerTrack[];
  settings: PlayerSettings | null;
  systemFonts: string[];
  autoNext: boolean;
  playlistOpen: boolean;
  hasPrevious: boolean;
  hasNext: boolean;
  onClose: () => void;
  onTogglePlay: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onToggleFullscreen: () => void;
  onTogglePlaylist: () => void;
  onToggleAutoNext: (checked: boolean) => void;
  onSelectTrack: (kind: 'audio' | 'subtitle', trackId: number | null) => void;
  onSelectSpeed: (speed: number) => void;
  onAdjustSpeed: (delta: number) => void;
  onSetVolume: (volume: number) => void;
  onToggleMute: () => void;
  onApplySettings: (updater: (prev: PlayerSettings) => PlayerSettings) => void;
  onOpenSettingsCenter: (tab?: TabKey) => void;
}

const SCALE_OPTIONS: { value: PlayerSettings['scale']; label: string }[] = [
  { value: 'bilinear', label: '双线性（最快）' },
  { value: 'bicubic', label: '双三次' },
  { value: 'lanczos', label: 'Lanczos（默认）' },
  { value: 'spline36', label: 'Spline36' },
  { value: 'mitchell', label: 'Mitchell' },
  { value: 'catmull_rom', label: 'Catmull-Rom' },
  { value: 'ewa_lanczos', label: 'EWA Lanczos' },
  { value: 'ewa_lanczossharp', label: 'EWA LanczosSharp（最锐利）' },
];

const TONE_MAPPING_OPTIONS: { value: PlayerSettings['toneMapping']; label: string }[] = [
  { value: 'auto', label: '自动（推荐）' },
  { value: 'bt.2390', label: 'BT.2390' },
  { value: 'hable', label: 'Hable' },
  { value: 'mobius', label: 'Mobius' },
  { value: 'reinhard', label: 'Reinhard' },
  { value: 'clip', label: '直接截断（最快）' },
];

const PRESET_META: Record<
  PlayerSettings['qualityPreset'],
  { scale?: PlayerSettings['scale']; deband?: boolean } | null
> = {
  standard: { scale: 'lanczos', deband: false },
  high: { scale: 'ewa_lanczossharp', deband: true },
  performance: { scale: 'bilinear', deband: false },
  custom: null,
};

const COLOR_OPTIONS = [
  { value: '#FFFFFF', label: '白色 #FFFFFF' },
  { value: '#FFFF00', label: '黄色 #FFFF00' },
  { value: '#00FFFF', label: '青色 #00FFFF' },
  { value: '#90EE90', label: '浅绿 #90EE90' },
  { value: '#FFB6C1', label: '粉色 #FFB6C1' },
];

// ---------------------------------------------------------------------------
// 菜单面板（递归渲染子菜单）
// ---------------------------------------------------------------------------

const ROW_CLASS =
  'flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-[11px] font-bold transition disabled:opacity-35';
const ROW_ENABLED = 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]';

function MenuPanel({
  entries,
  flip,
  onClose,
}: {
  entries: MenuEntry[];
  flip: boolean;
  onClose: () => void;
}) {
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  return (
    <div className="relative min-w-[224px] text-[var(--text-primary)] shadow-[var(--shadow-float)]">
      {/* 斜切底板放在独立层：不把 clip-path 加在菜单容器上，否则绝对定位的子菜单会被裁掉 */}
      <div
        aria-hidden="true"
        className="clip-chamfer-sm pointer-events-none absolute inset-0 bg-[var(--border-subtle)] p-[1.5px]"
      >
        <div className="h-full w-full clip-chamfer-sm bg-[color-mix(in_oklch,var(--bg-panel)_96%,transparent)]" />
      </div>
      <div className="relative py-1.5">
        {entries.map((entry, index) => {
          if (entry.type === 'divider') {
            return <div key={`d-${index}`} className="my-1 h-px bg-[var(--border-subtle)]" />;
          }
          if (entry.type === 'submenu') {
            const open = openIndex === index;
            return (
              <div
                key={`${entry.label}-${index}`}
                className="relative"
                onPointerEnter={() => {
                  if (!entry.disabled) setOpenIndex(index);
                }}
                onPointerLeave={() => {
                  setOpenIndex((current) => (current === index ? null : current));
                }}
              >
                <button
                  type="button"
                  disabled={entry.disabled}
                  aria-haspopup="menu"
                  aria-expanded={open}
                  onClick={() => {
                    if (!entry.disabled) setOpenIndex(open ? null : index);
                  }}
                  className={`${ROW_CLASS} ${entry.disabled ? '' : ROW_ENABLED} ${
                    open ? 'bg-[var(--bg-hover)]' : ''
                  }`}
                >
                  <span className="max-w-[220px] truncate">{entry.label}</span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[var(--text-muted)]">
                    {entry.hint && (
                      <span className="font-mono-tech text-[10px] font-normal">{entry.hint}</span>
                    )}
                    <ChevronRight className="h-3.5 w-3.5" />
                  </span>
                </button>
                {open && !entry.disabled && (
                  <div
                    className={`absolute top-[-6px] z-20 ${
                      flip ? 'right-full pr-1' : 'left-full pl-1'
                    } ${entry.scroll ? 'max-h-[min(64vh,480px)] overflow-y-auto' : ''}`}
                  >
                    <MenuPanel entries={entry.children} flip={flip} onClose={onClose} />
                  </div>
                )}
              </div>
            );
          }
          return (
            <button
              key={`${entry.label}-${index}`}
              type="button"
              disabled={entry.disabled}
              role={entry.checked === undefined ? 'menuitem' : 'menuitemradio'}
              aria-checked={entry.checked}
              onClick={() => {
                entry.onSelect();
                if (!entry.keepOpen) onClose();
              }}
              className={`${ROW_CLASS} ${entry.disabled ? '' : ROW_ENABLED}`}
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                  {entry.checked && <Check className="h-3.5 w-3.5 text-[var(--accent-primary)]" />}
                </span>
                <span className="max-w-[260px] truncate">{entry.label}</span>
              </span>
              {entry.hint && (
                <span className="font-mono-tech shrink-0 text-[10px] font-normal text-[var(--text-muted)]">
                  {entry.hint}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 设置子菜单构建（复制设置中心各分类，交互不打断播放）
// ---------------------------------------------------------------------------

function buildSettingsEntries(props: PlayerContextMenuProps): MenuEntry[] {
  const { settings, systemFonts, state } = props;
  if (!settings) {
    return [
      { type: 'item', label: '正在读取播放器设置…', disabled: true, onSelect: () => undefined },
    ];
  }
  const patch = (update: Partial<PlayerSettings>) =>
    props.onApplySettings((prev) => ({ ...prev, ...update }));
  const applyPreset = (preset: PlayerSettings['qualityPreset']) =>
    props.onApplySettings((prev) => {
      const meta = PRESET_META[preset];
      if (!meta) return { ...prev, qualityPreset: 'custom' };
      return {
        ...prev,
        qualityPreset: preset,
        ...(meta.scale ? { scale: meta.scale } : {}),
        ...(meta.deband !== undefined ? { deband: meta.deband } : {}),
      };
    });

  const fontList =
    settings.subtitleFont && !systemFonts.includes(settings.subtitleFont)
      ? [settings.subtitleFont, ...systemFonts]
      : systemFonts;

  const subtitleSettingsChildren: MenuEntry[] = [
    {
      type: 'submenu',
      label: '字幕字体',
      hint: settings.subtitleFont,
      scroll: true,
      children:
        fontList.length === 0
          ? [
              {
                type: 'item',
                label: '正在扫描系统字体…',
                disabled: true,
                onSelect: () => undefined,
              },
            ]
          : fontList.map((font) => ({
              type: 'item' as const,
              label: font,
              checked: settings.subtitleFont === font,
              keepOpen: true,
              onSelect: () => patch({ subtitleFont: font }),
            })),
    },
    {
      type: 'submenu',
      label: '字幕字号',
      hint: String(settings.subtitleFontSize),
      children: [
        {
          type: 'item',
          label: `减小 2（当前 ${settings.subtitleFontSize}）`,
          keepOpen: true,
          onSelect: () => patch({ subtitleFontSize: Math.max(12, settings.subtitleFontSize - 2) }),
        },
        {
          type: 'item',
          label: `增大 2（当前 ${settings.subtitleFontSize}）`,
          keepOpen: true,
          onSelect: () => patch({ subtitleFontSize: Math.min(160, settings.subtitleFontSize + 2) }),
        },
        { type: 'divider' },
        ...[24, 32, 40, 48, 56, 64, 80, 96].map((size) => ({
          type: 'item' as const,
          label: size === 48 ? `${size}（默认）` : String(size),
          checked: settings.subtitleFontSize === size,
          keepOpen: true,
          onSelect: () => patch({ subtitleFontSize: size }),
        })),
      ],
    },
    {
      type: 'submenu',
      label: '字幕颜色',
      hint: settings.subtitleColor,
      children: [
        ...COLOR_OPTIONS.map((option) => ({
          type: 'item' as const,
          label: option.label,
          checked: settings.subtitleColor.toUpperCase() === option.value,
          keepOpen: true,
          onSelect: () => patch({ subtitleColor: option.value }),
        })),
        { type: 'divider' as const },
        {
          type: 'item' as const,
          label: '自定义颜色…',
          onSelect: () => props.onOpenSettingsCenter('subtitle'),
        },
      ],
    },
    {
      type: 'submenu',
      label: '字幕位置',
      children: (
        [
          ['bottom', '底部'],
          ['center', '居中'],
          ['top', '顶部'],
        ] as const
      ).map(([value, label]) => ({
        type: 'item' as const,
        label,
        checked: settings.subtitlePosition === value,
        keepOpen: true,
        onSelect: () => patch({ subtitlePosition: value }),
      })),
    },
  ];

  return [
    {
      type: 'submenu',
      label: '画质设置',
      children: [
        {
          type: 'submenu',
          label: '画质预设',
          hint:
            (
              { standard: '标准', high: '高清', performance: '性能优先', custom: '自定义' } as const
            )[settings.qualityPreset] ?? settings.qualityPreset,
          children: (
            [
              ['standard', '标准', 'Lanczos 缩放，均衡画质与性能'],
              ['high', '高清', 'EWA LanczosSharp + 去色带'],
              ['performance', '性能优先', '双线性缩放，降低 GPU 占用'],
              ['custom', '自定义', '手动组合缩放算法与去色带'],
            ] as const
          ).map(([value, label, hint]) => ({
            type: 'item' as const,
            label,
            hint,
            checked: settings.qualityPreset === value,
            keepOpen: true,
            onSelect: () => applyPreset(value),
          })),
        },
        {
          type: 'submenu',
          label: '视频缩放算法',
          hint: SCALE_OPTIONS.find((option) => option.value === settings.scale)?.label,
          children: SCALE_OPTIONS.map((option) => ({
            type: 'item' as const,
            label: option.label,
            checked: settings.scale === option.value,
            keepOpen: true,
            onSelect: () => patch({ scale: option.value, qualityPreset: 'custom' }),
          })),
        },
        {
          type: 'item',
          label: '去色带',
          checked: settings.deband,
          keepOpen: true,
          onSelect: () => patch({ deband: !settings.deband, qualityPreset: 'custom' }),
        },
        {
          type: 'submenu',
          label: '画面填充',
          hint:
            (
              {
                contain: '保持比例（留黑边）',
                cover: '铺满裁剪',
                'lock-aspect': '锁定窗口比例',
              } as const
            )[settings.fillMode] ?? settings.fillMode,
          children: (
            [
              ['contain', '保持比例（留黑边）'],
              ['cover', '铺满窗口（保持比例裁剪）'],
              ['lock-aspect', '锁定窗口比例（铺满不裁剪）'],
            ] as const
          ).map(([value, label]) => ({
            type: 'item' as const,
            label,
            checked: settings.fillMode === value,
            keepOpen: true,
            onSelect: () => patch({ fillMode: value }),
          })),
        },
        {
          type: 'submenu',
          label: '色彩管理',
          hint:
            ({ auto: '自动', limited: '有限范围', full: '完整范围' } as const)[
              settings.colorManagement as 'auto' | 'limited' | 'full'
            ] ?? settings.colorManagement,
          children: (
            [
              ['auto', '自动'],
              ['limited', '有限范围 (TV)'],
              ['full', '完整范围 (PC)'],
            ] as const
          ).map(([value, label]) => ({
            type: 'item' as const,
            label,
            checked: settings.colorManagement === value,
            keepOpen: true,
            onSelect: () => patch({ colorManagement: value }),
          })),
        },
        {
          type: 'submenu',
          label: 'HDR 直通',
          hint: settings.hdr === 'off' ? '关闭' : '自动',
          children: (
            [
              ['auto', '自动'],
              ['off', '关闭'],
            ] as const
          ).map(([value, label]) => ({
            type: 'item' as const,
            label,
            checked: settings.hdr === value,
            keepOpen: true,
            onSelect: () => patch({ hdr: value }),
          })),
        },
        {
          type: 'submenu',
          label: 'HDR 色调映射',
          hint: TONE_MAPPING_OPTIONS.find((option) => option.value === settings.toneMapping)?.label,
          children: TONE_MAPPING_OPTIONS.map((option) => ({
            type: 'item' as const,
            label: option.label,
            checked: settings.toneMapping === option.value,
            keepOpen: true,
            onSelect: () => patch({ toneMapping: option.value }),
          })),
        },
      ],
    },
    {
      type: 'submenu',
      label: '解码设置',
      children: [
        {
          type: 'submenu',
          label: '硬件解码',
          hint:
            ({ 'auto-safe': '自动', d3d11va: 'D3D11VA', no: '软件' } as const)[
              settings.hwdec as 'auto-safe' | 'd3d11va' | 'no'
            ] ?? settings.hwdec,
          children: (
            [
              ['auto-safe', '自动（安全回退）'],
              ['d3d11va', '强制 D3D11VA'],
              ['no', '软件解码'],
            ] as const
          ).map(([value, label]) => ({
            type: 'item' as const,
            label,
            hint: value === settings.hwdec ? '重新打开视频生效' : undefined,
            checked: settings.hwdec === value,
            keepOpen: true,
            onSelect: () => patch({ hwdec: value }),
          })),
        },
      ],
    },
    {
      type: 'submenu',
      label: '字幕设置',
      children: subtitleSettingsChildren,
    },
    {
      type: 'submenu',
      label: '音频设置',
      children: [
        {
          type: 'submenu',
          label: '默认音轨',
          hint:
            ({ auto: '自动', jpn: '日语优先', chi: '中文优先', eng: '英语优先' } as const)[
              settings.audioLanguage as 'auto' | 'jpn' | 'chi' | 'eng'
            ] ?? settings.audioLanguage,
          children: (
            [
              ['auto', '自动（默认音轨）'],
              ['jpn', '日语优先'],
              ['chi', '中文优先'],
              ['eng', '英语优先'],
            ] as const
          ).map(([value, label]) => ({
            type: 'item' as const,
            label,
            checked: settings.audioLanguage === value,
            keepOpen: true,
            onSelect: () => patch({ audioLanguage: value }),
          })),
        },
        {
          type: 'item',
          label: '当前音量 +5%',
          hint: `${state?.volume ?? 100}%${state?.muted ? ' 静音' : ''}`,
          keepOpen: true,
          onSelect: () => props.onSetVolume(Math.min(100, (state?.volume ?? 100) + 5)),
        },
        {
          type: 'item',
          label: '当前音量 -5%',
          hint: `${state?.volume ?? 100}%`,
          keepOpen: true,
          onSelect: () => props.onSetVolume(Math.max(0, (state?.volume ?? 100) - 5)),
        },
        {
          type: 'item',
          label: state?.muted ? '取消静音' : '静音',
          checked: state?.muted ?? false,
          keepOpen: true,
          onSelect: () => props.onToggleMute(),
        },
        {
          type: 'submenu',
          label: '默认音量',
          hint: `${settings.defaultVolume}%`,
          children: [
            {
              type: 'item',
              label: `减小 5（当前 ${settings.defaultVolume}%）`,
              keepOpen: true,
              onSelect: () => patch({ defaultVolume: Math.max(0, settings.defaultVolume - 5) }),
            },
            {
              type: 'item',
              label: `增大 5（当前 ${settings.defaultVolume}%）`,
              keepOpen: true,
              onSelect: () => patch({ defaultVolume: Math.min(100, settings.defaultVolume + 5) }),
            },
            { type: 'divider' },
            ...[40, 60, 80, 100].map((volume) => ({
              type: 'item' as const,
              label: `${volume}%`,
              checked: settings.defaultVolume === volume,
              keepOpen: true,
              onSelect: () => patch({ defaultVolume: volume }),
            })),
          ],
        },
        {
          type: 'submenu',
          label: '音频输出',
          hint: settings.audioOutput === 'wasapi' ? 'WASAPI' : '自动',
          children: (
            [
              ['auto', '自动（系统默认）'],
              ['wasapi', 'WASAPI（重启应用生效）'],
            ] as const
          ).map(([value, label]) => ({
            type: 'item' as const,
            label,
            checked: settings.audioOutput === value,
            keepOpen: true,
            onSelect: () => patch({ audioOutput: value }),
          })),
        },
      ],
    },
    {
      type: 'submenu',
      label: '播放设置',
      children: [
        {
          type: 'submenu',
          label: '默认倍速',
          hint: `${settings.defaultSpeed}×`,
          children: SPEED_OPTIONS.map((speed) => ({
            type: 'item' as const,
            label: `${speed}×`,
            checked: Math.abs(settings.defaultSpeed - speed) < 0.001,
            keepOpen: true,
            onSelect: () => patch({ defaultSpeed: speed }),
          })),
        },
        {
          type: 'item',
          label: '自动连播',
          checked: props.autoNext,
          keepOpen: true,
          onSelect: () => props.onToggleAutoNext(!props.autoNext),
        },
        {
          type: 'item',
          label: '断点续播',
          checked: settings.resumePlayback,
          keepOpen: true,
          onSelect: () => patch({ resumePlayback: !settings.resumePlayback }),
        },
      ],
    },
    {
      type: 'submenu',
      label: '性能设置',
      children: [
        {
          type: 'item',
          label: '着色器缓存',
          checked: settings.gpuShaderCache,
          keepOpen: true,
          onSelect: () => patch({ gpuShaderCache: !settings.gpuShaderCache }),
        },
        {
          type: 'item',
          label: '精简渲染模式',
          checked: settings.gpuDumbMode,
          keepOpen: true,
          onSelect: () => patch({ gpuDumbMode: !settings.gpuDumbMode }),
        },
        {
          type: 'submenu',
          label: '丢帧策略',
          hint:
            ({ vo: '渲染端', decoder: '解码端', no: '不丢帧' } as const)[
              settings.framedrop as 'vo' | 'decoder' | 'no'
            ] ?? settings.framedrop,
          children: (
            [
              ['vo', '渲染端丢帧（推荐）'],
              ['decoder', '解码端丢帧'],
              ['no', '不丢帧'],
            ] as const
          ).map(([value, label]) => ({
            type: 'item' as const,
            label,
            checked: settings.framedrop === value,
            keepOpen: true,
            onSelect: () => patch({ framedrop: value }),
          })),
        },
        {
          type: 'submenu',
          label: '解复用缓存上限',
          hint: `${settings.demuxerMaxMb} MiB`,
          children: (
            Array.from(
              new Set([128, 256, 512, 1024, settings.demuxerMaxMb].sort((a, b) => a - b)),
            ) as number[]
          ).map((mb) => ({
            type: 'item' as const,
            label: `${mb} MiB`,
            checked: settings.demuxerMaxMb === mb,
            keepOpen: true,
            onSelect: () => patch({ demuxerMaxMb: mb }),
          })),
        },
        {
          type: 'submenu',
          label: '缓存时长',
          hint: `${settings.cacheSecs} 秒`,
          children: (
            Array.from(
              new Set([10, 30, 60, 120, 300, settings.cacheSecs].sort((a, b) => a - b)),
            ) as number[]
          ).map((secs) => ({
            type: 'item' as const,
            label: `${secs} 秒`,
            checked: settings.cacheSecs === secs,
            keepOpen: true,
            onSelect: () => patch({ cacheSecs: secs }),
          })),
        },
        {
          type: 'item',
          label: '性能监控浮层',
          checked: settings.showPerfMonitor,
          keepOpen: true,
          onSelect: () => patch({ showPerfMonitor: !settings.showPerfMonitor }),
        },
      ],
    },
    {
      type: 'submenu',
      label: '高级设置',
      children: [
        {
          type: 'item',
          label: '编辑自定义 mpv 参数…',
          hint: settings.extraArgs ? '已配置' : '未配置',
          onSelect: () => props.onOpenSettingsCenter('advanced'),
        },
        {
          type: 'item',
          label: '打开完整设置中心…',
          onSelect: () => props.onOpenSettingsCenter('video'),
        },
      ],
    },
  ];
}

// ---------------------------------------------------------------------------
// 右键菜单根节点
// ---------------------------------------------------------------------------

export default function PlayerContextMenu(props: PlayerContextMenuProps) {
  const {
    x,
    y,
    state,
    tracks,
    settings,
    playlistOpen,
    hasPrevious,
    hasNext,
    onClose,
    onTogglePlay,
    onPrevious,
    onNext,
    onToggleFullscreen,
    onTogglePlaylist,
    onSelectTrack,
    onSelectSpeed,
    onAdjustSpeed,
    onOpenSettingsCenter,
  } = props;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const left = Math.max(margin, Math.min(x, window.innerWidth - rect.width - margin));
    const top = Math.max(margin, Math.min(y, window.innerHeight - rect.height - margin));
    setPos((current) => (current.left === left && current.top === top ? current : { left, top }));
  }, [x, y, settings, tracks, state]);

  const paused = state ? state.paused || state.status === 'paused' : true;
  const ended = state?.status === 'ended';
  const idle = !state || state.status === 'idle';
  const speed = state?.speed ?? 1;
  const shortcuts = loadShortcuts();

  const subtitleTracks = tracks.filter((track) => track.kind === 'subtitle');
  const audioTracks = tracks.filter((track) => track.kind === 'audio');
  const flip = pos.left + 480 > window.innerWidth;
  const settingsEntries = buildSettingsEntries(props);
  const subtitleSettingsEntry = settingsEntries.find(
    (entry): entry is Extract<MenuEntry, { type: 'submenu' }> =>
      entry.type === 'submenu' && entry.label === '字幕设置',
  );

  const entries: MenuEntry[] = [
    {
      type: 'item',
      label: ended ? '重播本集' : paused ? '播放' : '暂停',
      hint: formatShortcutKey(shortcuts.togglePlay),
      disabled: idle || !state,
      onSelect: onTogglePlay,
    },
    {
      type: 'item',
      label: '上一集',
      disabled: !hasPrevious,
      onSelect: onPrevious,
    },
    {
      type: 'item',
      label: '下一集',
      disabled: !hasNext,
      onSelect: onNext,
    },
    {
      type: 'item',
      label: state?.fullscreen ? '退出全屏' : '进入全屏',
      hint: formatShortcutKey(shortcuts.fullscreen),
      onSelect: onToggleFullscreen,
    },
    { type: 'divider' },
    {
      type: 'submenu',
      label: '字幕',
      hint: state?.subtitleTrackId ? '开' : '关',
      disabled: !state,
      children: [
        {
          type: 'item',
          label: '关闭字幕',
          checked: state?.subtitleTrackId === null || state?.subtitleTrackId === undefined,
          keepOpen: true,
          onSelect: () => onSelectTrack('subtitle', null),
        },
        ...subtitleTracks.map((track, index) => ({
          type: 'item' as const,
          label: subtitleTrackLabel(track, index, subtitleTracks),
          hint: subtitleTrackMeta(track),
          checked: state?.subtitleTrackId === track.id,
          keepOpen: true,
          onSelect: () => onSelectTrack('subtitle', track.id),
        })),
        { type: 'divider' },
        {
          type: 'submenu',
          label: '字幕设置',
          disabled: !settings || !subtitleSettingsEntry,
          children: subtitleSettingsEntry?.children ?? [],
        },
      ],
    },
    {
      type: 'submenu',
      label: '音轨',
      disabled: !state || audioTracks.length === 0,
      children: audioTracks.map((track, index) => ({
        type: 'item',
        label: trackTitle(track, index, 'audio'),
        hint: trackMeta(track, 'audio'),
        checked: state?.audioTrackId === track.id,
        keepOpen: true,
        onSelect: () => onSelectTrack('audio', track.id),
      })),
    },
    {
      type: 'submenu',
      label: '倍速',
      hint: formatSpeed(speed),
      disabled: !state,
      children: [
        ...SPEED_OPTIONS.map((option) => ({
          type: 'item' as const,
          label: `${option}×`,
          checked: Math.abs(speed - option) < 0.01,
          keepOpen: true,
          onSelect: () => onSelectSpeed(option),
        })),
        { type: 'divider' },
        {
          type: 'item',
          label: `减速 0.1×（当前 ${formatSpeed(speed)}）`,
          hint: formatShortcutKey(shortcuts.speedDown),
          keepOpen: true,
          onSelect: () => onAdjustSpeed(-0.1),
        },
        {
          type: 'item',
          label: `加速 0.1×（当前 ${formatSpeed(speed)}）`,
          hint: formatShortcutKey(shortcuts.speedUp),
          keepOpen: true,
          onSelect: () => onAdjustSpeed(0.1),
        },
      ],
    },
    {
      type: 'submenu',
      label: '播放器设置',
      disabled: !settings,
      children: settingsEntries,
    },
    {
      type: 'item',
      label: '快捷键设置…',
      onSelect: () => onOpenSettingsCenter('playback'),
    },
    {
      type: 'item',
      label: playlistOpen ? '收起播放列表' : '打开播放列表',
      onSelect: onTogglePlaylist,
    },
  ];

  return (
    <div
      ref={panelRef}
      className="fixed z-[95]"
      style={{ left: pos.left, top: pos.top }}
      role="menu"
      aria-label="播放器右键菜单"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <MenuPanel entries={entries} flip={flip} onClose={onClose} />
    </div>
  );
}
