import { useState } from 'react';

import { deleteItem, type DeleteReport } from '../api';
import TechModal from './ui/TechModal';

interface Props {
  itemId: string;
  title: string;
  folderPath: string;
  onClose: () => void;
  onDeleted: (report: DeleteReport) => void;
}

type Mode = 'trash' | 'permanent';

/**
 * 删除资源的二次确认：默认移入回收站；永久删除必须手工输入条目标题。
 */
export default function DeleteItemDialog({ itemId, title, folderPath, onClose, onDeleted }: Props) {
  const [mode, setMode] = useState<Mode>('trash');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canConfirm = mode === 'trash' || confirm.trim() === title.trim();

  async function handleConfirm() {
    setBusy(true);
    setError(null);
    try {
      const report = await deleteItem(
        itemId,
        mode,
        mode === 'permanent' ? confirm.trim() : undefined,
      );
      onDeleted(report);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <TechModal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="删除资源"
      tag="DANGER // DELETE FILES"
      tone="danger"
      disableClose={busy}
    >
      <div className="space-y-4 text-sm">
        <p className="text-[var(--text-muted)]">
          将删除条目「<strong className="text-[var(--text-primary)]">{title}</strong>
          」的整个目录（含其中所有文件）并清除本地记录（进度、绑定、同步队列、冲突）。
        </p>

        <div className="font-mono-tech clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs break-all text-[var(--text-muted)] select-all">
          {folderPath}
        </div>

        {error && (
          <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--text-primary)]">
            {error}
          </div>
        )}

        <div className="space-y-2">
          <label
            className={`clip-chamfer-sm flex cursor-pointer items-center gap-3 border p-3 transition ${
              mode === 'trash'
                ? 'border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-panel)]'
            }`}
          >
            <input
              type="radio"
              name="delete-mode"
              checked={mode === 'trash'}
              onChange={() => setMode('trash')}
              disabled={busy}
              className="accent-[var(--accent-secondary)]"
            />
            <span className="text-xs">
              <strong className="text-[var(--text-primary)]">移入回收站（默认）</strong>
              <span className="text-[var(--text-muted)]"> · 可在系统回收站中还原</span>
            </span>
          </label>

          <label
            className={`clip-chamfer-sm flex cursor-pointer items-center gap-3 border p-3 transition ${
              mode === 'permanent'
                ? 'border-[var(--danger)] bg-[var(--danger-soft)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-panel)]'
            }`}
          >
            <input
              type="radio"
              name="delete-mode"
              checked={mode === 'permanent'}
              onChange={() => setMode('permanent')}
              disabled={busy}
              className="accent-[var(--danger)]"
            />
            <span className="text-xs">
              <strong className="text-[var(--text-primary)]">永久删除</strong>
              <span className="text-[var(--text-muted)]"> · 不可恢复</span>
            </span>
          </label>
        </div>

        {mode === 'permanent' && (
          <label className="block space-y-1.5">
            <span className="block text-xs font-bold text-[var(--text-muted)]">
              请输入条目标题「{title}」确认永久删除
            </span>
            <input
              className="clip-chamfer-sm w-full border border-[var(--danger)] bg-[var(--bg-deep)] px-3 py-2 text-sm text-[var(--text-primary)] focus:outline-none"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              disabled={busy}
              spellCheck={false}
              autoFocus
            />
          </label>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-4 py-2 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleConfirm()}
            disabled={busy || !canConfirm}
            className="clip-chamfer-sm bg-[var(--danger)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-danger)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? '删除中…' : mode === 'permanent' ? '永久删除' : '移入回收站'}
          </button>
        </div>
      </div>
    </TechModal>
  );
}
