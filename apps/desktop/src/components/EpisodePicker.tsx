import { Play } from 'lucide-react';
import { useEffect, useState } from 'react';

import { getItem, listProgress, playEpisode, type MediaFile, type ProgressRow } from '../api';
import StatusBadge from './ui/StatusBadge';
import TechModal from './ui/TechModal';

interface Props {
  itemId: string;
  title: string;
  onClose: () => void;
  /** 播放成功后通知列表刷新「运行中 / 正在播放」状态。 */
  onPlayed?: () => void;
  /** 内嵌 libmpv 播放（pid 0）时打开全窗口播放器浮层。 */
  onPlayEmbedded?: (itemId: string) => void;
}

/**
 * 选集面板：列出条目内的视频文件与已看状态，点一行直接播放。
 * 附属内容展示「特典 N」，读写进度主键仍是 episode；播放传 file.name。
 */
export default function EpisodePicker({ itemId, title, onClose, onPlayed, onPlayEmbedded }: Props) {
  const [files, setFiles] = useState<MediaFile[]>([]);
  const [progress, setProgress] = useState<Map<number, ProgressRow>>(new Map());
  const [loading, setLoading] = useState(true);
  const [busyFile, setBusyFile] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([getItem(itemId), listProgress(itemId)])
      .then(([detail, rows]) => {
        if (cancelled) return;
        setFiles(detail.files);
        const map = new Map<number, ProgressRow>();
        for (const row of rows) {
          const existing = map.get(row.episode);
          // list_by_item 已按 source 升序；这里再确保 local 覆盖 cloud，续播位置以本地为准。
          if (!existing || row.source === 'local') map.set(row.episode, row);
        }
        setProgress(map);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [itemId]);

  async function handlePlay(file: MediaFile) {
    setBusyFile(file.name);
    setError(null);
    try {
      const session = await playEpisode(itemId, file.name);
      onPlayed?.();
      // 内嵌 libmpv 会话 pid 固定为 0：交给全窗口播放器界面接管。
      if (session.pid === 0) onPlayEmbedded?.(itemId);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyFile(null);
    }
  }

  return (
    <TechModal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`选集 · ${title}`}
      tag="PLAYER // EPISODE SELECTOR"
      wide
      tone="primary"
    >
      <div className="space-y-3">
        {loading ? (
          <div className="py-8 text-center text-sm text-[var(--text-muted)]">读取剧集…</div>
        ) : files.length === 0 ? (
          <div className="py-8 text-center text-sm text-[var(--text-muted)]">
            这个条目下没有找到视频文件。
          </div>
        ) : (
          <ul className="space-y-1.5">
            {files.map((file, index) => {
              const episode = file.episode ?? index + 1;
              const row = progress.get(episode);
              const isBusy = busyFile === file.name;
              return (
                <li key={file.name}>
                  <button
                    type="button"
                    onClick={() => void handlePlay(file)}
                    disabled={busyFile !== null}
                    title={file.name}
                    className="clip-chamfer-sm group flex w-full items-center gap-3 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2.5 text-left transition hover:border-[var(--accent-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center bg-[var(--accent-primary-soft)] text-[var(--accent-primary)]">
                      <Play className="h-3.5 w-3.5 fill-current" />
                    </span>
                    <span className="font-mono-tech shrink-0 text-xs font-extrabold text-[var(--text-primary)]">
                      {file.special
                        ? `特典 ${file.specialIndex ?? episode}`
                        : file.episode === null
                          ? `第 ${episode} 集（按序号）`
                          : `第 ${episode} 集`}
                    </span>
                    <span className="font-mono-tech min-w-0 flex-1 truncate text-xs text-[var(--text-muted)]">
                      {file.name}
                    </span>
                    {row?.completed ? (
                      <StatusBadge tone="ok">已看完</StatusBadge>
                    ) : row && row.watchedSeconds > 0 ? (
                      <StatusBadge tone="warn">观看中</StatusBadge>
                    ) : null}
                    {isBusy && (
                      <span className="text-xs text-[var(--accent-primary)]">启动中…</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {error && (
          <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--text-primary)]">
            {error}
          </div>
        )}
      </div>
    </TechModal>
  );
}
