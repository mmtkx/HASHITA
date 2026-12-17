import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  FolderPlus,
  FolderTree,
  Image as ImageIcon,
  Inbox,
  Layers,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import {
  assignItemsToCategory,
  categoryCoverImages,
  categoryCoverPreview,
  createCategory,
  deleteCategory,
  detectCategoryDirs,
  getSettings,
  itemCovers,
  listCategories,
  listCategoryCandidates,
  listCategoryItems,
  listUncategorizedItems,
  moveCategory,
  moveCategoryBeside,
  moveCategoryItem,
  renameCategory,
  setCategoryCover,
  setCategoryCoverImage,
  swapCategoryOrder,
  unassignItemsFromCategory,
} from '../api';
import type { Category, CategoryDirRoot, ItemCandidate, ItemKind } from '../api';
import CategoryImportDialog from '../components/CategoryImportDialog';
import MessageBar from '../components/MessageBar';
import UnclassifiedDialog from '../components/UnclassifiedDialog';
import type { MessageContent } from '../components/MessageBar';
import NsfwToggle from '../components/NsfwToggle';
import StatusBadge from '../components/ui/StatusBadge';

const KIND_LABEL: Record<ItemKind, string> = { anime: '动画', game: '游戏', video: '本地视频' };

type KindFilter = 'all' | ItemKind;

type DragPayload =
  { kind: 'items'; ids: string[]; scope?: 'drawer' | 'level' } | { kind: 'category'; id: string };

interface DragSlot {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

function slotIndexAt(slots: DragSlot[], x: number, y: number): number | null {
  if (slots.length === 0) return null;
  const last = slots[slots.length - 1];
  if (y > last.bottom + 12) return null;
  const rows: DragSlot[][] = [];
  for (const slot of slots) {
    const row = rows.find((candidate) => Math.abs(candidate[0].top - slot.top) < 8);
    if (row) row.push(slot);
    else rows.push([slot]);
  }
  let index = 0;
  for (const row of rows) {
    const top = Math.min(...row.map((slot) => slot.top));
    const bottom = Math.max(...row.map((slot) => slot.bottom));
    if (y > bottom) {
      index += row.length;
      continue;
    }
    if (y < top) break;
    for (const slot of row) {
      if (x > slot.left + slot.width / 2) index += 1;
    }
    break;
  }
  return index;
}

function captureSlots(ids: string[], refs: Map<string, HTMLElement>): DragSlot[] {
  return ids
    .map((id) => {
      const element = refs.get(id);
      if (!element) return null;
      const rect = element.getBoundingClientRect();
      return {
        id,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    })
    .filter((slot): slot is DragSlot => slot !== null);
}

const DRAWER_RENDER_LIMIT = 200;

interface Props {
  onOpen: (id: string) => void;
}

function folderLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

function sortSiblings(rows: Category[]): Category[] {
  return [...rows].sort(
    (left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name),
  );
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return window.btoa(binary);
}

/**
 * 分类浏览页：
 * 保留冻结坐标 Pointer 拖拽 + FLIP 让位动画，升级为和风斜切卡片与侧边待归类抽屉。
 */
export default function CategoriesPage({ onOpen }: Props) {
  const [categories, setCategories] = useState<Category[]>([]);
  const [candidates, setCandidates] = useState<ItemCandidate[]>([]);
  const [path, setPath] = useState<string[]>([]);
  const [levelItems, setLevelItems] = useState<ItemCandidate[]>([]);
  const [covers, setCovers] = useState<Record<string, string>>({});
  const [categoryCovers, setCategoryCovers] = useState<Record<string, string>>({});
  const [carousel, setCarousel] = useState<Record<string, string[]>>({});
  const [tick, setTick] = useState(0);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerWidth, setDrawerWidth] = useState(() => {
    const saved = Number(localStorage.getItem('hashita.catDrawerWidth'));
    return Number.isFinite(saved) && saved >= 240 ? saved : 320;
  });
  const [drawerKind, setDrawerKind] = useState<KindFilter>('all');
  const [drawerKeyword, setDrawerKeyword] = useState('');
  const [drawerSelected, setDrawerSelected] = useState<string[]>([]);

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [coverMenuFor, setCoverMenuFor] = useState<string | null>(null);
  const [pendingCoverId, setPendingCoverId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [itemDropIndex, setItemDropIndex] = useState<number | null>(null);
  const [nestTarget, setNestTarget] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    label: string;
    kind: DragPayload['kind'];
    categoryId: string | null;
    itemId: string | null;
    x: number;
    y: number;
  } | null>(null);
  const [dragHint, setDragHint] = useState<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const cardOffsets = useRef(new Map<string, { left: number; top: number }>());
  const suppressClick = useRef(false);
  const [hideNsfw, setHideNsfw] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** 「从目录导入」的候选树。 */
  const [categoryPrompt, setCategoryPrompt] = useState<CategoryDirRoot[] | null>(null);
  /** 「未分类」节点：未归入任何分类的条目与弹窗开关。 */
  const [unclassified, setUnclassified] = useState<ItemCandidate[]>([]);
  const [unclassifiedOpen, setUnclassifiedOpen] = useState(false);

  const currentId = path.length > 0 ? path[path.length - 1] : null;
  const current = categories.find((row) => row.id === currentId) ?? null;

  const reloadCategories = useCallback(async () => {
    setCategories(await listCategories());
  }, []);

  const reloadUnclassified = useCallback(async () => {
    setUnclassified(await listUncategorizedItems());
  }, []);

  const reloadCovers = useCallback(async () => {
    const [images, preview] = await Promise.all([categoryCoverImages(), categoryCoverPreview(5)]);
    setCategoryCovers(images);
    setCarousel(preview);
  }, []);

  useEffect(() => {
    Promise.all([reloadCategories(), reloadCovers(), getSettings()])
      .then(([, , settings]) => setHideNsfw(settings.hideNsfw))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [reloadCategories, reloadCovers]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const [levelRows, candidateRows, uncategorizedRows] = await Promise.all([
        currentId ? listCategoryItems(currentId) : Promise.resolve([]),
        listCategoryCandidates(currentId),
        listUncategorizedItems(),
      ]);
      if (cancelled) return;
      setLevelItems(levelRows);
      setCandidates(candidateRows);
      setUnclassified(uncategorizedRows);
    };
    load().catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      cancelled = true;
    };
  }, [currentId]);

  useEffect(() => {
    reloadCovers().catch((err: unknown) => console.warn('刷新分类封面失败', err));
  }, [hideNsfw, reloadCovers]);

  const dismissMessage = useCallback(() => {
    setError(null);
    setNotice(null);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), 4000);
    return () => window.clearInterval(timer);
  }, []);

  const childrenOf = useMemo(() => {
    const map = new Map<string | null, Category[]>();
    for (const category of categories) {
      const bucket = map.get(category.parentId) ?? [];
      bucket.push(category);
      map.set(category.parentId, bucket);
    }
    for (const [key, bucket] of map) map.set(key, sortSiblings(bucket));
    return map;
  }, [categories]);

  const levelChildren = childrenOf.get(currentId) ?? [];
  /** 隐藏成人内容时，未分类计数与列表也要跟着过滤。 */
  const unclassifiedVisible = unclassified.filter((item) => !(hideNsfw && item.nsfw === 'adult'));
  const draggingCategoryId = dragPreview?.kind === 'category' ? dragPreview.categoryId : null;

  const gridChildren = useMemo(() => {
    const siblings = draggingCategoryId
      ? levelChildren.filter((row) => row.id !== draggingCategoryId)
      : levelChildren;
    let index: number | null = dropIndex;
    if (index === null && draggingCategoryId) {
      const original = levelChildren.findIndex((row) => row.id === draggingCategoryId);
      if (original >= 0) index = Math.min(original, siblings.length);
    }
    const rows: (Category | null)[] = [...siblings];
    if (index !== null) rows.splice(index, 0, null);
    return rows;
  }, [levelChildren, draggingCategoryId, dropIndex]);

  const draggingItemId = dragPreview?.itemId ?? null;

  const setCardRef = useCallback((id: string, element: HTMLDivElement | null) => {
    if (element) cardRefs.current.set(id, element);
    else cardRefs.current.delete(id);
  }, []);

  // FLIP 动画：使用 offsetLeft/offsetTop 避免读取到动画中途的 transform。
  useLayoutEffect(() => {
    const next = new Map<string, { left: number; top: number }>();
    for (const [id, element] of cardRefs.current) {
      next.set(id, { left: element.offsetLeft, top: element.offsetTop });
    }
    for (const [id, position] of next) {
      const before = cardOffsets.current.get(id);
      const element = cardRefs.current.get(id);
      if (!before || !element) continue;
      const dx = before.left - position.left;
      const dy = before.top - position.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      element.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
        duration: 360,
        easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)',
      });
    }
    cardOffsets.current = next;
  });

  const message: MessageContent | null = dragHint
    ? { kind: 'hint', text: dragHint }
    : error
      ? { kind: 'error', text: error }
      : notice
        ? { kind: 'info', text: notice }
        : null;

  const visibleLevelItems = useMemo(
    () => (hideNsfw ? levelItems.filter((item) => item.nsfw !== 'adult') : levelItems),
    [levelItems, hideNsfw],
  );

  const itemGridChildren = useMemo(() => {
    const siblings = visibleLevelItems.filter((item) => item.id !== draggingItemId);
    let index: number | null = itemDropIndex;
    if (index === null && draggingItemId) {
      const original = visibleLevelItems.findIndex((item) => item.id === draggingItemId);
      if (original >= 0) index = Math.min(original, siblings.length);
    }
    const rows: (ItemCandidate | null)[] = [...siblings];
    if (index !== null) rows.splice(index, 0, null);
    return rows;
  }, [visibleLevelItems, draggingItemId, itemDropIndex]);

  const visibleCandidates = useMemo(() => {
    const lowered = drawerKeyword.trim().toLowerCase();
    return candidates.filter((item) => {
      if (hideNsfw && item.nsfw === 'adult') return false;
      if (lowered !== '') {
        const hit =
          item.title.toLowerCase().includes(lowered) ||
          item.folderPath.toLowerCase().includes(lowered);
        if (!hit) return false;
      }
      if (drawerKind !== 'all' && item.kind !== drawerKind) return false;
      return true;
    });
  }, [candidates, hideNsfw, drawerKind, drawerKeyword]);

  const drawerRows = useMemo(
    () => visibleCandidates.slice(0, DRAWER_RENDER_LIMIT),
    [visibleCandidates],
  );

  const coverIdsKey = useMemo(() => {
    const ids = new Set<string>();
    for (const item of levelItems) ids.add(item.id);
    if (drawerOpen) for (const item of drawerRows) ids.add(item.id);
    for (const list of Object.values(carousel)) for (const id of list) ids.add(id);
    return [...ids].sort().join(',');
  }, [levelItems, drawerRows, carousel, drawerOpen]);

  useEffect(() => {
    if (coverIdsKey === '') return;
    let cancelled = false;
    itemCovers(coverIdsKey.split(','))
      .then((map) => {
        if (!cancelled) setCovers((prev) => ({ ...prev, ...map }));
      })
      .catch((err: unknown) => console.warn('读取封面失败', err));
    return () => {
      cancelled = true;
    };
  }, [coverIdsKey]);

  function flash(msg: string) {
    setNotice(msg);
    setError(null);
  }

  async function run(work: () => Promise<void>) {
    setBusy(true);
    try {
      await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setNotice(null);
    } finally {
      setBusy(false);
    }
  }

  async function applyCategories(next: Promise<Category[]>) {
    setCategories(await next);
    await reloadCovers();
  }

  function enter(category: Category) {
    if (suppressClick.current) return;
    setPath((prev) => [...prev, category.id]);
    setDrawerSelected([]);
    setDrawerKeyword('');
    setAddMenuOpen(false);
    setCoverMenuFor(null);
  }

  function goTo(depth: number) {
    setPath((prev) => prev.slice(0, depth));
    setDrawerSelected([]);
    setAddMenuOpen(false);
    setCoverMenuFor(null);
  }

  async function submitCreate() {
    const name = draftName.trim();
    if (name === '') {
      setCreating(false);
      return;
    }
    await run(async () => {
      await applyCategories(createCategory(name, currentId));
      setCreating(false);
      setDraftName('');
      flash(`已新建「${name}」`);
    });
  }

  async function submitRename() {
    if (!renaming) return;
    const value = renaming.name.trim();
    const target = renaming.id;
    setRenaming(null);
    if (value === '') return;
    await run(async () => {
      await applyCategories(renameCategory(target, value));
      flash(`已改名为「${value}」`);
    });
  }

  async function handleDelete(category: Category) {
    const childCount = categories.filter((row) => row.parentId === category.id).length;
    const detail = childCount > 0 ? `连同 ${childCount} 个子分类一起删除，` : '';
    if (!window.confirm(`删除分类「${category.name}」？${detail}条目与磁盘文件不受影响。`)) return;
    await run(async () => {
      await applyCategories(deleteCategory(category.id));
      if (path.includes(category.id)) {
        setPath(path.slice(0, path.indexOf(category.id)));
      }
      // 分类删掉后，它下面的条目会重新变成「未分类」。
      await reloadUnclassified();
      flash(`已删除「${category.name}」`);
    });
  }

  async function handleSwap(category: Category, delta: number) {
    await run(async () => {
      setCategories(await swapCategoryOrder(category.id, delta));
    });
  }

  async function assignTo(categoryId: string, itemIds: string[]) {
    if (itemIds.length === 0) return;
    await run(async () => {
      await applyCategories(assignItemsToCategory(categoryId, itemIds));
      if (categoryId === currentId) {
        setLevelItems(await listCategoryItems(categoryId));
        setCandidates(await listCategoryCandidates(categoryId));
      }
      setDrawerSelected([]);
      await reloadUnclassified();
      const name = categories.find((row) => row.id === categoryId)?.name ?? '分类';
      flash(`已把 ${itemIds.length} 个条目加入「${name}」`);
    });
  }

  async function removeFromCategory(itemId: string) {
    if (!currentId) return;
    await run(async () => {
      await applyCategories(unassignItemsFromCategory(currentId, [itemId]));
      setLevelItems(await listCategoryItems(currentId));
      setCandidates(await listCategoryCandidates(currentId));
      await reloadUnclassified();
      flash('已从当前分类移出（未删除文件）');
    });
  }

  async function reparent(draggedId: string, parentId: string | null) {
    if (draggedId === parentId) return;
    await run(async () => {
      await applyCategories(moveCategory(draggedId, parentId, null));
      flash('已调整分类层级');
    });
  }

  async function moveItem(itemId: string, index: number) {
    if (!currentId) return;
    const siblings = visibleLevelItems.filter((item) => item.id !== itemId);
    if (siblings.length === 0) return;
    const currentIndex = visibleLevelItems.findIndex((item) => item.id === itemId);
    const slot = Math.max(0, Math.min(index, siblings.length));
    if (slot === currentIndex) return;
    const after = slot !== 0;
    const target = after ? siblings[slot - 1] : siblings[0];
    await run(async () => {
      setLevelItems(await moveCategoryItem(currentId, itemId, target.id, after));
      flash(after ? '已调整条目顺序' : '已移到最前');
    });
  }

  async function insertAt(draggedId: string, index: number) {
    const siblings = levelChildren.filter((row) => row.id !== draggedId);
    if (siblings.length === 0) return;
    const currentIndex = levelChildren.findIndex((row) => row.id === draggedId);
    const slot = Math.max(0, Math.min(index, siblings.length));
    if (slot === currentIndex) return;
    const after = slot !== 0;
    const target = after ? siblings[slot - 1] : siblings[0];
    await run(async () => {
      await applyCategories(moveCategoryBeside(draggedId, target.id, after));
      flash(after ? '已调整顺序' : '已移到最前');
    });
  }

  async function chooseCover(category: Category, kind: 'title' | 'carousel') {
    setCoverMenuFor(null);
    await run(async () => {
      await applyCategories(setCategoryCover(category.id, kind));
      flash(kind === 'title' ? '封面已改回名称' : '封面改为轮播条目');
    });
  }

  function pickCoverFile(category: Category) {
    setCoverMenuFor(null);
    setPendingCoverId(category.id);
    fileInputRef.current?.click();
  }

  async function handleCoverFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    const targetId = pendingCoverId;
    setPendingCoverId(null);
    if (!file || !targetId) return;
    const data = toBase64(await file.arrayBuffer());
    await run(async () => {
      await applyCategories(setCategoryCoverImage(targetId, file.name, data));
      flash('封面已更新');
    });
  }

  function beginDrag(event: ReactPointerEvent, payload: DragPayload) {
    if (event.button !== 0) return;
    const origin = event.target;
    if (origin instanceof HTMLElement && origin.closest('input, button, select, textarea')) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const draggedId = payload.kind === 'category' ? payload.id : null;
    let active = false;
    let hovered: string | null = null;
    let crumbAt: string | null = null;
    let dropAt: number | null = null;
    let itemDropAt: number | null = null;
    let nestAt: string | null = null;
    const label = payload.kind === 'category' ? '移动分类' : `移动 ${payload.ids.length} 个条目`;
    const draggedName =
      payload.kind === 'category'
        ? (categories.find((row) => row.id === payload.id)?.name ?? '分类')
        : `${payload.ids.length} 个条目`;
    const layerName = current ? `「${current.name}」` : '根层';

    const nameOf = (id: string) => categories.find((row) => row.id === id)?.name ?? '分类';
    const siblings = draggedId !== null ? levelChildren.filter((row) => row.id !== draggedId) : [];

    let slots: DragSlot[] = [];
    let itemSlots: DragSlot[] = [];
    const levelItemIds =
      payload.kind === 'items' && payload.scope === 'level' && payload.ids.length === 1
        ? visibleLevelItems.filter((item) => item.id !== payload.ids[0]).map((item) => item.id)
        : [];
    const draggedItemId =
      payload.kind === 'items' && payload.scope === 'level' && payload.ids.length === 1
        ? payload.ids[0]
        : null;

    const nestAtPoint = (x: number, y: number): string | null => {
      const element = document.elementFromPoint(x, y);
      const card =
        element instanceof HTMLElement ? element.closest<HTMLElement>('[data-drop]') : null;
      if (!card || !card.classList.contains('cat-card')) return null;
      const id = card.dataset.drop ?? null;
      if (!id || id === draggedId) return null;
      const rect = card.getBoundingClientRect();
      const insideX = x > rect.left + rect.width * 0.3 && x < rect.right - rect.width * 0.3;
      const insideY = y > rect.top + rect.height * 0.3 && y < rect.bottom - rect.height * 0.3;
      return insideX && insideY ? id : null;
    };

    const describeSlot = (index: number): string => {
      if (siblings.length === 0) return `松开：把「${draggedName}」移到${layerName}末尾`;
      if (index <= 0) return `松开：把「${draggedName}」插到最前`;
      if (index >= siblings.length) return `松开：把「${draggedName}」插到最后`;
      return `松开：把「${draggedName}」插到「${siblings[index - 1].name}」和「${
        siblings[index].name
      }」之间`;
    };

    const onMove = (move: PointerEvent) => {
      if (!active && Math.hypot(move.clientX - startX, move.clientY - startY) < 5) return;
      if (!active) {
        active = true;
        suppressClick.current = true;
        try {
          document.body.setPointerCapture(event.pointerId);
        } catch {
          // 忽略不支持捕获的环境
        }
        if (draggedId !== null) {
          slots = captureSlots(
            siblings.map((row) => row.id),
            cardRefs.current,
          );
        } else if (draggedItemId !== null) {
          itemSlots = captureSlots(levelItemIds, cardRefs.current);
        }
      }
      setDragPreview({
        label,
        kind: payload.kind,
        categoryId: draggedId,
        itemId: draggedItemId,
        x: move.clientX,
        y: move.clientY,
      });

      if (payload.kind === 'items') {
        const element = document.elementFromPoint(move.clientX, move.clientY);
        const card =
          element instanceof HTMLElement ? element.closest<HTMLElement>('[data-drop]') : null;
        const isCard = card?.classList.contains('cat-card') ?? false;
        hovered = isCard ? (card?.dataset.drop ?? null) : null;
        setDropTarget(hovered);
        if (hovered) {
          itemDropAt = null;
          setItemDropIndex(null);
          setDragHint(`松开：把 ${payload.ids.length} 个条目加入「${nameOf(hovered)}」`);
          return;
        }
        if (draggedItemId !== null) {
          const index = slotIndexAt(itemSlots, move.clientX, move.clientY);
          if (index !== null) {
            itemDropAt = index;
            setItemDropIndex(index);
            setDragHint(
              index >= levelItemIds.length
                ? '松开：移到最后一个'
                : `松开：插到第 ${index + 1} 个位置`,
            );
            return;
          }
        }
        itemDropAt = null;
        setItemDropIndex(null);
        const insideMain = element instanceof HTMLElement && element.closest('.cat-main') !== null;
        if (payload.scope !== 'level' && currentId && insideMain) {
          hovered = currentId;
          setDropTarget(currentId);
          setDragHint(`松开：加入「${current?.name ?? '当前分类'}」`);
          return;
        }
        setDropTarget(null);
        setDragHint(
          payload.scope === 'level' ? '在条目之间拖动可调整顺序' : '拖到某个分类卡片上即可归类',
        );
        return;
      }

      const element = document.elementFromPoint(move.clientX, move.clientY);
      const crumb =
        element instanceof HTMLElement ? element.closest<HTMLElement>('.cat-crumb') : null;
      crumbAt = crumb ? (crumb.dataset.drop ?? null) : null;
      if (crumbAt !== null) {
        setNestTarget(null);
        setDropTarget(crumbAt);
        setDragHint(`松开：把「${draggedName}」移到「${crumb?.textContent ?? ''}」`);
        return;
      }

      const nest = nestAtPoint(move.clientX, move.clientY);
      nestAt = nest;
      setNestTarget(nest);
      setDropTarget(null);
      if (nest) {
        setDragHint(`松开：把「${draggedName}」放进「${nameOf(nest)}」`);
        return;
      }

      const index = slotIndexAt(slots, move.clientX, move.clientY);
      if (index !== null) {
        dropAt = index;
        setDropIndex(index);
        setDragHint(describeSlot(index));
      } else if (dropAt === null) {
        setDragHint('拖到卡片之间可以调整顺序');
      }
    };

    let finished = false;
    const endDrag = (commit: boolean) => {
      if (finished) return;
      finished = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onBlur);
      try {
        document.body.releasePointerCapture(event.pointerId);
      } catch {
        // 忽略
      }
      setDragPreview(null);
      setDropTarget(null);
      setDropIndex(null);
      setItemDropIndex(null);
      setNestTarget(null);
      setDragHint(null);
      if (!active) {
        suppressClick.current = false;
        return;
      }
      if (commit) {
        if (payload.kind === 'items') {
          if (hovered) {
            void assignTo(hovered, payload.ids);
          } else if (draggedItemId !== null && itemDropAt !== null) {
            void moveItem(draggedItemId, itemDropAt);
          }
        } else if (draggedId !== null) {
          if (crumbAt !== null) {
            void reparent(draggedId, crumbAt === 'root' ? null : crumbAt);
          } else if (nestAt !== null) {
            void reparent(draggedId, nestAt);
          } else if (dropAt !== null) {
            void insertAt(draggedId, dropAt);
          }
        }
      }
      window.setTimeout(() => {
        suppressClick.current = false;
      }, 0);
    };
    const onPointerUp = () => endDrag(true);
    const onPointerCancel = () => endDrag(false);
    const onBlur = () => endDrag(false);

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onBlur);
  }

  function beginDrawerResize(event: ReactPointerEvent) {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = drawerWidth;
    const onMove = (move: PointerEvent) => {
      const next = Math.min(720, Math.max(240, startWidth - (move.clientX - startX)));
      setDrawerWidth(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setDrawerWidth((value) => {
        localStorage.setItem('hashita.catDrawerWidth', String(value));
        return value;
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function categoryCoverContent(category: Category, index: number) {
    if (category.coverKind === 'image' && categoryCovers[category.id]) {
      return (
        <img
          src={categoryCovers[category.id]}
          alt={`${category.name} 封面`}
          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
        />
      );
    }
    if (category.coverKind === 'carousel') {
      const ids = carousel[category.id] ?? [];
      const id = ids.length > 0 ? ids[(tick + index) % ids.length] : null;
      if (id && covers[id]) {
        return (
          <img
            src={covers[id]}
            alt={`${category.name} 封面`}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
          />
        );
      }
    }
    return (
      <div className="hashita-stripes flex h-full w-full items-center justify-center p-4 text-center">
        <span className="font-display text-lg font-black tracking-wide text-[var(--text-primary)]">
          {category.name}
        </span>
      </div>
    );
  }

  return (
    <div
      className="flex h-full flex-col space-y-4 pb-6"
      onClick={() => {
        setAddMenuOpen(false);
        setCoverMenuFor(null);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/bmp,image/gif"
        className="hidden"
        onChange={(event) => void handleCoverFile(event)}
      />

      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="font-mono-tech flex items-center gap-2 text-[11px] font-bold tracking-[0.2em] text-[var(--accent-secondary)] uppercase">
            <span className="h-2 w-2 bg-[var(--accent-primary)]" />
            TAXONOMY // TREE & DRAG MATRIX
          </div>
          <h1 className="font-display mt-0.5 text-2xl font-black tracking-wide text-[var(--text-primary)]">
            分类树浏览
          </h1>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            分类卡片可逐层下钻；把条目拖到卡片上即可归类，拖到卡片中心可嵌套子分类（上限 8 层）。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              void (async () => {
                try {
                  const roots = await detectCategoryDirs();
                  if (roots.length === 0) {
                    flash('没有找到可导入的目录结构（根目录下需要有分类层级的子目录）。');
                    return;
                  }
                  setCategoryPrompt(roots);
                } catch (err) {
                  flash(err instanceof Error ? err.message : String(err));
                }
              })();
            }}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3.5 py-2 text-xs font-bold text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]"
          >
            <FolderTree className="h-3.5 w-3.5" />
            从目录导入
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setCreating(true);
            }}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 bg-[var(--accent-primary)] px-3.5 py-2 text-xs font-extrabold text-[var(--text-on-primary)] hover:brightness-110"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            新建分类
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setDrawerOpen((prev) => !prev);
            }}
            className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-clash)] bg-[var(--accent-secondary-soft)] px-3.5 py-2 text-xs font-bold text-[var(--text-primary)] hover:bg-[var(--accent-secondary)] hover:text-[var(--text-on-secondary)]"
          >
            {drawerOpen ? (
              <PanelRightClose className="h-3.5 w-3.5" />
            ) : (
              <PanelRightOpen className="h-3.5 w-3.5" />
            )}
            {drawerOpen ? '收起待归类' : '待归类条目'}
          </button>
          <NsfwToggle hidden={hideNsfw} onChange={setHideNsfw} />
        </div>
      </header>

      <MessageBar message={message} onDismiss={dismissMessage} />

      {categoryPrompt && (
        <CategoryImportDialog
          roots={categoryPrompt}
          onClose={() => setCategoryPrompt(null)}
          onImported={(categories, linked, messages) => {
            setCategoryPrompt(null);
            void applyCategories(listCategories());
            void reloadUnclassified();
            flash(
              `已导入 ${categories} 个分类，归类 ${linked} 个条目。${
                messages.length > 0 ? `（${messages.length} 条提示）` : ''
              }`,
            );
          }}
        />
      )}

      {/* 面包屑导航（带 data-drop 拖拽整层移入） */}
      <nav className="flex flex-wrap items-center gap-1.5 text-xs" aria-label="分类路径">
        <button
          type="button"
          data-drop="root"
          onClick={() => goTo(0)}
          className={`cat-crumb clip-skew-badge border px-3 py-1 font-bold transition ${
            dropTarget === 'root'
              ? 'border-[var(--accent-secondary)] bg-[var(--accent-secondary)] text-[var(--text-on-secondary)]'
              : path.length === 0
                ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          全部分类
        </button>

        {path.map((id, depth) => {
          const node = categories.find((row) => row.id === id);
          if (!node) return null;
          const isLast = depth === path.length - 1;
          return (
            <span key={id} className="inline-flex items-center gap-1.5">
              <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              <button
                type="button"
                data-drop={id}
                onClick={() => goTo(depth + 1)}
                className={`cat-crumb clip-skew-badge border px-3 py-1 font-bold transition ${
                  dropTarget === id
                    ? 'border-[var(--accent-secondary)] bg-[var(--accent-secondary)] text-[var(--text-on-secondary)]'
                    : isLast
                      ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                }`}
              >
                {node.name}
              </button>
            </span>
          );
        })}
      </nav>

      {creating && (
        <div
          className="clip-chamfer-sm flex flex-wrap items-center gap-2 border border-[var(--accent-primary)] bg-[var(--bg-surface)] p-3"
          onClick={(event) => event.stopPropagation()}
        >
          <input
            className="clip-chamfer-sm min-w-[220px] flex-1 border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
            placeholder={current ? `在「${current.name}」下新建子分类` : '分类名称'}
            value={draftName}
            autoFocus
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void submitCreate();
              if (event.key === 'Escape') setCreating(false);
            }}
          />
          <button
            type="button"
            onClick={() => void submitCreate()}
            className="clip-chamfer-sm bg-[var(--accent-primary)] px-3.5 py-1.5 text-xs font-extrabold text-[var(--text-on-primary)]"
          >
            创建
          </button>
          <button
            type="button"
            onClick={() => setCreating(false)}
            className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold text-[var(--text-muted)]"
          >
            取消
          </button>
        </div>
      )}

      {unclassifiedOpen && (
        <UnclassifiedDialog
          items={unclassified}
          categories={categories}
          hideNsfw={hideNsfw}
          onClose={() => setUnclassifiedOpen(false)}
          onAssigned={() => {
            setUnclassifiedOpen(false);
            void applyCategories(listCategories());
            void reloadUnclassified();
            flash('已把选中的未分类条目归入目标分类');
          }}
        />
      )}

      {/* 主体：左侧分类/条目网格 + 右侧可缩放抽屉 */}
      <div className="flex min-h-0 flex-1 gap-4">
        <div
          data-drop={currentId ?? 'root'}
          className={`cat-main min-h-[320px] min-w-0 flex-1 overflow-y-auto pr-1 transition ${
            dropTarget !== null && dropTarget === currentId
              ? 'ring-2 ring-[var(--accent-secondary)] ring-offset-2 ring-offset-[var(--bg-void)]'
              : ''
          }`}
        >
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {/* 虚拟节点：未分类。只在根层、且没在拖分类时出现，不参与排序与拖拽。 */}
            {!currentId && !draggingCategoryId && (
              <button
                type="button"
                onClick={() => setUnclassifiedOpen(true)}
                title="查看所有还没归入分类的条目"
                className="cat-uncat clip-chamfer-card flex min-h-40 flex-col justify-between border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-left transition hover:border-[var(--accent-tertiary)]"
              >
                <div className="flex items-center gap-2 text-xs font-bold text-[var(--text-muted)]">
                  <Inbox className="h-4 w-4" />
                  未分类
                </div>
                <div className="font-display text-3xl font-black text-[var(--text-primary)]">
                  {unclassifiedVisible.length}
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">还没归入任何分类的条目</div>
              </button>
            )}
            {gridChildren.map((category, index) => {
              if (category === null) {
                return (
                  <div
                    key="cat-gap"
                    aria-hidden
                    className={`cat-drop-placeholder ${nestTarget ? 'opacity-35' : 'opacity-90'}`}
                  />
                );
              }
              const isDrop = dropTarget === category.id;
              const isNest = nestTarget === category.id;
              return (
                <div
                  key={category.id}
                  ref={(element) => setCardRef(category.id, element)}
                  data-drop={category.id}
                  onClick={() => enter(category)}
                  onPointerDown={(event) => beginDrag(event, { kind: 'category', id: category.id })}
                  className={`cat-card group clip-chamfer-card relative cursor-pointer p-[1.5px] transition-colors ${
                    isNest
                      ? 'bg-[var(--accent-tertiary)] shadow-[0_0_24px_var(--warn-soft)]'
                      : isDrop
                        ? 'bg-[var(--accent-primary)]'
                        : 'bg-[var(--border-subtle)] hover:bg-[var(--accent-secondary)]'
                  }`}
                >
                  <div className="clip-chamfer-card relative flex h-full flex-col bg-[var(--bg-surface)]">
                    <div className="relative aspect-[4/3] w-full overflow-hidden bg-[var(--bg-deep)]">
                      {categoryCoverContent(category, index)}
                      {category.coverKind === 'carousel' && (
                        <div className="absolute right-2 bottom-2 flex gap-1">
                          {(carousel[category.id] ?? []).map((id, dot, list) => (
                            <span
                              key={id}
                              className={`h-1.5 w-3 transition ${
                                dot === tick % Math.max(1, list.length)
                                  ? 'bg-[var(--accent-primary)]'
                                  : 'bg-[var(--dot-inactive)]'
                              }`}
                            />
                          ))}
                        </div>
                      )}
                      <div
                        className="absolute top-2 right-2 z-20 flex gap-1 opacity-0 transition group-hover:opacity-100"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => setCoverMenuFor(category.id)}
                          title="设置封面"
                          className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-void)_85%,transparent)] px-2 py-1 text-[11px] font-bold hover:border-[var(--accent-secondary)]"
                        >
                          <ImageIcon className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCreating(false);
                            setRenaming({ id: category.id, name: category.name });
                          }}
                          className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-void)_85%,transparent)] px-2 py-1 text-[11px] font-bold hover:border-[var(--accent-secondary)]"
                        >
                          改名
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDelete(category)}
                          className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-void)_85%,transparent)] px-2 py-1 text-[11px] font-bold text-[var(--danger)] hover:border-[var(--danger)]"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    {coverMenuFor === category.id && (
                      <div
                        className="clip-chamfer-sm absolute top-10 right-2 z-30 w-36 border border-[var(--border-clash)] bg-[var(--bg-surface)] p-1 text-xs shadow-2xl"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          onClick={() => void chooseCover(category, 'title')}
                          className="block w-full px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
                        >
                          名称黑底
                        </button>
                        <button
                          type="button"
                          onClick={() => pickCoverFile(category)}
                          className="block w-full px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
                        >
                          本地图片…
                        </button>
                        <button
                          type="button"
                          onClick={() => void chooseCover(category, 'carousel')}
                          className="block w-full px-2.5 py-1.5 text-left hover:bg-[var(--bg-hover)]"
                        >
                          轮播条目封面
                        </button>
                      </div>
                    )}

                    <div className="space-y-1.5 border-t border-[var(--border-subtle)] p-3">
                      {renaming?.id === category.id ? (
                        <input
                          className="clip-chamfer-sm w-full border border-[var(--accent-secondary)] bg-[var(--bg-deep)] px-2 py-1 text-xs text-[var(--text-primary)] focus:outline-none"
                          value={renaming.name}
                          autoFocus
                          onClick={(event) => event.stopPropagation()}
                          onChange={(event) =>
                            setRenaming({ id: category.id, name: event.target.value })
                          }
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') void submitRename();
                            if (event.key === 'Escape') setRenaming(null);
                          }}
                          onBlur={() => void submitRename()}
                        />
                      ) : (
                        <div
                          className="truncate text-sm font-bold text-[var(--text-primary)]"
                          title={category.name}
                        >
                          {category.coverKind === 'title'
                            ? `共 ${category.itemCount} 条`
                            : category.name}
                        </div>
                      )}

                      <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                        <div className="flex items-center gap-1.5">
                          <StatusBadge tone="warn">分类</StatusBadge>
                          <span className="font-mono-tech">{category.itemCount} 条</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            title="上移"
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleSwap(category, -1);
                            }}
                            className="p-0.5 hover:text-[var(--accent-secondary)]"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title="下移"
                            onClick={(event) => {
                              event.stopPropagation();
                              void handleSwap(category, 1);
                            }}
                            className="p-0.5 hover:text-[var(--accent-secondary)]"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}

            {itemGridChildren.map((item) => {
              if (item === null) {
                return <div key="item-gap" aria-hidden className="cat-drop-placeholder" />;
              }
              return (
                <div
                  key={item.id}
                  ref={(element) => setCardRef(item.id, element)}
                  onClick={() => {
                    if (suppressClick.current) return;
                    onOpen(item.id);
                  }}
                  onPointerDown={(event) =>
                    beginDrag(event, { kind: 'items', ids: [item.id], scope: 'level' })
                  }
                  title="拖到分类卡片上可移入该分类；在条目之间拖动可调整顺序"
                  className="group clip-chamfer-card cursor-pointer bg-[var(--border-subtle)] p-[1.5px] transition-colors hover:bg-[var(--accent-secondary)]"
                >
                  <div className="clip-chamfer-card flex h-full flex-col bg-[var(--bg-surface)]">
                    <div className="relative aspect-[4/3] w-full overflow-hidden bg-[var(--bg-deep)]">
                      {covers[item.id] ? (
                        <img
                          src={covers[item.id]}
                          alt={`${item.title} 封面`}
                          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
                        />
                      ) : (
                        <div className="hashita-stripes flex h-full w-full items-center justify-center text-lg font-black text-[var(--text-muted)]">
                          {item.title.slice(0, 2)}
                        </div>
                      )}
                      <div
                        className="absolute top-2 right-2 opacity-0 transition group-hover:opacity-100"
                        onClick={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          title="从当前分类移出；条目与磁盘文件都不会删除"
                          onClick={() => void removeFromCategory(item.id)}
                          className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[color-mix(in_oklch,var(--bg-void)_85%,transparent)] px-2 py-1 text-[11px] font-bold hover:border-[var(--danger)] hover:text-[var(--danger-fg)]"
                        >
                          移出分类
                        </button>
                      </div>
                    </div>
                    <div className="space-y-1.5 border-t border-[var(--border-subtle)] p-3">
                      <div
                        className="truncate text-sm font-bold text-[var(--text-primary)]"
                        title={item.title}
                      >
                        {item.title}
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                        <StatusBadge
                          tone={
                            item.kind === 'anime'
                              ? 'primary'
                              : item.kind === 'video'
                                ? 'ok'
                                : 'clash'
                          }
                        >
                          {KIND_LABEL[item.kind]}
                        </StatusBadge>
                        <span className="font-mono-tech truncate">
                          {folderLabel(item.folderPath)}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}

            {/* 新增 / 添加入口卡 */}
            <div
              onClick={(event) => {
                event.stopPropagation();
                setAddMenuOpen((prev) => !prev);
              }}
              className="group clip-chamfer-card relative cursor-pointer border-2 border-dashed border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 transition hover:border-[var(--accent-primary)]"
            >
              <div className="flex h-full min-h-[150px] flex-col items-center justify-center gap-2 text-center">
                <div className="clip-chamfer-sm flex h-11 w-11 items-center justify-center bg-[var(--accent-primary-soft)] text-[var(--accent-primary)] group-hover:bg-[var(--accent-primary)] group-hover:text-[var(--text-on-primary)]">
                  <Plus className="h-5 w-5" />
                </div>
                <div className="text-sm font-bold text-[var(--text-primary)]">新增 / 添加</div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  {current ? `在「${current.name}」下` : '根层'}
                </div>
              </div>

              {addMenuOpen && (
                <div
                  className="clip-chamfer-sm absolute right-2 bottom-2 left-2 z-30 space-y-1 border border-[var(--border-clash)] bg-[var(--bg-surface)] p-1.5 shadow-2xl"
                  onClick={(event) => event.stopPropagation()}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setAddMenuOpen(false);
                      setCreating(true);
                    }}
                    className="flex w-full items-center gap-2 p-2 text-left text-xs hover:bg-[var(--bg-hover)]"
                  >
                    <FolderPlus className="h-4 w-4 text-[var(--accent-primary)]" />
                    <div>
                      <div className="font-bold">新建分类</div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {current ? `在「${current.name}」下建子分类` : '在根层建一个分类'}
                      </div>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAddMenuOpen(false);
                      setDrawerOpen(true);
                    }}
                    className="flex w-full items-center gap-2 p-2 text-left text-xs hover:bg-[var(--bg-hover)]"
                  >
                    <Layers className="h-4 w-4 text-[var(--accent-secondary)]" />
                    <div>
                      <div className="font-bold">添加条目</div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        从待归类列表把条目拖进分类
                      </div>
                    </div>
                  </button>
                </div>
              )}
            </div>
          </div>

          {levelChildren.length === 0 && visibleLevelItems.length === 0 && (
            <p className="mt-4 text-xs text-[var(--text-muted)]">
              {current
                ? '这个分类还是空的：点「新增 / 添加」新建子分类，或从右侧把条目拖进来。'
                : '还没有分类：点「新建分类」创建第一个分类。'}
            </p>
          )}
        </div>

        {/* 右侧待归类抽屉 */}
        {drawerOpen && (
          <aside
            style={{ width: `${drawerWidth}px` }}
            onClick={(event) => event.stopPropagation()}
            className="clip-chamfer-md relative flex shrink-0 flex-col border border-[var(--border-clash)] bg-[var(--bg-surface)] p-3"
          >
            <div
              onPointerDown={beginDrawerResize}
              title="拖动调整宽度"
              className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize hover:bg-[var(--accent-secondary)]"
            />
            <div className="mb-2 flex items-center justify-between">
              <strong className="font-display text-sm font-extrabold text-[var(--text-primary)]">
                待归类条目
              </strong>
              <button
                type="button"
                title="收起"
                onClick={() => setDrawerOpen(false)}
                className="p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mb-2 flex gap-1 bg-[var(--bg-deep)] p-1">
              {(['all', 'anime', 'game', 'video'] as KindFilter[]).map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setDrawerKind(value)}
                  className={`clip-skew-badge flex-1 py-1 text-xs font-bold transition ${
                    drawerKind === value
                      ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {value === 'all' ? '全部' : KIND_LABEL[value]}
                </button>
              ))}
            </div>

            <input
              className="clip-chamfer-sm mb-2 w-full border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent-secondary)] focus:outline-none"
              placeholder="搜索标题或路径"
              value={drawerKeyword}
              onChange={(event) => setDrawerKeyword(event.target.value)}
            />

            <p className="mb-2 text-[11px] text-[var(--text-muted)]">
              {current
                ? `拖到左侧分类卡片即可加入；或勾选后加入「${current.name}」`
                : '进入一个分类后，才能把勾选的条目直接加入'}
            </p>

            <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
              {drawerRows.map((item) => {
                const picked = drawerSelected.includes(item.id);
                return (
                  <div
                    key={item.id}
                    onPointerDown={(event) =>
                      beginDrag(event, {
                        kind: 'items',
                        ids: picked ? drawerSelected : [item.id],
                      })
                    }
                    onClick={() => {
                      if (suppressClick.current) return;
                      setDrawerSelected((prev) =>
                        prev.includes(item.id)
                          ? prev.filter((value) => value !== item.id)
                          : [...prev, item.id],
                      );
                    }}
                    className={`clip-chamfer-sm flex cursor-pointer items-center gap-2.5 border p-2 transition ${
                      picked
                        ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-panel)] hover:border-[var(--accent-secondary)]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={picked}
                      readOnly
                      aria-label={`选择 ${item.title}`}
                      className="accent-[var(--accent-primary)]"
                    />
                    <div className="clip-chamfer-sm flex h-9 w-7 shrink-0 items-center justify-center overflow-hidden bg-[var(--bg-deep)] text-[10px] font-bold text-[var(--text-muted)]">
                      {covers[item.id] ? (
                        <img src={covers[item.id]} alt="" className="h-full w-full object-cover" />
                      ) : (
                        <span>{item.title.slice(0, 1)}</span>
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div
                        className="truncate text-xs font-bold text-[var(--text-primary)]"
                        title={item.title}
                      >
                        {item.title}
                      </div>
                      <div className="font-mono-tech truncate text-[10px] text-[var(--text-muted)]">
                        {KIND_LABEL[item.kind]} · {folderLabel(item.folderPath)}
                      </div>
                    </div>
                  </div>
                );
              })}

              {visibleCandidates.length > drawerRows.length && (
                <p className="py-2 text-center text-[11px] text-[var(--text-muted)]">
                  还有 {visibleCandidates.length - drawerRows.length} 条未显示，用搜索或类型筛选收窄
                </p>
              )}
              {visibleCandidates.length === 0 && (
                <p className="py-6 text-center text-xs text-[var(--text-muted)]">
                  没有待归类的条目。
                </p>
              )}
            </div>

            <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2 text-xs">
              <span className="text-[var(--text-muted)]">已选 {drawerSelected.length} 个</span>
              <button
                type="button"
                disabled={busy || currentId === null || drawerSelected.length === 0}
                onClick={() => currentId && void assignTo(currentId, drawerSelected)}
                className="clip-chamfer-sm bg-[var(--accent-primary)] px-3 py-1.5 font-extrabold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-40"
              >
                加入当前分类
              </button>
            </div>
          </aside>
        )}
      </div>

      {dragPreview && (
        <div className="cat-ghost" style={{ left: dragPreview.x + 14, top: dragPreview.y + 14 }}>
          {dragPreview.label}
        </div>
      )}
    </div>
  );
}
