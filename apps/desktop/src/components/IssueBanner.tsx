import { AlertCircle, ChevronDown, ChevronUp } from 'lucide-react';
import { useState } from 'react';

interface Props {
  title: string;
  items: string[];
  onDismiss?: () => void;
}

/**
 * 批量操作的问题汇总（自动匹配、批量刷新、导入结果等）。
 * 默认展示前两条与总数，其余折叠，需要时展开。
 */
export default function IssueBanner({ title, items, onDismiss }: Props) {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return null;

  const preview = items.slice(0, 2);
  const rest = items.length - preview.length;

  return (
    <div className="clip-chamfer-sm border border-[var(--accent-tertiary)] bg-[var(--warn-soft)] px-4 py-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-2 font-bold text-[var(--text-primary)]">
          <AlertCircle className="h-4 w-4 text-[var(--accent-tertiary)]" />
          {title}（{items.length} 项）
        </span>
        <div className="flex items-center gap-2">
          {items.length > preview.length && (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              className="clip-chamfer-sm inline-flex items-center gap-1 border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
            >
              {expanded ? (
                <>
                  <ChevronUp className="h-3.5 w-3.5" />
                  收起
                </>
              ) : (
                <>
                  <ChevronDown className="h-3.5 w-3.5" />
                  展开全部（{items.length}）
                </>
              )}
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              知道了
            </button>
          )}
        </div>
      </div>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-[var(--text-muted)]">
        {(expanded ? items : preview).map((item, index) => (
          <li key={`${index}-${item.slice(0, 12)}`}>{item}</li>
        ))}
        {!expanded && rest > 0 && <li className="opacity-75">还有 {rest} 项…</li>}
      </ul>
    </div>
  );
}
