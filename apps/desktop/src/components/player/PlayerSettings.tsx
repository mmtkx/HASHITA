import { Info, Keyboard } from 'lucide-react';

import type { PlayerState } from '../../api';
import TechSwitch from '../ui/TechSwitch';
import { PlayerGlassPanel, PlayerPanelHeader } from './PlayerPrimitives';
import { STATUS_LABEL, fileNameFromPath, formatSpeed, hwdecLabel } from './labels';

interface Props {
  state: PlayerState | null;
  fileName: string | null;
  autoNext: boolean;
  onToggleAutoNext: (checked: boolean) => void;
  onClose: () => void;
  className?: string;
}

const SHORTCUTS: [string, string][] = [
  ['Space', '播放 / 暂停'],
  ['← / →', '快退 / 快进 5 秒'],
  ['↑ / ↓', '音量 ±5'],
  ['M', '静音 / 取消静音'],
  ['F', '进入 / 退出全屏'],
  ['Esc', '关闭面板 / 退出全屏'],
];

export default function PlayerSettings({
  state,
  fileName,
  autoNext,
  onToggleAutoNext,
  onClose,
  className = '',
}: Props) {
  const shownFile = state?.fileName ?? fileName;

  return (
    <PlayerGlassPanel className={className} role="dialog" aria-label="播放设置">
      <PlayerPanelHeader tag="PLAYER // 设置" title="播放设置" onClose={onClose} />
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-3">
          <div className="min-w-0">
            <div className="text-xs font-bold text-white">自动连播下一集</div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-white/45">
              本集播放结束后，按播放列表顺序自动切到下一集。
            </div>
          </div>
          <TechSwitch
            checked={autoNext}
            onCheckedChange={onToggleAutoNext}
            label="自动连播下一集"
          />
        </div>

        <div>
          <div className="font-mono-tech mb-2 flex items-center gap-1.5 text-[9px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
            <Info className="h-3 w-3" />
            NOW PLAYING // 播放信息
          </div>
          <dl className="space-y-0 divide-y divide-white/[0.07] overflow-hidden rounded-xl border border-white/10 bg-white/[0.03] text-[11px]">
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <dt className="shrink-0 text-white/45">文件</dt>
              <dd className="truncate font-bold text-white/85" title={shownFile ?? ''}>
                {shownFile ? fileNameFromPath(shownFile) : '—'}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <dt className="shrink-0 text-white/45">状态</dt>
              <dd className="font-mono-tech font-bold text-white/85">
                {state ? (STATUS_LABEL[state.status] ?? state.status) : '—'}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <dt className="shrink-0 text-white/45">渲染方式</dt>
              <dd className="font-mono-tech font-bold text-white/85">libmpv · D3D11</dd>
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <dt className="shrink-0 text-white/45">硬件解码</dt>
              <dd className="font-mono-tech truncate font-bold text-white/85">
                {hwdecLabel(state?.hwdec)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <dt className="shrink-0 text-white/45">当前倍速</dt>
              <dd className="font-mono-tech font-bold text-white/85">
                {formatSpeed(state?.speed ?? 1)}
              </dd>
            </div>
          </dl>
        </div>

        <div>
          <div className="font-mono-tech mb-2 flex items-center gap-1.5 text-[9px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
            <Keyboard className="h-3 w-3" />
            SHORTCUTS // 快捷键
          </div>
          <ul className="grid grid-cols-2 gap-x-3 gap-y-1.5">
            {SHORTCUTS.map(([keys, label]) => (
              <li key={keys} className="flex items-center justify-between gap-2 text-[11px]">
                <span className="text-white/50">{label}</span>
                <kbd className="font-mono-tech shrink-0 rounded border border-white/12 bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-bold text-white/75">
                  {keys}
                </kbd>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </PlayerGlassPanel>
  );
}
