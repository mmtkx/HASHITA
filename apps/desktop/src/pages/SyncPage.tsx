import { ArrowDownToLine, ArrowUpFromLine, Check, RefreshCw, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

import {
  ApiError,
  discardSyncEntry,
  formatDuration,
  listConflicts,
  listSyncQueue,
  pushPending,
  resolveConflicts,
  subscribeAppEvents,
  syncPull,
  syncStats,
  type ConflictItem,
  type SyncQueueItem,
  type SyncStats,
} from '../api';
import MessageBar from '../components/MessageBar';
import type { MessageContent } from '../components/MessageBar';
import ChamferBox from '../components/ui/ChamferBox';
import ChibiMascot from '../components/ui/ChibiMascot';
import StatusBadge from '../components/ui/StatusBadge';

const COLLECTION_LABELS: Record<number, string> = {
  1: '想看',
  2: '看过',
  3: '在看',
  4: '搁置',
  5: '抛弃',
};

const OP_LABELS: Record<string, string> = {
  collection: '收藏 / 评分',
  progress: '单集进度',
};

const STATUS_LABELS: Record<string, string> = {
  pending: '待发送',
  sending: '发送中',
  failed: '失败',
  done: '已完成',
};

function fieldLabel(field: string): string {
  if (field === 'collection_status') return '收藏状态';
  if (field === 'rating') return '评分';
  if (field.startsWith('progress:')) {
    return `进度 · 第 ${field.slice('progress:'.length)} 集`;
  }
  return field;
}

function displayValue(field: string, raw: string | null): string {
  if (raw === null || raw === '') return '—';
  if (field === 'collection_status') {
    const value = Number(raw);
    return COLLECTION_LABELS[value] ?? raw;
  }
  if (field === 'rating') return `${raw} 分`;
  if (field.startsWith('progress:')) {
    if (raw === '看过' || raw === '未看') return raw;
    const seconds = Number(raw);
    return Number.isFinite(seconds) ? formatDuration(seconds) : raw;
  }
  return raw;
}

function friendlyError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'sync_not_authorized') {
      return '尚未授权 Bangumi，请先到「账号授权」页完成 OAuth 授权。';
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

export default function SyncPage() {
  const [stats, setStats] = useState<SyncStats | null>(null);
  const [queue, setQueue] = useState<SyncQueueItem[]>([]);
  const [discarding, setDiscarding] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<ConflictItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<null | 'pull' | 'push' | 'resolve'>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const message: MessageContent | null = error
    ? { kind: 'error', text: error }
    : notice
      ? { kind: 'info', text: notice }
      : null;
  const dismissMessage = useCallback(() => {
    setError(null);
    setNotice(null);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [nextStats, nextQueue, nextConflicts] = await Promise.all([
        syncStats(),
        listSyncQueue(),
        listConflicts(),
      ]);
      setStats(nextStats);
      setQueue(nextQueue);
      setConflicts(nextConflicts);
      setSelected((prev) => {
        const valid = new Set(nextConflicts.map((item) => item.id));
        return new Set([...prev].filter((id) => valid.has(id)));
      });
      setError(null);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    subscribeAppEvents((envelope) => {
      if (envelope.topic.startsWith('sync:') || envelope.topic.startsWith('library:item:')) {
        void refresh();
      }
    })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      })
      .catch((err: unknown) => console.warn('订阅同步事件失败', err));

    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [refresh]);

  async function handlePull() {
    setBusy('pull');
    setError(null);
    setNotice(null);
    try {
      const report = await syncPull();
      setNotice(
        `拉取完成：扫描 ${report.scannedItems} 个条目，新增冲突 ${report.conflicts}，` +
          `补齐收藏 ${report.importedCollection}，导入进度 ${report.importedProgress} 条`,
      );
      if (report.messages.length > 0) setError(report.messages.join('；'));
      await refresh();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleDiscard(id: string) {
    setDiscarding(id);
    setError(null);
    setNotice(null);
    try {
      await discardSyncEntry(id);
      setNotice('已从推送队列移除该记录（云端不受影响）。');
      setQueue(await listSyncQueue());
      setStats(await syncStats());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDiscarding(null);
    }
  }

  async function handlePush() {
    setBusy('push');
    setError(null);
    setNotice(null);
    try {
      const report = await pushPending();
      setNotice(
        `推送完成：成功 ${report.succeeded} · 失败 ${report.failed} · 共尝试 ${report.attempted}`,
      );
      await refresh();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleResolve(choice: 'local' | 'cloud') {
    if (selected.size === 0) {
      setError('请先勾选要裁决的冲突');
      return;
    }
    setBusy('resolve');
    setError(null);
    setNotice(null);
    try {
      const report = await resolveConflicts([...selected], choice);
      setNotice(
        `已裁决 ${report.resolved} 条冲突（${choice === 'local' ? '采用本地' : '采用云端'}）`,
      );
      setSelected(new Set());
      await refresh();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setBusy(null);
    }
  }

  function toggleOne(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected((prev) =>
      prev.size === conflicts.length ? new Set() : new Set(conflicts.map((item) => item.id)),
    );
  }

  if (loading) {
    return (
      <div className="py-12 text-center text-sm text-[var(--text-muted)]">正在读取同步状态…</div>
    );
  }

  return (
    <div className="space-y-4 pb-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="font-mono-tech flex items-center gap-2 text-[11px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
            <span className="h-2 w-2 bg-[var(--accent-primary)]" />
            SYNC ENGINE // BI-DIRECTIONAL
          </div>
          <h1 className="font-display mt-0.5 text-2xl font-black tracking-wide text-[var(--text-primary)]">
            Bangumi 同步
          </h1>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            本地变更先入队，手动触发后按限速推送；云端拉取在启动时自动执行。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void refresh()}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </button>
          <button
            type="button"
            onClick={() => void handlePull()}
            disabled={busy !== null}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--accent-secondary)] hover:text-[var(--text-on-secondary)] disabled:opacity-50"
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
            {busy === 'pull' ? '拉取中…' : '拉取云端'}
          </button>
          <button
            type="button"
            onClick={() => void handlePush()}
            disabled={busy !== null || (stats?.pending ?? 0) === 0}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-primary)] px-4 py-2 text-xs font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ArrowUpFromLine className="h-3.5 w-3.5" />
            {busy === 'push' ? '推送中…' : `推送待发${stats ? `（${stats.pending}）` : ''}`}
          </button>
        </div>
      </header>

      <MessageBar message={message} onDismiss={dismissMessage} />

      {stats && !stats.authorized && (
        <div className="clip-chamfer-sm border border-[var(--accent-tertiary)] bg-[var(--warn-soft)] px-4 py-3 text-xs font-bold text-[var(--text-primary)]">
          尚未授权 Bangumi。请到「账号授权」页完成 OAuth 授权；在此之前「拉取/推送」会提示未授权。
        </div>
      )}

      {stats && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {[
            { label: '待发送', value: stats.pending, tone: 'primary' as const },
            {
              label: '失败待重试',
              value: stats.failed,
              tone: stats.failed > 0 ? ('danger' as const) : ('surface' as const),
            },
            { label: '已完成', value: stats.done, tone: 'clash' as const },
            {
              label: '未解决冲突',
              value: stats.unresolvedConflicts,
              tone: stats.unresolvedConflicts > 0 ? ('warn' as const) : ('surface' as const),
            },
            {
              label: '账号状态',
              value: stats.authorized ? '已授权' : '未授权',
              tone: stats.authorized ? ('clash' as const) : ('warn' as const),
            },
          ].map((stat) => (
            <ChamferBox key={stat.label} cut="sm" tone={stat.tone} innerClassName="p-3.5">
              <div className="font-mono-tech text-[10px] font-bold tracking-wider text-[var(--text-muted)] uppercase">
                {stat.label}
              </div>
              <div className="font-display mt-1 text-2xl font-black text-[var(--text-primary)]">
                {stat.value}
              </div>
            </ChamferBox>
          ))}
        </div>
      )}

      {/* 冲突裁决区 */}
      <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
            冲突裁决（{conflicts.length}）
          </h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleResolve('local')}
              disabled={busy !== null || selected.size === 0}
              className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--accent-primary)] hover:text-[var(--text-on-primary)] disabled:opacity-40"
            >
              <Check className="h-3.5 w-3.5" />
              采用本地
            </button>
            <button
              type="button"
              onClick={() => void handleResolve('cloud')}
              disabled={busy !== null || selected.size === 0}
              className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--accent-secondary)] bg-[var(--accent-secondary-soft)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--accent-secondary)] hover:text-[var(--text-on-secondary)] disabled:opacity-40"
            >
              <Check className="h-3.5 w-3.5" />
              采用云端
            </button>
          </div>
        </div>

        {conflicts.length === 0 ? (
          <div className="py-4 text-center text-xs text-[var(--text-muted)]">
            暂无未解决冲突。拉取云端后，两侧不一致的字段会出现在这里。
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[11px] font-bold text-[var(--text-muted)] uppercase">
                  <th className="w-10 px-3 py-2">
                    <input
                      type="checkbox"
                      checked={selected.size === conflicts.length && conflicts.length > 0}
                      onChange={toggleAll}
                      aria-label="全选冲突"
                      className="accent-[var(--accent-primary)]"
                    />
                  </th>
                  <th className="px-3 py-2">条目</th>
                  <th className="px-3 py-2">字段</th>
                  <th className="px-3 py-2">本地</th>
                  <th className="px-3 py-2">云端</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {conflicts.map((row) => (
                  <tr key={row.id} className="hover:bg-[var(--bg-hover)]">
                    <td className="px-3 py-2.5">
                      <input
                        type="checkbox"
                        checked={selected.has(row.id)}
                        onChange={() => toggleOne(row.id)}
                        aria-label={`选择冲突 ${row.id}`}
                        className="accent-[var(--accent-primary)]"
                      />
                    </td>
                    <td className="px-3 py-2.5 font-bold text-[var(--text-primary)]">
                      {row.itemTitle ?? row.itemId ?? '—'}
                    </td>
                    <td className="px-3 py-2.5 text-[var(--text-muted)]">
                      {fieldLabel(row.field)}
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusBadge tone="primary">
                        {displayValue(row.field, row.localValue)}
                      </StatusBadge>
                      {row.localTs && (
                        <div className="font-mono-tech mt-1 text-[10px] text-[var(--text-muted)]">
                          {row.localTs}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusBadge tone="clash">
                        {displayValue(row.field, row.cloudValue)}
                      </StatusBadge>
                      {row.cloudTs && (
                        <div className="font-mono-tech mt-1 text-[10px] text-[var(--text-muted)]">
                          {row.cloudTs}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ChamferBox>

      {/* 推送队列 */}
      <ChamferBox cut="md" tone="surface" innerClassName="p-5 space-y-3">
        <h2 className="font-display text-base font-extrabold text-[var(--text-primary)]">
          推送队列（{queue.length}）
        </h2>

        {queue.length === 0 ? (
          <ChibiMascot
            mood="sync"
            codeTag="SYNC QUEUE // IDLE"
            title="推送队列为空"
            description="修改已绑定条目的收藏状态、评分或单集观看进度后，待推送任务会自动在此排队。"
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[11px] font-bold text-[var(--text-muted)] uppercase">
                  <th className="px-3 py-2">条目</th>
                  <th className="px-3 py-2">操作</th>
                  <th className="px-3 py-2">状态</th>
                  <th className="px-3 py-2">尝试</th>
                  <th className="px-3 py-2">下次重试</th>
                  <th className="px-3 py-2">入队时间</th>
                  <th className="px-3 py-2 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {queue.map((row) => (
                  <tr key={row.id} className="hover:bg-[var(--bg-hover)]">
                    <td className="px-3 py-2.5 font-bold text-[var(--text-primary)]">
                      {row.itemTitle ?? row.itemId ?? '—'}
                    </td>
                    <td className="px-3 py-2.5 text-[var(--text-muted)]">
                      {OP_LABELS[row.op] ?? row.op}
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusBadge
                        tone={
                          row.status === 'done'
                            ? 'ok'
                            : row.status === 'failed'
                              ? 'danger'
                              : row.status === 'sending'
                                ? 'clash'
                                : 'warn'
                        }
                      >
                        {STATUS_LABELS[row.status] ?? row.status}
                      </StatusBadge>
                    </td>
                    <td className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]">
                      {row.attempts}
                    </td>
                    <td className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]">
                      {row.nextRetryAt ?? '—'}
                    </td>
                    <td className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]">
                      {row.createdAt}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      <button
                        type="button"
                        onClick={() => void handleDiscard(row.id)}
                        disabled={discarding !== null || row.status === 'sending'}
                        title={
                          row.status === 'sending'
                            ? '正在发送中，稍后再试'
                            : '只删除本地队列记录，不影响云端数据'
                        }
                        className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 font-bold text-[var(--text-muted)] hover:border-[var(--danger)] hover:text-[var(--danger-fg)] disabled:opacity-40"
                      >
                        <Trash2 className="h-3 w-3" />
                        {discarding === row.id ? '删除中…' : '删除'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </ChamferBox>
    </div>
  );
}
