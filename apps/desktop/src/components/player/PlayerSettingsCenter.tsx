import {
  AlertTriangle,
  AudioLines,
  Captions,
  CheckCircle2,
  Cpu,
  Gauge,
  Info,
  Monitor,
  Play,
  RotateCcw,
  Terminal,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import {
  getPlayerSettings,
  listSystemFonts,
  resetPlayerSettings,
  savePlayerSettings,
  type PlayerHwdecMode,
  type PlayerQualityPreset,
  type PlayerScaleAlgorithm,
  type PlayerSettings,
  type PlayerSubtitlePosition,
} from '../../api';
import { readAutoNext, writeAutoNext } from '../../playerPrefs';
import ShortcutSettings from './ShortcutSettings';
import ChamferBox from '../ui/ChamferBox';
import TechSwitch from '../ui/TechSwitch';

export type TabKey =
  'video' | 'decode' | 'subtitle' | 'audio' | 'playback' | 'performance' | 'advanced';

interface Props {
  mode: 'overlay' | 'page';
  /** 打开时默认选中的分类（右键菜单「高级设置」等直达）。 */
  initialTab?: TabKey;
  onClose?: () => void;
  /** 由播放器/设置页共享的自动连播偏好；省略时组件自行读写 localStorage。 */
  autoNext?: boolean;
  onAutoNextChange?: (enabled: boolean) => void;
  /** 设置成功应用后回调（播放器据此即时刷新性能监控浮层等前端偏好）。 */
  onSettingsChange?: (settings: PlayerSettings) => void;
}

const TABS: { key: TabKey; label: string; icon: typeof Monitor }[] = [
  { key: 'video', label: '画质设置', icon: Monitor },
  { key: 'decode', label: '解码设置', icon: Cpu },
  { key: 'subtitle', label: '字幕设置', icon: Captions },
  { key: 'audio', label: '音频设置', icon: AudioLines },
  { key: 'playback', label: '播放设置', icon: Play },
  { key: 'performance', label: '性能设置', icon: Gauge },
  { key: 'advanced', label: '高级设置', icon: Terminal },
];

const PRESETS: {
  value: PlayerQualityPreset;
  label: string;
  hint: string;
  scale?: PlayerScaleAlgorithm;
  deband?: boolean;
}[] = [
  {
    value: 'standard',
    label: '标准',
    hint: 'Lanczos 缩放，均衡画质与性能',
    scale: 'lanczos',
    deband: false,
  },
  {
    value: 'high',
    label: '高清',
    hint: 'EWA LanczosSharp + 去色带，适合高分辨率屏幕',
    scale: 'ewa_lanczossharp',
    deband: true,
  },
  {
    value: 'performance',
    label: '性能优先',
    hint: '双线性缩放，降低 GPU 占用',
    scale: 'bilinear',
    deband: false,
  },
  { value: 'custom', label: '自定义', hint: '手动组合缩放算法与去色带' },
];

const SCALE_OPTIONS: { value: PlayerScaleAlgorithm; label: string }[] = [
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

const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

const CONTROL_CLASS =
  'clip-chamfer-sm min-w-[160px] border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none disabled:opacity-50';

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return typeof err === 'string' && err !== '' ? err : '操作失败';
}

interface FieldRowProps {
  label: string;
  hint?: string;
  children: ReactNode;
}

function FieldRow({ label, hint, children }: FieldRowProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3 last:border-b-0">
      <div className="min-w-[180px] flex-1">
        <div className="text-xs font-bold text-[var(--text-primary)]">{label}</div>
        {hint && (
          <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">{hint}</div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>
    </div>
  );
}

interface SectionProps {
  title: string;
  desc?: string;
  children: ReactNode;
}

function SettingsSection({ title, desc, children }: SectionProps) {
  return (
    <div className="space-y-2">
      <div>
        <h3 className="text-xs font-extrabold tracking-wide text-[var(--text-primary)]">{title}</h3>
        {desc && (
          <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">{desc}</p>
        )}
      </div>
      <div className="clip-chamfer-sm overflow-hidden border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
        {children}
      </div>
    </div>
  );
}

export default function PlayerSettingsCenter({
  mode,
  initialTab,
  onClose,
  autoNext,
  onAutoNextChange,
  onSettingsChange,
}: Props) {
  const [settings, setSettings] = useState<PlayerSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<TabKey>(initialTab ?? 'video');
  const [notice, setNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [resetArmed, setResetArmed] = useState(false);
  const [extraDraft, setExtraDraft] = useState('');
  const [applyingExtra, setApplyingExtra] = useState(false);
  const [localAutoNext, setLocalAutoNext] = useState(() => readAutoNext());
  const [systemFonts, setSystemFonts] = useState<string[]>([]);

  const settingsRef = useRef<PlayerSettings | null>(null);
  const lastSavedRef = useRef<PlayerSettings | null>(null);
  const seqRef = useRef(0);
  const debounceRef = useRef<number | null>(null);
  const resetArmTimerRef = useRef<number | null>(null);
  const onSettingsChangeRef = useRef(onSettingsChange);

  useEffect(() => {
    onSettingsChangeRef.current = onSettingsChange;
  }, [onSettingsChange]);

  const syncLocal = useCallback((next: PlayerSettings) => {
    settingsRef.current = next;
    setSettings(next);
  }, []);

  const loadSettings = useCallback(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    getPlayerSettings()
      .then((data) => {
        if (cancelled) return;
        lastSavedRef.current = data;
        syncLocal(data);
        setExtraDraft(data.extraArgs);
        onSettingsChangeRef.current?.(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) setLoadError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [syncLocal]);

  useEffect(() => {
    const cleanup = loadSettings();
    return cleanup;
  }, [loadSettings]);

  // 扫描本机已安装字体，供「字幕字体」下拉选择。
  useEffect(() => {
    let cancelled = false;
    listSystemFonts()
      .then((fonts) => {
        if (!cancelled) setSystemFonts(fonts);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
      if (resetArmTimerRef.current !== null) window.clearTimeout(resetArmTimerRef.current);
    };
  }, []);

  const clearDebounce = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  }, []);

  const commit = useCallback(
    async (candidate: PlayerSettings, successText?: string, syncExtraDraft = false) => {
      const seq = ++seqRef.current;
      setSaving(true);
      try {
        const result = await savePlayerSettings(candidate);
        if (seq !== seqRef.current) return;
        lastSavedRef.current = result.settings;
        syncLocal(result.settings);
        if (syncExtraDraft) setExtraDraft(result.settings.extraArgs);
        onSettingsChangeRef.current?.(result.settings);
        if (result.hints.length > 0) {
          setNotice({ kind: 'info', text: result.hints.join('；') });
        } else if (successText) {
          setNotice({ kind: 'info', text: successText });
        } else {
          setNotice(null);
        }
      } catch (err) {
        if (seq !== seqRef.current) return;
        setNotice({ kind: 'error', text: errorMessage(err) });
        if (lastSavedRef.current) syncLocal(lastSavedRef.current);
      } finally {
        if (seq === seqRef.current) setSaving(false);
      }
    },
    [syncLocal],
  );

  const updateSettings = useCallback(
    (
      updater: (prev: PlayerSettings) => PlayerSettings,
      options?: { debounce?: boolean; commit?: boolean; successText?: string },
    ) => {
      const prev = settingsRef.current;
      if (!prev) return;
      const next = updater(prev);
      syncLocal(next);
      if (options?.commit === false) return;
      clearDebounce();
      if (options?.debounce) {
        debounceRef.current = window.setTimeout(() => {
          debounceRef.current = null;
          const latest = settingsRef.current;
          if (latest) void commit(latest, options.successText);
        }, 280);
      } else {
        void commit(next, options?.successText);
      }
    },
    [clearDebounce, commit, syncLocal],
  );

  const handleReset = useCallback(async () => {
    if (!resetArmed) {
      setResetArmed(true);
      if (resetArmTimerRef.current !== null) window.clearTimeout(resetArmTimerRef.current);
      resetArmTimerRef.current = window.setTimeout(() => {
        resetArmTimerRef.current = null;
        setResetArmed(false);
      }, 3200);
      return;
    }
    setResetArmed(false);
    if (resetArmTimerRef.current !== null) {
      window.clearTimeout(resetArmTimerRef.current);
      resetArmTimerRef.current = null;
    }
    clearDebounce();
    const seq = ++seqRef.current;
    setSaving(true);
    try {
      const result = await resetPlayerSettings();
      if (seq !== seqRef.current) return;
      lastSavedRef.current = result.settings;
      syncLocal(result.settings);
      setExtraDraft(result.settings.extraArgs);
      onSettingsChangeRef.current?.(result.settings);
      setNotice({
        kind: 'info',
        text:
          result.hints.length > 0 ? `已恢复默认设置；${result.hints.join('；')}` : '已恢复默认设置',
      });
    } catch (err) {
      if (seq !== seqRef.current) return;
      setNotice({ kind: 'error', text: errorMessage(err) });
    } finally {
      if (seq === seqRef.current) setSaving(false);
    }
  }, [clearDebounce, resetArmed, syncLocal]);

  const handleApplyExtra = useCallback(async () => {
    const current = settingsRef.current;
    if (!current) return;
    setApplyingExtra(true);
    try {
      await commit({ ...current, extraArgs: extraDraft }, '高级参数已校验并应用', true);
    } finally {
      setApplyingExtra(false);
    }
  }, [commit, extraDraft]);

  const effectiveAutoNext = autoNext ?? localAutoNext;
  const handleToggleAutoNext = useCallback(
    (checked: boolean) => {
      writeAutoNext(checked);
      setLocalAutoNext(checked);
      onAutoNextChange?.(checked);
    },
    [onAutoNextChange],
  );

  const selectPreset = useCallback(
    (preset: PlayerQualityPreset) => {
      const meta = PRESETS.find((item) => item.value === preset);
      updateSettings((prev) => {
        if (!meta || preset === 'custom') return { ...prev, qualityPreset: 'custom' };
        return {
          ...prev,
          qualityPreset: preset,
          ...(meta.scale ? { scale: meta.scale } : {}),
          ...(meta.deband !== undefined ? { deband: meta.deband } : {}),
        };
      });
    },
    [updateSettings],
  );

  const body = (
    <>
      <header className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
        <div className="min-w-0">
          <div className="font-mono-tech flex items-center gap-2 text-[10px] font-bold tracking-[0.22em] text-[var(--accent-secondary)] uppercase">
            <span className="h-1.5 w-1.5 bg-[var(--accent-primary)]" />
            PLAYER // SETTINGS CENTER
          </div>
          <h2 className="font-display mt-1 text-lg font-extrabold tracking-wide text-[var(--text-primary)]">
            播放器设置中心
          </h2>
          <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
            {saving ? '正在应用设置…' : '针对 HASHITA 内置 libmpv 播放器；更改即时生效并自动保存'}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => void handleReset()}
            disabled={loading || settings === null || saving}
            className={`clip-chamfer-sm inline-flex items-center gap-1.5 border px-3 py-2 text-xs font-bold transition disabled:opacity-45 ${
              resetArmed
                ? 'border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger-fg)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {resetArmed ? '再次点击确认恢复默认' : '恢复默认设置'}
          </button>
          {mode === 'overlay' && onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭播放器设置"
              className="clip-chamfer-sm inline-flex h-9 w-9 items-center justify-center border border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </header>

      {notice && (
        <div
          className={`mx-4 mt-3 flex shrink-0 items-start gap-2 border px-3.5 py-2.5 text-xs leading-relaxed ${
            notice.kind === 'error'
              ? 'border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger-fg)]'
              : 'border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)] text-[var(--text-primary)]'
          }`}
          role="status"
        >
          {notice.kind === 'error' ? (
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          ) : (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-secondary)]" />
          )}
          <span className="min-w-0 flex-1">{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="shrink-0 text-[11px] font-bold opacity-70 hover:opacity-100"
          >
            关闭
          </button>
        </div>
      )}

      <nav
        className="flex shrink-0 flex-wrap gap-1.5 border-b border-[var(--border-subtle)] px-4 py-3"
        aria-label="播放器设置分类"
      >
        {TABS.map((item) => {
          const Icon = item.icon;
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setTab(item.key)}
              className={`clip-chamfer-sm inline-flex items-center gap-1.5 border px-3 py-1.5 text-xs font-bold transition ${
                active
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </nav>

      <div
        className={`min-h-0 flex-1 overflow-y-auto px-4 py-4 ${mode === 'overlay' ? '' : 'max-h-none'}`}
      >
        {loading ? (
          <div className="py-12 text-center text-xs text-[var(--text-muted)]">
            正在读取播放器设置…
          </div>
        ) : loadError || !settings ? (
          <div className="space-y-3 py-8 text-center text-xs">
            <div className="text-[var(--danger-fg)]">
              读取播放器设置失败：{loadError ?? '未知错误'}
            </div>
            <button
              type="button"
              onClick={() => {
                loadSettings();
              }}
              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
            >
              重试
            </button>
          </div>
        ) : (
          <div className="space-y-5">
            {tab === 'video' && (
              <>
                <SettingsSection
                  title="画质预设"
                  desc="一键套用缩放算法与去色带组合；单独调整下列选项会自动切到「自定义」。"
                >
                  <div className="grid gap-2 p-4 sm:grid-cols-2">
                    {PRESETS.map((preset) => {
                      const active = settings.qualityPreset === preset.value;
                      return (
                        <button
                          key={preset.value}
                          type="button"
                          onClick={() => selectPreset(preset.value)}
                          className={`clip-chamfer-sm border px-3.5 py-2.5 text-left transition ${
                            active
                              ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-deep)] hover:border-[var(--accent-secondary)]'
                          }`}
                        >
                          <div className="text-xs font-extrabold text-[var(--text-primary)]">
                            {preset.label}
                          </div>
                          <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
                            {preset.hint}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </SettingsSection>

                <SettingsSection title="视频渲染">
                  <FieldRow
                    label="视频缩放算法"
                    hint="缩放算法的锐利度与 GPU 开销不同；更改后立即应用。"
                  >
                    <select
                      className={CONTROL_CLASS}
                      value={settings.scale}
                      onChange={(event) =>
                        updateSettings((prev) => ({
                          ...prev,
                          qualityPreset: 'custom',
                          scale: event.target.value as PlayerScaleAlgorithm,
                        }))
                      }
                    >
                      {SCALE_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </FieldRow>
                  <FieldRow
                    label="去色带"
                    hint="平滑渐变色带，高码率动画更明显，会略微增加 GPU 负载。"
                  >
                    <TechSwitch
                      checked={settings.deband}
                      onCheckedChange={(checked) =>
                        updateSettings((prev) => ({
                          ...prev,
                          qualityPreset: 'custom',
                          deband: checked,
                        }))
                      }
                      label="去色带"
                    />
                  </FieldRow>
                  <FieldRow
                    label="画面填充"
                    hint="保持比例：完整显示视频，比例不同时留黑边；铺满裁剪：保持比例放大铺满，裁掉超出窗口的边缘（不变形、无黑边）；锁定窗口比例：铺满且不裁剪，拖动缩放窗口时窗口宽高比固定为视频比例（全屏在比例不同的屏幕上会留黑边）。"
                  >
                    <select
                      className={CONTROL_CLASS}
                      value={settings.fillMode}
                      onChange={(event) =>
                        updateSettings((prev) => ({
                          ...prev,
                          fillMode: event.target.value as PlayerSettings['fillMode'],
                        }))
                      }
                    >
                      <option value="contain">保持比例（留黑边）</option>
                      <option value="cover">铺满窗口（保持比例裁剪）</option>
                      <option value="lock-aspect">锁定窗口比例（铺满不裁剪）</option>
                    </select>
                  </FieldRow>
                  <FieldRow
                    label="色彩管理"
                    hint="控制输出到显示器的亮度范围；与显示器 / 采集卡匹配时再调整。"
                  >
                    <select
                      className={CONTROL_CLASS}
                      value={settings.colorManagement}
                      onChange={(event) =>
                        updateSettings((prev) => ({
                          ...prev,
                          colorManagement: event.target.value as PlayerSettings['colorManagement'],
                        }))
                      }
                    >
                      <option value="auto">自动</option>
                      <option value="limited">有限范围（16–235）</option>
                      <option value="full">完整范围（0–255）</option>
                    </select>
                  </FieldRow>
                  <FieldRow
                    label="HDR"
                    hint="自动直通会把 HDR 元数据交给系统 / 显示器；关闭后按 SDR 色调映射输出。"
                  >
                    <select
                      className={CONTROL_CLASS}
                      value={settings.hdr}
                      onChange={(event) =>
                        updateSettings((prev) => ({
                          ...prev,
                          hdr: event.target.value as PlayerSettings['hdr'],
                        }))
                      }
                    >
                      <option value="auto">自动直通</option>
                      <option value="off">关闭（SDR）</option>
                    </select>
                  </FieldRow>
                  <FieldRow
                    label="HDR 色调映射"
                    hint="将高动态范围内容映射到 SDR 屏幕时使用的算法。"
                  >
                    <select
                      className={CONTROL_CLASS}
                      value={settings.toneMapping}
                      onChange={(event) =>
                        updateSettings((prev) => ({
                          ...prev,
                          toneMapping: event.target.value as PlayerSettings['toneMapping'],
                        }))
                      }
                    >
                      {TONE_MAPPING_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </FieldRow>
                </SettingsSection>
              </>
            )}

            {tab === 'decode' && (
              <SettingsSection
                title="解码设置"
                desc="仅影响内置 libmpv 播放器；外部播放器仍由各自的配置控制。"
              >
                <FieldRow
                  label="硬件解码"
                  hint="切换后需重新打开当前视频生效；不可用的硬件会由自动模式回退到软件解码。"
                >
                  <select
                    className={CONTROL_CLASS}
                    value={settings.hwdec}
                    onChange={(event) =>
                      updateSettings((prev) => ({
                        ...prev,
                        hwdec: event.target.value as PlayerHwdecMode,
                      }))
                    }
                  >
                    <option value="auto-safe">自动（安全回退）</option>
                    <option value="d3d11va">强制 D3D11VA</option>
                    <option value="no">软件解码</option>
                  </select>
                </FieldRow>
              </SettingsSection>
            )}

            {tab === 'subtitle' && (
              <SettingsSection title="字幕样式" desc="对简单字幕与未强制样式的字幕立即生效。">
                <FieldRow
                  label="字幕字体"
                  hint="从本机已扫描到的系统字体中选择；仅对 SRT 等纯文本字幕生效，ASS 字幕仍使用自带样式。"
                >
                  <select
                    className={`${CONTROL_CLASS} w-[220px]`}
                    value={settings.subtitleFont}
                    disabled={saving}
                    onChange={(event) =>
                      updateSettings((prev) => ({
                        ...prev,
                        subtitleFont: event.target.value,
                      }))
                    }
                  >
                    {(settings.subtitleFont && !systemFonts.includes(settings.subtitleFont)
                      ? [settings.subtitleFont, ...systemFonts]
                      : systemFonts
                    ).map((font) => (
                      <option key={font} value={font}>
                        {font}
                      </option>
                    ))}
                  </select>
                </FieldRow>
                <FieldRow
                  label="字幕字号"
                  hint={`当前 ${settings.subtitleFontSize}（范围 12–160）。`}
                >
                  <input
                    type="range"
                    min={12}
                    max={160}
                    step={1}
                    value={settings.subtitleFontSize}
                    onChange={(event) =>
                      updateSettings(
                        (prev) => ({
                          ...prev,
                          subtitleFontSize: Number(event.target.value),
                        }),
                        { debounce: true },
                      )
                    }
                    className="accent-[var(--accent-primary)]"
                  />
                  <span className="font-mono-tech w-10 text-right text-xs font-bold text-[var(--text-primary)]">
                    {settings.subtitleFontSize}
                  </span>
                </FieldRow>
                <FieldRow label="字幕颜色" hint="颜色以不透明方式应用到字幕文字。">
                  <input
                    type="color"
                    value={settings.subtitleColor}
                    onChange={(event) =>
                      updateSettings(
                        (prev) => ({
                          ...prev,
                          subtitleColor: event.target.value.toUpperCase(),
                        }),
                        { debounce: true },
                      )
                    }
                    className="h-9 w-14 cursor-pointer border border-[var(--border-subtle)] bg-[var(--bg-deep)] p-1"
                  />
                  <span className="font-mono-tech text-xs font-bold text-[var(--text-muted)]">
                    {settings.subtitleColor}
                  </span>
                </FieldRow>
                <FieldRow label="字幕位置" hint="选择字幕在画面中的垂直位置。">
                  <select
                    className={CONTROL_CLASS}
                    value={settings.subtitlePosition}
                    onChange={(event) =>
                      updateSettings((prev) => ({
                        ...prev,
                        subtitlePosition: event.target.value as PlayerSubtitlePosition,
                      }))
                    }
                  >
                    <option value="bottom">底部</option>
                    <option value="center">居中</option>
                    <option value="top">顶部</option>
                  </select>
                </FieldRow>
              </SettingsSection>
            )}

            {tab === 'audio' && (
              <SettingsSection title="音频设置">
                <FieldRow
                  label="默认音轨"
                  hint="下次打开视频时按语言偏好自动选择音轨；手动切换的轨道不受影响。"
                >
                  <select
                    className={CONTROL_CLASS}
                    value={settings.audioLanguage}
                    onChange={(event) =>
                      updateSettings((prev) => ({
                        ...prev,
                        audioLanguage: event.target.value as PlayerSettings['audioLanguage'],
                      }))
                    }
                  >
                    <option value="auto">自动（默认音轨）</option>
                    <option value="jpn">日语优先</option>
                    <option value="chi">中文优先</option>
                    <option value="eng">英语优先</option>
                  </select>
                </FieldRow>
                <FieldRow
                  label="默认音量"
                  hint={`播放器启动 / 应用时使用的音量：${settings.defaultVolume}`}
                >
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={settings.defaultVolume}
                    onChange={(event) =>
                      updateSettings(
                        (prev) => ({ ...prev, defaultVolume: Number(event.target.value) }),
                        { debounce: true },
                      )
                    }
                    className="accent-[var(--accent-primary)]"
                  />
                  <span className="font-mono-tech w-10 text-right text-xs font-bold text-[var(--text-primary)]">
                    {settings.defaultVolume}
                  </span>
                </FieldRow>
                <FieldRow label="音频输出" hint="更改音频驱动需要重新初始化引擎，重启应用后生效。">
                  <select
                    className={CONTROL_CLASS}
                    value={settings.audioOutput}
                    onChange={(event) =>
                      updateSettings((prev) => ({
                        ...prev,
                        audioOutput: event.target.value as PlayerSettings['audioOutput'],
                      }))
                    }
                  >
                    <option value="auto">自动（系统默认）</option>
                    <option value="wasapi">WASAPI</option>
                  </select>
                </FieldRow>
              </SettingsSection>
            )}

            {tab === 'playback' && (
              <>
                <SettingsSection title="播放行为">
                  <FieldRow
                    label="默认倍速"
                    hint="每次打开新文件时恢复为默认倍速；调整后当前会话也会立即切换。"
                  >
                    <select
                      className={CONTROL_CLASS}
                      value={settings.defaultSpeed}
                      onChange={(event) =>
                        updateSettings((prev) => ({
                          ...prev,
                          defaultSpeed: Number(event.target.value),
                        }))
                      }
                    >
                      {SPEED_OPTIONS.map((speed) => (
                        <option key={speed} value={speed}>
                          {speed}×
                        </option>
                      ))}
                    </select>
                  </FieldRow>
                  <FieldRow
                    label="自动连播下一集"
                    hint="本集播完后按播放列表自动切到下一集；与详情页、播放列表共用同一偏好。"
                  >
                    <TechSwitch
                      checked={effectiveAutoNext}
                      onCheckedChange={handleToggleAutoNext}
                      label="自动连播下一集"
                    />
                  </FieldRow>
                  <FieldRow
                    label="断点续播"
                    hint="关闭后每次播放从头开始；已保存的观看进度仍会保留。"
                  >
                    <TechSwitch
                      checked={settings.resumePlayback}
                      onCheckedChange={(checked) =>
                        updateSettings((prev) => ({ ...prev, resumePlayback: checked }))
                      }
                      label="断点续播"
                    />
                  </FieldRow>
                </SettingsSection>
                <SettingsSection
                  title="快捷键"
                  desc="点击键位后按下新按键即可修改；与其他操作冲突的键位会被禁止并提示。"
                >
                  <ShortcutSettings />
                </SettingsSection>
              </>
            )}

            {tab === 'performance' && (
              <>
                <SettingsSection
                  title="GPU 渲染参数"
                  desc="仅调整 libmpv 的渲染策略，不改变 HASHITA 的 D3D11 / DirectComposition 渲染架构。"
                >
                  <FieldRow
                    label="着色器缓存"
                    hint="缓存已编译的着色器，减少重复加载与缩放算法切换时的卡顿。"
                  >
                    <TechSwitch
                      checked={settings.gpuShaderCache}
                      onCheckedChange={(checked) =>
                        updateSettings((prev) => ({ ...prev, gpuShaderCache: checked }))
                      }
                      label="着色器缓存"
                    />
                  </FieldRow>
                  <FieldRow
                    label="精简渲染模式"
                    hint="关闭部分高级渲染特性，低性能 GPU 或远程桌面下更稳定。"
                  >
                    <TechSwitch
                      checked={settings.gpuDumbMode}
                      onCheckedChange={(checked) =>
                        updateSettings((prev) => ({ ...prev, gpuDumbMode: checked }))
                      }
                      label="精简渲染模式"
                    />
                  </FieldRow>
                  <FieldRow
                    label="丢帧策略"
                    hint="性能不足时选择在渲染端或解码端丢帧以保持音画同步。"
                  >
                    <select
                      className={CONTROL_CLASS}
                      value={settings.framedrop}
                      onChange={(event) =>
                        updateSettings((prev) => ({
                          ...prev,
                          framedrop: event.target.value as PlayerSettings['framedrop'],
                        }))
                      }
                    >
                      <option value="vo">渲染端丢帧（推荐）</option>
                      <option value="decoder">解码端丢帧</option>
                      <option value="no">不丢帧</option>
                    </select>
                  </FieldRow>
                </SettingsSection>
                <SettingsSection title="缓存">
                  <FieldRow
                    label="解复用缓存上限"
                    hint={`当前 ${settings.demuxerMaxMb} MiB；网络 / 慢速磁盘播放时适当提高。`}
                  >
                    <input
                      type="range"
                      min={16}
                      max={1024}
                      step={16}
                      value={settings.demuxerMaxMb}
                      onChange={(event) =>
                        updateSettings(
                          (prev) => ({ ...prev, demuxerMaxMb: Number(event.target.value) }),
                          { debounce: true },
                        )
                      }
                      className="accent-[var(--accent-primary)]"
                    />
                    <span className="font-mono-tech w-16 text-right text-xs font-bold text-[var(--text-primary)]">
                      {settings.demuxerMaxMb} MiB
                    </span>
                  </FieldRow>
                  <FieldRow
                    label="缓存时长"
                    hint={`当前 ${settings.cacheSecs} 秒；控制预读缓存可覆盖的播放时长。`}
                  >
                    <input
                      type="range"
                      min={5}
                      max={300}
                      step={5}
                      value={settings.cacheSecs}
                      onChange={(event) =>
                        updateSettings(
                          (prev) => ({ ...prev, cacheSecs: Number(event.target.value) }),
                          { debounce: true },
                        )
                      }
                      className="accent-[var(--accent-primary)]"
                    />
                    <span className="font-mono-tech w-16 text-right text-xs font-bold text-[var(--text-primary)]">
                      {settings.cacheSecs} 秒
                    </span>
                  </FieldRow>
                </SettingsSection>
                <SettingsSection title="性能监控">
                  <FieldRow
                    label="显示性能监控浮层"
                    hint="播放时在画面右上角显示帧率、分辨率、编解码与缓存状态。"
                  >
                    <TechSwitch
                      checked={settings.showPerfMonitor}
                      onCheckedChange={(checked) =>
                        updateSettings((prev) => ({ ...prev, showPerfMonitor: checked }))
                      }
                      label="显示性能监控浮层"
                    />
                  </FieldRow>
                </SettingsSection>
              </>
            )}

            {tab === 'advanced' && (
              <SettingsSection
                title="自定义 mpv 参数"
                desc="每行一条 name=value（也支持 --name=value；# 开头为注释）。提交时会按当前 libmpv 构建校验；影响渲染架构、输入/脚本及上方已管理的参数会被拒绝。"
              >
                <div className="space-y-3 p-4">
                  <textarea
                    className="font-mono-tech clip-chamfer-sm min-h-[180px] w-full resize-y border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
                    value={extraDraft}
                    spellCheck={false}
                    placeholder={'# 每行一条 name=value，例如：\ngamma=1.05\nscreenshot-format=png'}
                    onChange={(event) => setExtraDraft(event.target.value)}
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                      校验通过后立即应用；无法运行时切换的参数会提示下次启动生效。最多 40 条。
                    </p>
                    <button
                      type="button"
                      onClick={() => void handleApplyExtra()}
                      disabled={saving || applyingExtra || extraDraft.trim() === settings.extraArgs}
                      className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-secondary)] px-3.5 py-2 text-xs font-extrabold text-[var(--text-on-secondary)] hover:brightness-110 disabled:opacity-45"
                    >
                      <Info className="h-3.5 w-3.5" />
                      {applyingExtra ? '校验中…' : '校验并应用'}
                    </button>
                  </div>
                  {settings.extraArgs && (
                    <div className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                      <div className="text-[10px] font-bold tracking-wider text-[var(--text-muted)] uppercase">
                        当前已生效参数
                      </div>
                      <pre className="font-mono-tech mt-1 max-h-32 overflow-auto text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
                        {settings.extraArgs}
                      </pre>
                    </div>
                  )}
                </div>
              </SettingsSection>
            )}

            <div className="flex items-center gap-2 text-[11px] leading-relaxed text-[var(--text-muted)]">
              <Info className="h-3.5 w-3.5 shrink-0 text-[var(--accent-secondary)]" />
              画质、字幕、音频、播放、缓存与高级参数即时生效；硬件解码切换后需重新打开视频，音频输出切换后需重启应用。
            </div>
          </div>
        )}
      </div>
    </>
  );

  if (mode === 'overlay') {
    return (
      <div
        className="fixed inset-0 z-[85] flex items-center justify-center bg-[color-mix(in_oklch,var(--bg-void)_72%,transparent)] p-4 backdrop-blur-sm"
        role="dialog"
        aria-modal="true"
        aria-label="播放器设置中心"
        onClick={onClose}
      >
        <div className="max-h-[88vh] w-full max-w-4xl" onClick={(event) => event.stopPropagation()}>
          <ChamferBox
            cut="lg"
            tone="surface"
            className="flex max-h-[88vh] w-full flex-col overflow-hidden"
            innerClassName="flex min-h-0 flex-1 flex-col"
          >
            {body}
          </ChamferBox>
        </div>
      </div>
    );
  }

  return (
    <ChamferBox cut="md" tone="surface" innerClassName="flex flex-col">
      {body}
    </ChamferBox>
  );
}
