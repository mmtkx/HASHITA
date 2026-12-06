import { ArrowUp, Folder, Terminal } from 'lucide-react';
import { useEffect, useState } from 'react';

import { listExeFiles, listSubdirs, type DirListing, type FileEntry } from '../api';
import TechModal from './ui/TechModal';

interface Props {
  title: string;
  initialPath: string | null;
  onPick: (path: string) => void;
  onClose: () => void;
}

/** 可执行文件选择器：目录浏览 + 当前目录内 .exe 列表，前端不直接读文件系统。 */
export default function ExePicker({ title, initialPath, onPick, onClose }: Props) {
  const [listing, setListing] = useState<DirListing | null>(null);
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    async function load(path: string | null) {
      setLoading(true);
      try {
        const dir = await listSubdirs(path);
        if (cancelled) return;
        setListing(dir);
        setFiles(dir.path ? await listExeFiles(dir.path) : []);
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        try {
          const drives = await listSubdirs(null);
          if (!cancelled) {
            setListing(drives);
            setFiles([]);
          }
        } catch {
          // 列举驱动器也失败时保持错误提示即可。
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void load(initialPath && initialPath.trim() !== '' ? initialPath : null);
    return () => {
      cancelled = true;
    };
  }, [initialPath]);

  function go(path: string) {
    setLoading(true);
    listSubdirs(path)
      .then(async (dir) => {
        setListing(dir);
        setFiles(dir.path ? await listExeFiles(dir.path) : []);
        setError(null);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }

  return (
    <TechModal
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={title}
      tag="FS // EXECUTABLE PICKER"
      tone="clash"
    >
      <div className="space-y-3">
        <div className="font-mono-tech clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-2 text-xs break-all text-[var(--accent-secondary)]">
          {listing?.path ?? '此电脑'}
        </div>

        {error && (
          <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--text-primary)]">
            {error}
          </div>
        )}

        <div className="max-h-72 space-y-1 overflow-y-auto pr-1">
          {loading ? (
            <div className="py-8 text-center text-xs text-[var(--text-muted)]">读取中…</div>
          ) : (
            <>
              {listing?.entries.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => go(entry.path)}
                  className="clip-chamfer-sm flex w-full items-center gap-2.5 border border-transparent bg-[var(--bg-panel)] px-3 py-2 text-left text-xs font-semibold text-[var(--text-primary)] transition hover:border-[var(--accent-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--accent-tertiary)]" />
                  <span className="truncate">{entry.name}</span>
                </button>
              ))}
              {files.map((file) => (
                <button
                  key={file.path}
                  type="button"
                  onClick={() => onPick(file.path)}
                  className="clip-chamfer-sm flex w-full items-center gap-2.5 border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3 py-2 text-left text-xs font-bold text-[var(--text-primary)] transition hover:border-[var(--accent-primary)] hover:bg-[var(--accent-primary-soft)]"
                >
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--accent-secondary)]" />
                  <span className="font-mono-tech truncate">{file.name}</span>
                  <span className="clip-skew-badge ml-auto bg-[var(--accent-secondary)] px-1.5 py-0.5 text-[10px] font-black text-[var(--text-on-secondary)]">
                    EXE
                  </span>
                </button>
              ))}
              {listing && listing.entries.length === 0 && files.length === 0 && (
                <div className="py-8 text-center text-xs text-[var(--text-muted)]">
                  此目录没有子目录或 .exe 文件。
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex justify-between pt-2">
          <button
            type="button"
            disabled={!listing?.parent}
            onClick={() => listing?.parent && go(listing.parent)}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)] disabled:opacity-40"
          >
            <ArrowUp className="h-3.5 w-3.5" />
            上一级
          </button>
        </div>
      </div>
    </TechModal>
  );
}
