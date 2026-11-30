import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

import {
  assignItemsToCategory,
  categoryCoverImages,
  categoryCoverPreview,
  createCategory,
  deleteCategory,
  getSettings,
  itemCovers,
  listCategories,
  listCategoryCandidates,
  listCategoryItems,
  moveCategory,
  moveCategoryBeside,
  moveCategoryItem,
  renameCategory,
  setCategoryCover,
  setCategoryCoverImage,
  swapCategoryOrder,
  unassignItemsFromCategory,
} from '../api';
import type { Category, ItemCandidate, ItemKind } from '../api';
import MessageBar from '../components/MessageBar';
import type { MessageContent } from '../components/MessageBar';
import NsfwToggle from '../components/NsfwToggle';

const KIND_LABEL: Record<ItemKind, string> = { anime: '动画', game: '游戏' };

type KindFilter = 'all' | ItemKind;

type DragPayload =
  { kind: 'items'; ids: string[]; scope?: 'drawer' | 'level' } | { kind: 'category'; id: string };

/** 拖动开始时冻结的一张卡片布局，用于计算「光标在哪两张卡之间」。 */
interface DragSlot {
  id: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * 光标落在「哪两个槽位之间」：先按行累计整行，再在该行里数越过了几个槽位的中线。
 *
 * 拖动开始时把位置冻结下来（`DragSlot`），因此结果不受占位卡造成的位移影响。
 */
function slotIndexAt(slots: DragSlot[], x: number, y: number): number | null {
  if (slots.length === 0) return null;
  const last = slots[slots.length - 1];
  // 明显落在卡片区域下方（条目行、空白）：保持当前槽位，不要一路滑到末尾。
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

/// 抽屉一次渲染的上限；超过时提示用搜索收窄。
const DRAWER_RENDER_LIMIT = 200;

interface Props {
  onOpen: (id: string) => void;
}

/** 抽屉候选没有探测过的文件信息，用目录名当副标题（同级重名时靠它区分）。 */
function folderLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

function sortSiblings(rows: Category[]): Category[] {
  return [...rows].sort(
    (left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name),
  );
}

// 大图一次性展开成数组会撑爆调用栈，分块拼接。
function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return window.btoa(binary);
}

/** 分类浏览页：分类节点就是封面卡片，逐层下钻；条目卡拖到卡片上完成归类。 */
export default function CategoriesPage({ onOpen }: Props) {
  const [categories, setCategories] = useState<Category[]>([]);
  // 抽屉候选由后端按「当前分类直属成员」排除，只查库不探测目录。
  const [candidates, setCandidates] = useState<ItemCandidate[]>([]);
  // 从根到当前层的分类 id，最后一个是当前分类（空表示根层）。
  const [path, setPath] = useState<string[]>([]);
  const [levelItems, setLevelItems] = useState<ItemCandidate[]>([]);
  const [covers, setCovers] = useState<Record<string, string>>({});
  const [categoryCovers, setCategoryCovers] = useState<Record<string, string>>({});
  const [carousel, setCarousel] = useState<Record<string, string[]>>({});
  const [tick, setTick] = useState(0);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerWidth, setDrawerWidth] = useState(() => {
    const saved = Number(localStorage.getItem('lagm.catDrawerWidth'));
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
  // 占位卡槽位（在「去掉被拖卡片之后」的序列里的下标）。
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  // 条目排序的占位槽位（当前层条目序列里的下标）。
  const [itemDropIndex, setItemDropIndex] = useState<number | null>(null);
  // 停在同一张卡片中心时改为「放进这张卡」（成为子分类）。
  const [nestTarget, setNestTarget] = useState<string | null>(null);
  const [dragPreview, setDragPreview] = useState<{
    label: string;
    kind: DragPayload['kind'];
    /** 拖的是哪个分类（拖条目时为 null），用于在网格里空出它自己的位置。 */
    categoryId: string | null;
    /** 拖的是哪个本层条目（用于条目排序时空出位置）。 */
    itemId: string | null;
    x: number;
    y: number;
  } | null>(null);
  // 拖动中的实时提示：与普通提示共用左下角窗口，指针抬起即回收。
  const [dragHint, setDragHint] = useState<string | null>(null);
  // 卡片元素与上一帧的布局位置，供插入让位时做 FLIP 动画。
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  const cardOffsets = useRef(new Map<string, { left: number; top: number }>());
  const suppressClick = useRef(false);
  const [hideNsfw, setHideNsfw] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const currentId = path.length > 0 ? path[path.length - 1] : null;
  const current = categories.find((row) => row.id === currentId) ?? null;

  const reloadCategories = useCallback(async () => {
    setCategories(await listCategories());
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

  // 进入某一层时同时拿「本层条目」与「抽屉候选」：候选排除这一层的直属成员。
  // 两者都是库查询，列表里上千条也不会逐条遍历目录。
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const [levelRows, candidateRows] = await Promise.all([
        currentId ? listCategoryItems(currentId) : Promise.resolve([]),
        listCategoryCandidates(currentId),
      ]);
      if (cancelled) return;
      setLevelItems(levelRows);
      setCandidates(candidateRows);
    };
    load().catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : String(err));
    });
    return () => {
      cancelled = true;
    };
  }, [currentId]);

  // 开关变化后重新取轮播数据：后端是按当前的隐藏设置筛的。
  useEffect(() => {
    reloadCovers().catch((err: unknown) => console.warn('刷新分类封面失败', err));
  }, [hideNsfw, reloadCovers]);

  // 普通提示 5 秒后自动消失；错误留 8 秒，够看清又不长期占着窗口。
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!error) return;
    const timer = window.setTimeout(() => setError(null), 8000);
    return () => window.clearTimeout(timer);
  }, [error]);

  // 轮播每 4 秒换一张；没有轮播卡时也只是空转一次 setState。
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

  const draggingCategoryId = dragPreview?.kind === 'category' ? dragPreview.categoryId : null;

  // 被拖的卡片从网格里摘掉，在原位/插入位放一张虚线占位卡：
  // 卡片总数不变，其他卡片才会平滑地让出一格，而不是把最后一张挤到下一行。
  const gridChildren = useMemo(() => {
    const siblings = draggingCategoryId
      ? levelChildren.filter((row) => row.id !== draggingCategoryId)
      : levelChildren;
    let index: number | null = dropIndex;
    if (index === null && draggingCategoryId) {
      // 还没算出槽位时，占位留在原处，画面不跳。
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

  // FLIP：每次渲染后比较布局位置，位置变了的卡片先从旧位置「瞬移」再动画归位。
  // 用 offsetLeft/offsetTop 而不是 getBoundingClientRect，避免读到动画中途的变换。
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

  // 共用消息窗口的内容：拖动提示优先，其次错误，最后普通提示。
  const message: MessageContent | null = dragHint
    ? { kind: 'hint', text: dragHint }
    : error
      ? { kind: 'error', text: error }
      : notice
        ? { kind: 'info', text: notice }
        : null;

  // 层内条目同样受全局开关约束：之前只过滤了抽屉，已归类的成人条目会漏出来。
  const visibleLevelItems = useMemo(
    () => (hideNsfw ? levelItems.filter((item) => item.nsfw !== 'adult') : levelItems),
    [levelItems, hideNsfw],
  );

  // 条目排序同理：被拖的条目从序列里摘掉，按槽位插一张占位卡。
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

  // 抽屉里的筛选都是纯前端过滤：候选本身已由后端排除了当前分类的成员。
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

  // 抽屉一次只渲染前 200 行：候选上千条时，卡顿主要来自 DOM 与封面解码，
  // 不是查询本身。超出部分靠搜索 / 切换类型缩小范围。
  const drawerRows = useMemo(
    () => visibleCandidates.slice(0, DRAWER_RENDER_LIMIT),
    [visibleCandidates],
  );

  // 要取图的条目：层内 + 抽屉候选（抽屉打开时）+ 轮播来源，去重后一次请求。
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

  function flash(message: string) {
    setNotice(message);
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
        // 本层条目与候选同时变化：新成员从抽屉消失、卡片出现。
        setLevelItems(await listCategoryItems(categoryId));
        setCandidates(await listCategoryCandidates(categoryId));
      }
      setDrawerSelected([]);
      const name = categories.find((row) => row.id === categoryId)?.name ?? '分类';
      flash(`已把 ${itemIds.length} 个条目加入「${name}」`);
    });
  }

  /// 从当前分类移出单个条目。只删归属，不碰条目记录与磁盘文件。
  async function removeFromCategory(itemId: string) {
    if (!currentId) return;
    await run(async () => {
      await applyCategories(unassignItemsFromCategory(currentId, [itemId]));
      setLevelItems(await listCategoryItems(currentId));
      setCandidates(await listCategoryCandidates(currentId));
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

  /// 分类内条目排序：按当前可见顺序算出落点，交给后端整组重排。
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

  /// 把分类插到同级序列的第 `index` 个槽位（0 = 最前，siblings.length = 最后）。
  /// 槽位只由「光标落在哪两张卡之间」决定，不区分前后邻居。
  async function insertAt(draggedId: string, index: number) {
    const siblings = levelChildren.filter((row) => row.id !== draggedId);
    if (siblings.length === 0) return;
    const currentIndex = levelChildren.findIndex((row) => row.id === draggedId);
    const slot = Math.max(0, Math.min(index, siblings.length));
    // 位置没变就不发请求，避免无意义的闪一下。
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
    // 清空 value，否则同一个文件再选一次不会触发 change。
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

  // 指针拖拽：不用 HTML5 DnD——WebView2 上它会被系统级文件拖放截走，
  // 表现成「拖条目时弹出导入遮罩」且 drop 收不到。这里用 pointer + 几何判定。
  function beginDrag(event: ReactPointerEvent, payload: DragPayload) {
    if (event.button !== 0) return;
    // 按钮、输入框上的按下不当作拖拽起点（否则拖选文字会把分类搬走）。
    const origin = event.target;
    if (origin instanceof HTMLElement && origin.closest('input, button, select, textarea')) return;
    const startX = event.clientX;
    const startY = event.clientY;
    // 先把分类 id 取出来：闭包里 TS 不会跟着 payload.kind 的判定收窄联合类型。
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

    // 拖的是分类时，同级序列去掉它自己；占位槽位与「放进」都在这个序列里算。
    const siblings = draggedId !== null ? levelChildren.filter((row) => row.id !== draggedId) : [];

    // 拖动开始时把各卡片的位置冻结下来。占位卡会把后面的卡片挤开，
    // 若边拖边读实时位置，判定结果会反过来影响布局、布局又影响判定，表现为来回跳。
    let slots: DragSlot[] = [];
    let itemSlots: DragSlot[] = [];
    // 拖的是本层条目时才可能排序；从抽屉拖进来的条目只能归类。
    const levelItemIds =
      payload.kind === 'items' && payload.scope === 'level' && payload.ids.length === 1
        ? visibleLevelItems.filter((item) => item.id !== payload.ids[0]).map((item) => item.id)
        : [];
    const draggedItemId =
      payload.kind === 'items' && payload.scope === 'level' && payload.ids.length === 1
        ? payload.ids[0]
        : null;

    // 停在某张卡片的中心区域 = 放进它（成为子分类）。只认中心 40%×40%，
    // 进出这个区域不改槽位，所以不会把布局抖来抖去。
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
        document.body.classList.add('is-cat-dragging');
        // 把指针捕获到 body：被拖的卡片会从 DOM 里摘掉，若不捕获，
        // 指针丢失时 WebView2 可能只发 pointercancel 甚至什么都不发，拖拽就卡住了。
        try {
          document.body.setPointerCapture(event.pointerId);
        } catch {
          // 老内核不支持捕获：仍靠 pointercancel 兜底。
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
        // 抽屉里的条目：落在这一层的空白处 / 本层条目上 = 加入当前分类。
        // 必须限定在 `.cat-main` 里：把条目拖回抽屉或标题栏应该是取消，而不是顺手归类。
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

      // 面包屑：整层移动（放到该层的末尾）。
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

    // 结束拖动。`commit = false` 用于 pointercancel 等中断场景：只回收状态，不执行落位。
    // 没有这个分支时，被拖卡片从 DOM 摘掉会让 WebView2 发 pointercancel（而不是 pointerup），
    // 监听器留着、拖拽状态也留着，界面会一直停在「正在拖动」，下一次点击才误触发那次落位。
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
        // 未捕获或指针已失效时忽略。
      }
      document.body.classList.remove('is-cat-dragging');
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
      // click 在 pointerup 之后立刻触发，稍后再放开拦截。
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
        localStorage.setItem('lagm.catDrawerWidth', String(value));
        return value;
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function categoryCoverContent(category: Category, index: number) {
    if (category.coverKind === 'image' && categoryCovers[category.id]) {
      return <img src={categoryCovers[category.id]} alt={`${category.name} 封面`} />;
    }
    if (category.coverKind === 'carousel') {
      const ids = carousel[category.id] ?? [];
      const id = ids.length > 0 ? ids[(tick + index) % ids.length] : null;
      if (id && covers[id]) {
        return <img src={covers[id]} alt={`${category.name} 封面`} />;
      }
    }
    return <div className="cat-cover-name">{category.name}</div>;
  }

  return (
    <div
      className="page categories-page"
      onClick={() => {
        setAddMenuOpen(false);
        setCoverMenuFor(null);
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/bmp,image/gif"
        className="cat-file-input"
        onChange={(event) => void handleCoverFile(event)}
      />

      <header className="page-head">
        <div>
          <h1>分类</h1>
          <p className="muted">
            分类卡片可逐层下钻；把条目拖到卡片上即可归类。最多 10000 个分类、最多 5 层。
          </p>
        </div>
        <div className="page-head-actions">
          <button
            type="button"
            className="btn"
            onClick={(event) => {
              event.stopPropagation();
              setCreating(true);
            }}
          >
            ＋ 新建分类
          </button>
          <button
            type="button"
            className="btn"
            onClick={(event) => {
              event.stopPropagation();
              setDrawerOpen((prev) => !prev);
            }}
          >
            {drawerOpen ? '收起待归类' : '待归类条目'}
          </button>
          <NsfwToggle hidden={hideNsfw} onChange={setHideNsfw} />
        </div>
      </header>

      <MessageBar message={message} />

      <nav className="cat-crumbs" aria-label="分类路径">
        <button
          type="button"
          className={
            dropTarget === 'root' ? 'cat-crumb cat-crumb-root is-drop' : 'cat-crumb cat-crumb-root'
          }
          data-drop="root"
          onClick={() => goTo(0)}
        >
          全部分类
        </button>
        {path.map((id, depth) => {
          const node = categories.find((row) => row.id === id);
          if (!node) return null;
          const isLast = depth === path.length - 1;
          return (
            <span key={id} className="cat-crumb-group">
              <span className="cat-crumb-sep">›</span>
              <button
                type="button"
                className={
                  dropTarget === id
                    ? 'cat-crumb is-current is-drop'
                    : isLast
                      ? 'cat-crumb is-current'
                      : 'cat-crumb'
                }
                data-drop={id}
                onClick={() => goTo(depth + 1)}
              >
                {node.name}
              </button>
            </span>
          );
        })}
      </nav>

      {creating && (
        <div className="cat-create" onClick={(event) => event.stopPropagation()}>
          <input
            className="input"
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
            className="btn btn-primary btn-tiny"
            onClick={() => void submitCreate()}
          >
            创建
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-tiny"
            onClick={() => setCreating(false)}
          >
            取消
          </button>
        </div>
      )}

      <div className="cat-body">
        <div
          className={
            dropTarget !== null && dropTarget === currentId ? 'cat-main is-drop-target' : 'cat-main'
          }
          data-drop={currentId ?? 'root'}
        >
          <div className="cover-grid">
            {gridChildren.map((category, index) => {
              if (category === null) {
                // 插入位置的占位：告诉用户松手后卡片会落到这里，同时把后排卡片顶开。
                return (
                  <div
                    key="cat-gap"
                    className={nestTarget ? 'cover-card cat-gap is-muted' : 'cover-card cat-gap'}
                    aria-hidden
                  >
                    <div className="cover-frame" />
                    <div className="cover-title">&nbsp;</div>
                    <div className="cover-meta muted">&nbsp;</div>
                  </div>
                );
              }
              const classes = ['cover-card', 'cat-card'];
              if (dropTarget === category.id) classes.push('is-selected');
              if (nestTarget === category.id) classes.push('is-nest-target');
              return (
                <div
                  key={category.id}
                  ref={(element) => setCardRef(category.id, element)}
                  className={classes.join(' ')}
                  data-drop={category.id}
                  onClick={() => enter(category)}
                  onPointerDown={(event) => beginDrag(event, { kind: 'category', id: category.id })}
                >
                  <div className="cover-frame">
                    {categoryCoverContent(category, index)}
                    {category.coverKind === 'carousel' && (
                      <span className="cat-dots">
                        {(carousel[category.id] ?? []).map((id, dot, list) => (
                          <span
                            key={id}
                            className={
                              dot === tick % Math.max(1, list.length) ? 'cat-dot is-on' : 'cat-dot'
                            }
                          />
                        ))}
                      </span>
                    )}
                    <div className="cover-hover" onClick={(event) => event.stopPropagation()}>
                      <button
                        type="button"
                        className="btn btn-tiny"
                        onClick={() => setCoverMenuFor(category.id)}
                      >
                        封面
                      </button>
                      <button
                        type="button"
                        className="btn btn-tiny"
                        onClick={() => {
                          setCreating(false);
                          setRenaming({ id: category.id, name: category.name });
                        }}
                      >
                        改名
                      </button>
                      <button
                        type="button"
                        className="btn btn-tiny"
                        onClick={() => void handleDelete(category)}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                  {coverMenuFor === category.id && (
                    <div className="cat-menu" onClick={(event) => event.stopPropagation()}>
                      <button type="button" onClick={() => void chooseCover(category, 'title')}>
                        名称黑底
                      </button>
                      <button type="button" onClick={() => pickCoverFile(category)}>
                        本地图片…
                      </button>
                      <button type="button" onClick={() => void chooseCover(category, 'carousel')}>
                        轮播条目封面
                      </button>
                    </div>
                  )}
                  {renaming?.id === category.id ? (
                    <input
                      className="input cat-rename"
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
                    <div className="cover-title" title={category.name}>
                      {category.coverKind === 'title'
                        ? `共 ${category.itemCount} 条`
                        : category.name}
                    </div>
                  )}
                  <div className="cover-meta muted">
                    <span className="badge badge-folder">分类</span>
                    <span>{category.itemCount} 条</span>
                    <span className="cat-node-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        title="上移"
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleSwap(category, -1);
                        }}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title="下移"
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleSwap(category, 1);
                        }}
                      >
                        ↓
                      </button>
                    </span>
                  </div>
                </div>
              );
            })}

            {itemGridChildren.map((item) => {
              if (item === null) {
                return (
                  <div key="item-gap" className="cover-card cat-gap" aria-hidden>
                    <div className="cover-frame" />
                    <div className="cover-title">&nbsp;</div>
                    <div className="cover-meta muted">&nbsp;</div>
                  </div>
                );
              }
              return (
                <div
                  key={item.id}
                  ref={(element) => setCardRef(item.id, element)}
                  className="cover-card"
                  onClick={() => {
                    if (suppressClick.current) return;
                    onOpen(item.id);
                  }}
                  onPointerDown={(event) =>
                    beginDrag(event, { kind: 'items', ids: [item.id], scope: 'level' })
                  }
                  title="拖到分类卡片上可移入该分类；在条目之间拖动可调整顺序"
                >
                  <div className="cover-frame">
                    {covers[item.id] ? (
                      <img src={covers[item.id]} alt={`${item.title} 封面`} />
                    ) : (
                      <div className="cover-empty">{item.title.slice(0, 2)}</div>
                    )}
                    <div className="cover-hover" onClick={(event) => event.stopPropagation()}>
                      <button
                        type="button"
                        className="btn btn-tiny"
                        title="从当前分类移出；条目与磁盘文件都不会删除"
                        onClick={() => void removeFromCategory(item.id)}
                      >
                        移出分类
                      </button>
                    </div>
                  </div>
                  <div className="cover-title" title={item.title}>
                    {item.title}
                  </div>
                  <div className="cover-meta muted">
                    <span className={`badge badge-${item.kind}`}>{KIND_LABEL[item.kind]}</span>
                    <span>{folderLabel(item.folderPath)}</span>
                  </div>
                </div>
              );
            })}

            <div
              className="cover-card cat-add"
              onClick={(event) => {
                event.stopPropagation();
                setAddMenuOpen((prev) => !prev);
              }}
            >
              <div className="cover-frame cat-add-frame">＋</div>
              <div className="cover-title">新增 / 添加</div>
              <div className="cover-meta muted">
                <span>{current ? `在「${current.name}」下` : '根层'}</span>
              </div>
              {addMenuOpen && (
                <div className="cat-menu cat-add-menu" onClick={(event) => event.stopPropagation()}>
                  <button
                    type="button"
                    className="cat-menu-item"
                    onClick={() => {
                      setAddMenuOpen(false);
                      setCreating(true);
                    }}
                  >
                    <span className="cat-menu-icon">＋</span>
                    <span className="cat-menu-text">
                      <strong>新建分类</strong>
                      <span className="muted">
                        {current ? `在「${current.name}」下建子分类` : '在根层建一个分类'}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="cat-menu-item"
                    onClick={() => {
                      setAddMenuOpen(false);
                      setDrawerOpen(true);
                    }}
                  >
                    <span className="cat-menu-icon">▤</span>
                    <span className="cat-menu-text">
                      <strong>添加条目</strong>
                      <span className="muted">从待归类列表把条目拖进分类</span>
                    </span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {levelChildren.length === 0 && visibleLevelItems.length === 0 && (
            <p className="muted cat-empty-hint">
              {current
                ? '这个分类还是空的：点「＋」新建子分类，或把条目拖进来。'
                : '还没有分类：点「＋」新建第一个分类。'}
            </p>
          )}
        </div>

        {drawerOpen && (
          <aside
            className="cat-drawer"
            style={{ width: `${drawerWidth}px` }}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="cat-resize" onPointerDown={beginDrawerResize} title="拖动调整宽度" />
            <div className="cat-drawer-head">
              <strong>待归类条目</strong>
              <button
                type="button"
                className="icon-btn"
                title="收起"
                onClick={() => setDrawerOpen(false)}
              >
                ✕
              </button>
            </div>
            <div className="segmented">
              {(['all', 'anime', 'game'] as KindFilter[]).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={drawerKind === value ? 'segment is-active' : 'segment'}
                  onClick={() => setDrawerKind(value)}
                >
                  {value === 'all' ? '全部' : KIND_LABEL[value]}
                </button>
              ))}
            </div>
            <input
              className="input"
              placeholder="搜索标题或路径"
              value={drawerKeyword}
              onChange={(event) => setDrawerKeyword(event.target.value)}
            />
            <p className="muted cat-drawer-hint">
              {current
                ? `拖到左侧分类卡片即可加入；或勾选后加入「${current.name}」`
                : '进入一个分类后，才能把勾选的条目直接加入'}
            </p>
            <div className="cat-drawer-list">
              {drawerRows.map((item) => {
                const picked = drawerSelected.includes(item.id);
                return (
                  <div
                    key={item.id}
                    className={picked ? 'cat-drawer-row is-picked' : 'cat-drawer-row'}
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
                  >
                    <input
                      type="checkbox"
                      checked={picked}
                      readOnly
                      aria-label={`选择 ${item.title}`}
                    />
                    <div className="cat-drawer-thumb">
                      {covers[item.id] ? (
                        <img src={covers[item.id]} alt="" />
                      ) : (
                        <span>{item.title.slice(0, 1)}</span>
                      )}
                    </div>
                    <div className="cat-drawer-text">
                      <span className="cat-drawer-title" title={item.title}>
                        {item.title}
                      </span>
                      <span className="muted">
                        {KIND_LABEL[item.kind]} · {folderLabel(item.folderPath)}
                      </span>
                    </div>
                  </div>
                );
              })}
              {visibleCandidates.length > drawerRows.length && (
                <p className="muted cat-drawer-more">
                  还有 {visibleCandidates.length - drawerRows.length} 条未显示，用搜索或类型筛选收窄
                </p>
              )}
              {visibleCandidates.length === 0 && <p className="muted">没有待归类的条目。</p>}
            </div>
            <div className="cat-drawer-foot">
              <span className="muted">已选 {drawerSelected.length} 个</span>
              <button
                type="button"
                className="btn btn-primary btn-tiny"
                disabled={busy || currentId === null || drawerSelected.length === 0}
                onClick={() => currentId && void assignTo(currentId, drawerSelected)}
              >
                加入当前分类
              </button>
            </div>
          </aside>
        )}
      </div>

      {dragPreview && (
        <div
          className="cat-drag-ghost"
          style={{ left: dragPreview.x + 14, top: dragPreview.y + 14 }}
        >
          {dragPreview.label}
        </div>
      )}
    </div>
  );
}
