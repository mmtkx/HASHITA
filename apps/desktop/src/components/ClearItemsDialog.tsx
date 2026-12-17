import { useState } from 'react';

import { clearItems, type ItemKind } from '../api';
import TechModal from './ui/TechModal';

interface Props {
  /** 只清空当前分类；传 null 表示两类都清。 */
  kind: ItemKind | null;
  onClose: () => void;
  onCleared: (removed: number) => void;
}

/**
 * 清空条目记录的二次确认：只删数据库记录，不动磁盘文件，须手输「清空」。
 */
export default function ClearItemsDialog({ kind, onClose, onCleared }: Props) {
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canConfirm = confirm.trim() === '清空';
  const label =
    kind === 'anime' ? '动画' : kind === 'game' ? '游戏' : kind === 'video' ? '本地视频' : '全部';

  async function handleConfirm() {
    setBusy(true);
    setError(null);
    try {
      onCleared(await clearItems(kind));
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
      title={`清空${label}条目`}
      tag="DANGER // CLEAR DB"
      tone="danger"
      disableClose={busy}
    >
      <div className="space-y-4 text-sm">
        <p className="text-[var(--text-muted)]">
          将清除软件里的{label}条目记录：收藏状态、评分、观看进度、Bangumi 绑定、同步队列与冲突。
        </p>
        <p className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 text-xs leading-relaxed text-[var(--text-primary)]">
          <strong>磁盘上的视频与游戏文件不会被删除、移动或修改。</strong>
          清空后重新扫描根目录即可恢复条目，但手动绑定与进度需要重做。
        </p>

        {error && (
          <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--text-primary)]">
            {error}
          </div>
        )}

        <label className="block space-y-1.5">
          <span className="block text-xs font-bold text-[var(--text-muted)]">
            请输入「清空」确认
          </span>
          <input
            className="clip-chamfer-sm w-full border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-sm text-[var(--text-primary)] focus:border-[var(--accent-primary)] focus:outline-none"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
            disabled={busy}
            spellCheck={false}
            autoFocus
          />
        </label>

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
            {busy ? '清空中…' : '清空条目'}
          </button>
        </div>
      </div>
    </TechModal>
  );
}
