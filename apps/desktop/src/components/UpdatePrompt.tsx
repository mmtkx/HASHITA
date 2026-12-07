import { Download, ExternalLink } from 'lucide-react';
import { useEffect, useState } from 'react';

import { installUpdate, subscribeUpdateProgress } from '../api';
import type { UpdateCheck, UpdateProgress } from '../api';
import TechModal from './ui/TechModal';

interface UpdatePromptProps {
  update: UpdateCheck | null;
  onClose: () => void;
  onOpenRelease: (url: string) => void;
}

/**
 * 启动检测到新版本时的确认弹窗：展示版本号与发布说明，可直接下载安装。
 *
 * 关闭（「稍后」）只影响本次运行，下次启动仍会提示；顶栏横幅保留，点「详情」可重新打开。
 */
export default function UpdatePrompt({ update, onClose, onOpenRelease }: UpdatePromptProps) {
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [installed, setInstalled] = useState(false);

  // 安装期间订阅进度事件；关闭订阅与卸载都要收尾，避免泄漏。
  useEffect(() => {
    if (!installing) return;
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void subscribeUpdateProgress((next) => setProgress(next)).then((unlisten) => {
      if (cancelled) unlisten();
      else dispose = unlisten;
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [installing]);

  if (!update) return null;

  const notes = update.notes?.trim() ?? '';
  const total = progress?.total ?? 0;
  const percent =
    progress && total > 0 ? Math.min(100, Math.round((progress.downloaded / total) * 100)) : null;

  async function handleInstall() {
    setInstalling(true);
    setProgress(null);
    setError(null);
    try {
      await installUpdate();
      setInstalled(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setInstalling(false);
    }
  }

  return (
    <TechModal
      open
      onOpenChange={(next) => {
        // 下载安装中不允许关闭，避免用户以为取消了实际仍在写入。
        if (!next && !installing) onClose();
      }}
      title={`发现新版本 v${update.latestVersion}`}
      subtitle={`当前版本 v${update.currentVersion}${
        update.publishedAt ? ` · 发布于 ${update.publishedAt.slice(0, 10)}` : ''
      }`}
      tag="UPDATE // 01"
      disableClose={installing}
      tone="primary"
      wide
    >
      <div className="flex flex-col gap-3">
        <div className="text-[11px] font-bold tracking-wider text-[var(--text-muted)]">
          更新内容
        </div>
        {notes ? (
          <div className="clip-chamfer-sm max-h-[38vh] overflow-y-auto border border-[var(--border-subtle)] bg-[var(--bg-deep)] p-3 text-[12.5px] leading-relaxed whitespace-pre-line text-[var(--text-primary)]">
            {notes}
          </div>
        ) : (
          <div className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-deep)] p-3 text-[12.5px] leading-relaxed text-[var(--text-muted)]">
            本次发布没有附带更新说明，可到发布页查看完整内容。
          </div>
        )}

        {installed && (
          <div className="clip-chamfer-sm border border-[var(--ok)] bg-[var(--ok-soft)] px-3 py-2 text-[12px] font-bold text-[var(--text-primary)]">
            更新包已安装，重启 HASHITA 后生效。
          </div>
        )}
        {error && (
          <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-[12px] leading-relaxed text-[var(--text-primary)]">
            更新失败：{error}
          </div>
        )}

        {installing && (
          <div className="flex flex-col gap-1.5">
            <div className="h-1.5 w-full overflow-hidden bg-[var(--bg-deep)]">
              <div
                className="h-full bg-[var(--accent-primary)] transition-[width]"
                style={{ width: percent === null ? '35%' : `${percent}%` }}
              />
            </div>
            <div className="text-[11px] text-[var(--text-muted)]">
              {percent === null
                ? '正在下载更新包…'
                : `已下载 ${percent}%${total > 0 ? `（${total} 字节）` : ''}`}
            </div>
          </div>
        )}

        <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => onOpenRelease(update.releaseUrl)}
            className="clip-chamfer-sm flex items-center gap-1.5 border border-[var(--border-subtle)] px-3 py-1.5 text-[12px] font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            打开发布页
          </button>
          {!installed && (
            <button
              type="button"
              onClick={onClose}
              disabled={installing}
              className="clip-chamfer-sm border border-[var(--border-subtle)] px-3 py-1.5 text-[12px] font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              稍后
            </button>
          )}
          {!installed && update.autoInstall && (
            <button
              type="button"
              onClick={() => void handleInstall()}
              disabled={installing}
              className="clip-chamfer-sm flex items-center gap-1.5 bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-60"
            >
              <Download className="h-3.5 w-3.5" />
              {installing ? '正在更新…' : '立即更新'}
            </button>
          )}
          {installed && (
            <button
              type="button"
              onClick={onClose}
              className="clip-chamfer-sm bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-extrabold text-[var(--text-on-primary)] hover:brightness-110"
            >
              知道了
            </button>
          )}
        </div>
      </div>
    </TechModal>
  );
}
