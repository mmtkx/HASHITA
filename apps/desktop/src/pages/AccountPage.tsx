import { RefreshCw, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import { bangumiAccount, bangumiStatus, type AccountInfo, type BangumiStatus } from '../api';
import BangumiAuth from '../components/BangumiAuth';
import MessageBar from '../components/MessageBar';
import type { MessageContent } from '../components/MessageBar';
import ChamferBox from '../components/ui/ChamferBox';
import StatusBadge from '../components/ui/StatusBadge';

interface Props {
  onChanged?: () => void;
  /** 账号资料刷新成功时同步给 App，保证侧栏卡片与这里一致。 */
  onAccountLoaded?: (account: AccountInfo) => void;
}

export default function AccountPage({ onChanged, onAccountLoaded }: Props) {
  const [status, setStatus] = useState<BangumiStatus | null>(null);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const message: MessageContent | null = error ? { kind: 'error', text: error } : null;
  const dismissMessage = useCallback(() => setError(null), []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const auth = await bangumiStatus();
      setStatus(auth);
      if (!auth.authorized) {
        setAccount(null);
        return;
      }
      try {
        const info = await bangumiAccount();
        setAccount(info);
        setAvatarFailed(false);
        // 侧栏卡片用的是 App 里的同一份数据，这里成功拉到就顺手同步过去。
        onAccountLoaded?.(info);
      } catch (err) {
        setAccount(null);
        setError(err instanceof Error ? err.message : String(err));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onAccountLoaded]);

  useEffect(() => {
    void load();
  }, [load]);

  function handleAuthChanged() {
    void load();
    onChanged?.();
  }

  const displayName = account?.nickname?.trim() || account?.username || null;
  const initials = displayName ? displayName.slice(0, 1).toUpperCase() : '?';
  const authorized = status?.authorized ?? false;

  return (
    <div className="space-y-4 pb-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="font-mono-tech flex items-center gap-2 text-[11px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
            <span className="h-2 w-2 bg-[var(--accent-primary)]" />
            BANGUMI // OAUTH ACCOUNT
          </div>
          <h1 className="font-display mt-0.5 text-2xl font-black tracking-wide text-[var(--text-primary)]">
            账号与授权
          </h1>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)] disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          {loading ? '读取中…' : '刷新资料'}
        </button>
      </header>

      <MessageBar message={message} onDismiss={dismissMessage} />

      <ChamferBox cut="md" tone="clash" cornerTicks innerClassName="p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
            当前 Bangumi 账号
          </h2>
          <StatusBadge tone={authorized ? 'ok' : 'warn'} icon={<ShieldCheck className="h-3 w-3" />}>
            {authorized ? '已授权' : '未登录'}
          </StatusBadge>
        </div>

        {account ? (
          <div className="flex items-center gap-4 pt-1">
            {account.avatarUrl && !avatarFailed ? (
              <img
                src={account.avatarUrl}
                alt={displayName ?? 'Bangumi 头像'}
                referrerPolicy="no-referrer"
                onError={() => setAvatarFailed(true)}
                className="clip-chamfer-sm h-16 w-16 shrink-0 border-2 border-[var(--accent-secondary)] object-cover"
              />
            ) : (
              <div className="clip-chamfer-sm font-display flex h-16 w-16 shrink-0 items-center justify-center bg-[var(--accent-primary)] text-2xl font-black text-[var(--text-on-primary)]">
                {initials}
              </div>
            )}
            <div className="min-w-0 space-y-1">
              <div className="text-lg font-extrabold text-[var(--text-primary)]">
                {displayName ?? '未命名用户'}
                {account.nickname && account.username && (
                  <span className="font-mono-tech ml-2 text-xs font-normal text-[var(--text-muted)]">
                    @{account.username}
                  </span>
                )}
              </div>
              <div className="font-mono-tech text-xs text-[var(--text-muted)]">
                UID {account.id ?? '—'}
                {account.expiresAt ? ` · token 到期 ${account.expiresAt}` : ''}
              </div>
              {account.offline && (
                <div className="text-[11px] leading-relaxed text-[var(--accent-tertiary)]">
                  当前没连上
                  Bangumi（断网或未开代理），显示的是上次缓存的资料；连上后点「刷新资料」即可更新。
                </div>
              )}
            </div>
          </div>
        ) : loading ? (
          <p className="text-xs text-[var(--text-muted)]">正在读取账号资料…</p>
        ) : authorized ? (
          <p className="text-xs leading-relaxed text-[var(--text-muted)]">
            已授权，但账号资料拉取失败（多为网络或代理问题）。授权本身可用，收藏与进度同步不受影响；
            网络恢复后点右上角「刷新资料」即可显示昵称与头像。
          </p>
        ) : (
          <p className="text-xs leading-relaxed text-[var(--text-muted)]">
            尚未登录。完成下方授权后，这里会显示昵称、头像与 UID；同步功能也依赖该授权。
          </p>
        )}
      </ChamferBox>

      <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
        <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
          Bangumi OAuth 授权配置
        </h2>
        <BangumiAuth onChanged={handleAuthChanged} />
      </ChamferBox>
    </div>
  );
}
