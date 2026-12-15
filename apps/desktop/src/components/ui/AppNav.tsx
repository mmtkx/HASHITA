import {
  Film,
  FolderTree,
  Gamepad2,
  LayoutGrid,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Settings,
  UserCircle2,
} from 'lucide-react';
import type { ReactNode } from 'react';

import type { AccountInfo, ItemKind } from '../../api';

export type NavTarget = 'library' | 'categories' | 'sync' | 'account' | 'settings';

export interface LibraryPresetShortcut {
  kind: ItemKind;
  status: number;
}

interface AppNavProps {
  activeNav: NavTarget;
  account: AccountInfo | null;
  avatarFailed: boolean;
  onAvatarError: () => void;
  onNavigate: (target: NavTarget) => void;
  onLibraryShortcut: (shortcut: LibraryPresetShortcut) => void;
  activeShortcut: LibraryPresetShortcut | null;
  /** 收起成图标栏，给内容区让出宽度。 */
  collapsed: boolean;
  onToggleCollapsed: () => void;
}

interface NavItemDef {
  id: NavTarget;
  label: string;
  code: string;
  icon: ReactNode;
}

const NAV_ITEMS: NavItemDef[] = [
  { id: 'library', label: '条目库', code: 'LIB // 01', icon: <LayoutGrid className="h-4 w-4" /> },
  {
    id: 'categories',
    label: '分类树',
    code: 'CAT // 02',
    icon: <FolderTree className="h-4 w-4" />,
  },
  { id: 'sync', label: '云端同步', code: 'SYN // 03', icon: <RefreshCw className="h-4 w-4" /> },
  {
    id: 'account',
    label: '账号授权',
    code: 'BGM // 04',
    icon: <UserCircle2 className="h-4 w-4" />,
  },
  { id: 'settings', label: '系统设置', code: 'SYS // 05', icon: <Settings className="h-4 w-4" /> },
];

/**
 * 非对称悬浮侧栏导航（AppNav）：
 * - 顶部 Bangumi 账号卡（带 CSP 头像加载失败回退字母块）
 * - 主导航区带斜切异形激活态指示器
 * - 动画（在看/想看）与游戏（在玩/想玩）快速语义切换通道
 */
export default function AppNav({
  activeNav,
  account,
  avatarFailed,
  onAvatarError,
  onNavigate,
  onLibraryShortcut,
  activeShortcut,
  collapsed,
  onToggleCollapsed,
}: AppNavProps) {
  const displayName = account?.nickname?.trim() || account?.username || null;
  const fallbackLetter = displayName ? displayName.slice(0, 1).toUpperCase() : 'H';
  const uidLabel = account?.id ? `UID ${account.id}` : '已授权 Bangumi';

  return (
    <aside
      className={`flex shrink-0 flex-col justify-between border-r border-[var(--border-subtle)] bg-[var(--chrome-bg)] transition-[width] duration-200 ${
        collapsed ? 'w-16 p-2' : 'w-60 p-3'
      }`}
    >
      <div className={collapsed ? 'space-y-3' : 'space-y-4'}>
        {/* 收起 / 展开 */}
        <div className={`flex ${collapsed ? 'justify-center' : 'justify-end'}`}>
          <button
            type="button"
            onClick={onToggleCollapsed}
            title={collapsed ? '展开侧栏' : '收起侧栏'}
            aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
            className="flex h-6 w-6 items-center justify-center text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        </div>

        {/* 顶部 Bangumi 账号/品牌卡 */}
        <button
          type="button"
          onClick={() => onNavigate('account')}
          title={
            account?.authorized
              ? `${displayName ?? uidLabel}${account.offline ? '（离线）' : ''}`
              : '打开账号页并登录 Bangumi'
          }
          className={`clip-chamfer-md group relative flex w-full items-center border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-left transition hover:border-[var(--accent-secondary)] ${
            collapsed ? 'justify-center p-2' : 'gap-3 p-2.5'
          }`}
        >
          {account?.authorized && account.avatarUrl && !avatarFailed ? (
            <img
              src={account.avatarUrl}
              alt={displayName ?? '头像'}
              referrerPolicy="no-referrer"
              onError={onAvatarError}
              className="clip-chamfer-sm h-10 w-10 shrink-0 border border-[var(--accent-secondary)] object-cover"
            />
          ) : (
            <span className="clip-chamfer-sm font-display flex h-10 w-10 shrink-0 items-center justify-center bg-[var(--accent-primary)] text-base font-black text-[var(--text-on-primary)]">
              {fallbackLetter}
            </span>
          )}

          {!collapsed && (
            <div className="min-w-0 flex-1">
              {account?.authorized ? (
                <>
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-bold text-[var(--text-primary)] group-hover:text-[var(--accent-secondary)]">
                      {displayName ?? uidLabel}
                    </span>
                    {account.offline && (
                      <span
                        title="没连上 Bangumi，显示的是上次缓存的资料；打开代理后会自动刷新"
                        className="shrink-0 border border-[var(--border-subtle)] px-1 py-px text-[9px] font-bold text-[var(--text-muted)]"
                      >
                        离线
                      </span>
                    )}
                  </div>
                  <div className="font-mono-tech truncate text-[11px] text-[var(--text-muted)]">
                    {account.username ? `@${account.username}` : uidLabel}
                  </div>
                </>
              ) : (
                <>
                  <div className="font-display truncate text-sm font-extrabold tracking-wide text-[var(--text-primary)]">
                    HASHITA
                  </div>
                  <div className="truncate text-[11px] text-[var(--text-muted)]">
                    点击授权 Bangumi
                  </div>
                </>
              )}
            </div>
          )}
        </button>

        {/* 主导航 */}
        <nav aria-label="主导航" className="space-y-1.5">
          {!collapsed && (
            <div className="font-mono-tech px-1.5 text-[10px] font-bold tracking-[0.2em] text-[var(--text-muted)] uppercase">
              NAVIGATION
            </div>
          )}
          {NAV_ITEMS.map((item) => {
            const active = activeNav === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onNavigate(item.id)}
                title={collapsed ? item.label : undefined}
                aria-label={item.label}
                className={`clip-chamfer-sm relative flex w-full items-center text-left transition ${
                  collapsed ? 'justify-center px-0 py-2.5' : 'justify-between gap-2 px-3 py-2.5'
                } ${
                  active
                    ? 'bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]'
                }`}
              >
                {/* 异形激活态指示器 */}
                {active && (
                  <span
                    aria-hidden="true"
                    className="clip-skew-badge absolute top-1.5 bottom-1.5 left-0 w-1.5 bg-[var(--accent-primary)]"
                  />
                )}
                <span
                  className={`flex items-center text-sm font-bold ${
                    collapsed ? 'justify-center' : 'gap-2.5 pl-1'
                  }`}
                >
                  <span className={active ? 'text-[var(--accent-primary)]' : ''}>{item.icon}</span>
                  {!collapsed && item.label}
                </span>
                {!collapsed && (
                  <span className="font-mono-tech text-[9px] tracking-wider opacity-65">
                    {item.code}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* 动画 / 游戏语义快切区（收起时隐藏） */}
        {!collapsed && (
          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
            <div className="font-mono-tech px-1.5 text-[10px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
              QUICK ACCESS // 速切
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 px-1 text-[11px] font-bold text-[var(--text-muted)]">
                <Film className="h-3.5 w-3.5 text-[var(--accent-primary)]" />
                <span>动画</span>
                <div className="ml-auto flex gap-1">
                  {[
                    { status: 3, label: '在看' },
                    { status: 1, label: '想看' },
                  ].map((opt) => {
                    const isAct =
                      activeNav === 'library' &&
                      activeShortcut?.kind === 'anime' &&
                      activeShortcut.status === opt.status;
                    return (
                      <button
                        key={opt.status}
                        type="button"
                        onClick={() => onLibraryShortcut({ kind: 'anime', status: opt.status })}
                        className={`clip-skew-badge px-2 py-0.5 text-[11px] font-bold transition ${
                          isAct
                            ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                            : 'bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center gap-1.5 px-1 text-[11px] font-bold text-[var(--text-muted)]">
                <Gamepad2 className="h-3.5 w-3.5 text-[var(--accent-secondary)]" />
                <span>游戏</span>
                <div className="ml-auto flex gap-1">
                  {[
                    { status: 3, label: '在玩' },
                    { status: 1, label: '想玩' },
                  ].map((opt) => {
                    const isAct =
                      activeNav === 'library' &&
                      activeShortcut?.kind === 'game' &&
                      activeShortcut.status === opt.status;
                    return (
                      <button
                        key={opt.status}
                        type="button"
                        onClick={() => onLibraryShortcut({ kind: 'game', status: opt.status })}
                        className={`clip-skew-badge px-2 py-0.5 text-[11px] font-bold transition ${
                          isAct
                            ? 'bg-[var(--accent-secondary)] text-[var(--text-on-secondary)]'
                            : 'bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 底部机能状态栏（收起时只留状态点） */}
      {collapsed ? (
        <div className="flex justify-center pb-1" title="HASHITA CORE · 本地存储">
          <span className="h-2 w-2 rounded-full bg-[var(--ok)]" />
        </div>
      ) : (
        <footer className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-[11px]">
          <div className="flex items-center justify-between font-bold text-[var(--text-primary)]">
            <span>HASHITA CORE</span>
            <span className="h-2 w-2 rounded-full bg-[var(--ok)]" />
          </div>
          <div className="font-mono-tech mt-0.5 text-[10px] text-[var(--text-muted)]">
            LOCAL STORAGE // NO CLOUD LEAK
          </div>
        </footer>
      )}
    </aside>
  );
}
