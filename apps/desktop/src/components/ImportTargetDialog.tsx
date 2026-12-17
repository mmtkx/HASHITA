import { FolderInput } from 'lucide-react';
import { useState } from 'react';

import type { ImportTargets } from '../api';
import TechModal from './ui/TechModal';

interface ImportTargetDialogProps {
  targets: ImportTargets;
  /** 本次拖入的来源数量，仅用于文案。 */
  count: number;
  onCancel: () => void;
  onConfirm: (rootPath: string) => void;
}

const REMEMBER_KEY = 'hashita.importRoot';

/**
 * 拖入多个候选根目录时，让用户选择这次导入落到哪个目录。
 *
 * 默认选中上次用过的目录（localStorage），避免每次都重新点。
 */
export default function ImportTargetDialog({
  targets,
  count,
  onCancel,
  onConfirm,
}: ImportTargetDialogProps) {
  const remembered = window.localStorage.getItem(REMEMBER_KEY);
  const [selected, setSelected] = useState(
    targets.roots.find((root) => root.path === remembered)?.path ?? targets.roots[0]?.path ?? '',
  );

  return (
    <TechModal
      open
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title="确认导入"
      subtitle={`${count} 个来源${targets.kind ? ` · 识别为${targets.kind === 'anime' ? '动画' : targets.kind === 'video' ? '本地视频' : '游戏'}` : ''}`}
      tag="IMPORT // 02"
      tone="primary"
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-relaxed text-[var(--text-muted)]">
          导入会把源文件<strong>移动</strong>到下面选中的目录（不是复制），然后自动扫描入库。
          请确认目标目录：
        </p>
        <div className="max-h-[36vh] space-y-2 overflow-y-auto">
          {targets.roots.map((root) => {
            const checked = root.path === selected;
            return (
              <button
                key={root.path}
                type="button"
                onClick={() => setSelected(root.path)}
                className={`clip-chamfer-sm flex w-full items-center gap-3 border px-3 py-2 text-left ${
                  checked
                    ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-deep)] hover:border-[var(--accent-secondary)]'
                }`}
              >
                <span
                  className={`clip-skew-badge px-2 py-0.5 text-[10px] font-extrabold ${
                    root.kind === 'anime' || root.kind === 'video'
                      ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                      : 'bg-[var(--accent-secondary)] text-[var(--text-on-primary)]'
                  }`}
                >
                  {root.kind === 'anime' ? '动画' : root.kind === 'video' ? '本地视频' : '游戏'}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-bold text-[var(--text-primary)]">
                    {root.label}
                  </span>
                  <span className="block truncate font-mono-tech text-[11px] text-[var(--text-muted)]">
                    {root.path}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="clip-chamfer-sm border border-[var(--border-subtle)] px-3 py-1.5 text-[12px] font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={selected === ''}
            onClick={() => onConfirm(selected)}
            className="clip-chamfer-sm flex items-center gap-1.5 bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-60"
          >
            <FolderInput className="h-3.5 w-3.5" />
            导入到这里
          </button>
        </div>
      </div>
    </TechModal>
  );
}
