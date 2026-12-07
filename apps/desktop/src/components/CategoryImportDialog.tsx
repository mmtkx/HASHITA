import { AlertTriangle, FolderTree } from 'lucide-react';
import { useMemo, useState } from 'react';

import { importCategoryDirs } from '../api';
import type { CategoryDirNode, CategoryDirRoot, CategoryImportItem } from '../api';
import TechModal from './ui/TechModal';

interface CategoryImportDialogProps {
  roots: CategoryDirRoot[];
  onClose: () => void;
  onImported: (categories: number, linked: number, messages: string[]) => void;
}

interface FlatNode {
  node: CategoryDirNode;
  parentPath: string | null;
}

function flatten(nodes: CategoryDirNode[], parentPath: string | null, out: FlatNode[]) {
  for (const node of nodes) {
    out.push({ node, parentPath });
    flatten(node.children, node.path, out);
  }
  return out;
}

/**
 * 目录 → 分类导入：把资源根下的目录树预览成可勾选的分类树。
 *
 * 默认勾选名字像「10月新番 / 1月恋爱番」的目录（含其父链）；到 5 层上限时提示用户迁移目录。
 */
export default function CategoryImportDialog({
  roots,
  onClose,
  onImported,
}: CategoryImportDialogProps) {
  const flat = useMemo(
    () =>
      flatten(
        roots.flatMap((root) => root.children),
        null,
        [],
      ),
    [roots],
  );
  const byPath = useMemo(() => new Map(flat.map((item) => [item.node.path, item])), [flat]);

  const [selected, setSelected] = useState<Set<string>>(() => {
    const next = new Set<string>();
    for (const { node } of flat) {
      if (!node.suggested) continue;
      let current: FlatNode | undefined = byPath.get(node.path);
      while (current) {
        next.add(current.node.path);
        current = current.parentPath ? byPath.get(current.parentPath) : undefined;
      }
    }
    return next;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const truncated = flat.some((item) => item.node.truncated);
  const selectedNodes = flat.filter((item) => selected.has(item.node.path));
  const linkedPreview = selectedNodes.reduce((sum, item) => sum + item.node.itemCount, 0);
  const deepNodes = selectedNodes.filter((item) => item.node.depth > 1).length;

  function toggle(path: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        // 取消时连同子孙一起取消，避免留下没有父级的孤立分类。
        const stack = [path];
        while (stack.length > 0) {
          const current = stack.pop();
          if (!current) break;
          next.delete(current);
          const entry = byPath.get(current);
          if (entry) stack.push(...entry.node.children.map((child) => child.path));
        }
      } else {
        // 勾选时补齐父链，分类树才不会断。
        let entry = byPath.get(path);
        while (entry) {
          next.add(entry.node.path);
          entry = entry.parentPath ? byPath.get(entry.parentPath) : undefined;
        }
      }
      return next;
    });
  }

  async function handleImport() {
    if (selected.size === 0) return;
    setBusy(true);
    setError(null);
    try {
      const items: CategoryImportItem[] = selectedNodes.map(({ node }) => {
        // 父目录只认「也被选中」的最近祖先。
        let parent = byPath.get(node.path)?.parentPath ?? null;
        while (parent && !selected.has(parent)) {
          parent = byPath.get(parent)?.parentPath ?? null;
        }
        return { path: node.path, name: node.name, parentPath: parent };
      });
      const result = await importCategoryDirs(items);
      onImported(result.categories, result.linked, result.messages);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <TechModal
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title="把目录导入为分类"
      subtitle={`已选 ${selected.size} 个 · 预计归类 ${linkedPreview} 个条目${deepNodes > 0 ? ` · 含 ${deepNodes} 个子分类` : ''}`}
      tag="CATEGORY // 03"
      tone="primary"
      disableClose={busy}
      wide
    >
      <div className="flex flex-col gap-3">
        {truncated && (
          <div className="clip-chamfer-sm flex items-start gap-2 border border-[var(--accent-tertiary)] bg-[var(--warn-soft)] px-3 py-2 text-[12px] leading-relaxed text-[var(--text-primary)]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-tertiary)]" />
            <span>
              部分目录的层级已达到分类上限（5 层），更深的子目录没有展开。请及时调整 /
              迁移目录结构， 否则更深的内容无法导入为分类。
            </span>
          </div>
        )}

        <div className="clip-chamfer-sm max-h-[42vh] overflow-y-auto border border-[var(--border-subtle)] bg-[var(--bg-deep)] p-2">
          {roots.map((root) => (
            <div key={root.rootPath} className="mb-2">
              <div className="flex items-center gap-2 px-2 py-1 text-[11px] font-bold text-[var(--text-muted)]">
                <FolderTree className="h-3.5 w-3.5" />
                {root.rootLabel}
                <span className="font-mono-tech text-[10px] opacity-70">
                  {root.kind === 'anime' ? '动画' : '游戏'}
                </span>
              </div>
              {root.children.map((node) => (
                <NodeRow
                  key={node.path}
                  node={node}
                  selected={selected}
                  onToggle={toggle}
                  disabled={busy}
                />
              ))}
            </div>
          ))}
        </div>

        {error && (
          <div className="clip-chamfer-sm border border-[var(--danger)] bg-[var(--danger-soft)] px-3 py-2 text-[12px] leading-relaxed">
            导入失败：{error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="clip-chamfer-sm border border-[var(--border-subtle)] px-3 py-1.5 text-[12px] font-bold text-[var(--text-muted)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void handleImport()}
            disabled={busy || selected.size === 0}
            className="clip-chamfer-sm bg-[var(--accent-primary)] px-3 py-1.5 text-[12px] font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-60"
          >
            {busy ? '正在导入…' : '导入选中分类'}
          </button>
        </div>
      </div>
    </TechModal>
  );
}

function NodeRow({
  node,
  selected,
  onToggle,
  disabled,
}: {
  node: CategoryDirNode;
  selected: Set<string>;
  onToggle: (path: string) => void;
  disabled: boolean;
}) {
  const checked = selected.has(node.path);
  return (
    <div>
      <label
        className={`flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-xs hover:bg-[var(--bg-hover)] ${
          checked ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
        }`}
        style={{ paddingLeft: `${8 + (node.depth - 1) * 16}px` }}
      >
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={() => onToggle(node.path)}
          className="h-3.5 w-3.5 accent-[var(--accent-primary)]"
        />
        <span className="min-w-0 flex-1 truncate font-bold">{node.name}</span>
        {node.itemCount > 0 && (
          <span className="clip-skew-badge bg-[var(--bg-panel)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
            {node.itemCount}
          </span>
        )}
        {node.truncated && (
          <span className="text-[10px] font-bold text-[var(--accent-tertiary)]">已达 5 层</span>
        )}
      </label>
      {node.children.map((child) => (
        <NodeRow
          key={child.path}
          node={child}
          selected={selected}
          onToggle={onToggle}
          disabled={disabled}
        />
      ))}
    </div>
  );
}
