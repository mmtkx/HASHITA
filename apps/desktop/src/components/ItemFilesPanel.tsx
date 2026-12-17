import { Columns3, Film, List, LayoutGrid, Play, RotateCcw, Rows3 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  formatBytes,
  formatDuration,
  getFileMetadata,
  getFileViewConfig,
  itemEpisodeTitles,
  itemFileThumbnail,
  probeItemFiles,
  saveFileViewConfig,
  type FileMetadata,
  type FileViewConfig,
  type ItemSummary,
  type MediaFile,
  type ProgressRow,
} from '../api';

export type FileListMode = 'list' | 'compact' | 'cover';

interface ColumnDef {
  key: string;
  label: string;
  width?: string;
  sortable?: boolean;
  defaultVisible?: boolean;
}

const ALL_COLUMNS: ColumnDef[] = [
  { key: 'name', label: '名称', sortable: true },
  { key: 'episode', label: '集号', width: 'w-28', sortable: true },
  { key: 'group', label: '来源', width: 'w-32', sortable: true },
  { key: 'duration', label: '时长', width: 'w-24', sortable: true },
  { key: 'resolution', label: '分辨率', width: 'w-28', sortable: true },
  { key: 'format', label: '格式', width: 'w-28', sortable: true },
  { key: 'audio', label: '音频', width: 'w-32', sortable: true },
  { key: 'fps', label: '帧率', width: 'w-20', sortable: true },
  { key: 'size', label: '大小', width: 'w-24', sortable: true },
  { key: 'modified', label: '修改日期', width: 'w-36', sortable: true },
  { key: 'lastWatched', label: '上次观看', width: 'w-36', sortable: true },
  { key: 'status', label: '状态', width: 'w-24', sortable: true },
  { key: 'progress', label: '进度', width: 'w-44', sortable: true },
];

const DEFAULT_COLUMNS = ALL_COLUMNS.map((column) => column.key);

function defaultConfig(): FileViewConfig {
  return {
    mode: 'list',
    columns: DEFAULT_COLUMNS,
    hidden: ['group'],
    sort: [{ key: 'episode', direction: 'asc' }],
  };
}

/** 合并后端保存的配置与默认值：丢弃未知列、补齐缺失列。 */
function normalizeConfig(raw: FileViewConfig | null): FileViewConfig {
  if (!raw) return defaultConfig();
  const known = new Set(DEFAULT_COLUMNS);
  const columns = raw.columns.filter((key) => known.has(key));
  for (const key of DEFAULT_COLUMNS) {
    if (!columns.includes(key)) columns.push(key);
  }
  const hidden = (raw.hidden ?? []).filter((key) => known.has(key));
  const sort = (raw.sort ?? []).filter(
    (level) => known.has(level.key) && (level.direction === 'asc' || level.direction === 'desc'),
  );
  const mode: FileListMode =
    raw.mode === 'compact' || raw.mode === 'cover' || raw.mode === 'list' ? raw.mode : 'list';
  return { mode, columns, hidden, sort };
}

function formatDurationMs(ms: number): string {
  return formatDuration(ms / 1000);
}

function formatTimestampMs(ms: number | null): string {
  if (ms === null) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function formatIsoTime(raw: string | null): string {
  if (!raw) return '';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function formatFormat(meta?: FileMetadata): string {
  if (!meta) return '';
  const parts = [meta.container, meta.videoCodec]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.toUpperCase());
  return parts.join(' · ');
}

function formatAudio(meta?: FileMetadata): string {
  if (!meta) return '';
  const parts: string[] = [];
  if (meta.audioCodec) parts.push(meta.audioCodec.toUpperCase());
  if (meta.audioChannels != null) parts.push(`${meta.audioChannels}ch`);
  return parts.join(' · ');
}

function formatResolution(meta?: FileMetadata): string {
  if (!meta?.width || !meta?.height) return '';
  return `${meta.width}×${meta.height}`;
}

function formatFps(meta?: FileMetadata): string {
  if (!meta?.fps) return '';
  return `${meta.fps.toFixed(2)}`;
}

function progressPercent(row: ProgressRow | undefined, meta?: FileMetadata): number | null {
  if (!row || !meta?.durationMs || meta.durationMs <= 0) return null;
  if (row.watchedSeconds <= 0) return null;
  return Math.min(100, Math.round(((row.watchedSeconds * 1000) / meta.durationMs) * 100));
}

function progressText(row: ProgressRow | undefined, meta?: FileMetadata): string {
  if (!row) return '';
  if (row.source === 'cloud' && row.watchedSeconds <= 1) return '看过（云端）';
  const pct = progressPercent(row, meta);
  const pctText = pct !== null ? `${pct}%` : '';
  if (row.completed) {
    return pctText ? `已看完 · ${pctText}` : `${formatDuration(row.watchedSeconds)}（已看完）`;
  }
  if (row.watchedSeconds > 0) {
    return pctText
      ? `观看中 · ${pctText} · ${formatDuration(row.watchedSeconds)}`
      : `观看中 · ${formatDuration(row.watchedSeconds)}`;
  }
  return '';
}

function statusText(row: ProgressRow | undefined): string {
  if (!row) return '';
  if (row.completed) return '已看完';
  if (row.watchedSeconds > 0 || (row.source === 'cloud' && row.watchedSeconds > 0)) {
    return '播放中';
  }
  return '';
}

interface Props {
  item: ItemSummary;
  files: MediaFile[];
  progress: ProgressRow[];
  activeSessionEpisode: number | null;
  activeEpisode: number | null;
  busy: boolean;
  editing: { episode: number; value: string } | null;
  onEditingChange: (value: { episode: number; value: string } | null) => void;
  onSaveProgress: (episode: number, value: string) => void;
  onPlay: (fileName: string) => void;
  onReveal: (fileName: string) => void;
}

/**
 * 条目详情文件清单面板：
 * - 列表模式：可自定义列显隐 / 拖动表头改列顺序 / 点击表头多级排序（Shift 追加次级排序）；
 * - 紧凑模式：资源管理器「列表」风格的多列文件名网格；
 * - 封面模式：视频帧缩略图卡片（Bangumi 动画显示每集标题）；
 * - 视图配置保存在当前条目库的 app_settings 中（每个库各自记忆）。
 */
export default function ItemFilesPanel({
  item,
  files,
  progress,
  activeSessionEpisode,
  activeEpisode,
  busy,
  editing,
  onEditingChange,
  onSaveProgress,
  onPlay,
  onReveal,
}: Props) {
  const [config, setConfig] = useState<FileViewConfig>(() => defaultConfig());
  const [configReady, setConfigReady] = useState(false);
  const [metaMap, setMetaMap] = useState<Record<string, FileMetadata>>({});
  const [probing, setProbing] = useState(false);
  const [episodeTitles, setEpisodeTitles] = useState<Record<number, string>>({});
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const [columnMenuOpen, setColumnMenuOpen] = useState(false);
  const saveTimerRef = useRef<number | null>(null);
  const headerNodesRef = useRef<Map<string, HTMLTableCellElement>>(new Map());
  const headerDragRef = useRef<{
    key: string;
    pointerId: number;
    startX: number;
    dragging: boolean;
  } | null>(null);
  const dropTargetRef = useRef<{ key: string; after: boolean } | null>(null);
  const suppressHeaderClickRef = useRef(false);
  const [draggingColumn, setDraggingColumn] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: string; after: boolean } | null>(null);
  const thumbFailedRef = useRef<Set<string>>(new Set());
  const thumbCacheRef = useRef<Record<string, string>>({});

  const progressByEpisode = useMemo(() => {
    const map = new Map<number, ProgressRow>();
    for (const row of progress) {
      const existing = map.get(row.episode);
      if (!existing || row.source === 'local') map.set(row.episode, row);
    }
    return map;
  }, [progress]);

  // 读取本库保存的视图配置
  useEffect(() => {
    let cancelled = false;
    getFileViewConfig()
      .then((raw) => {
        if (cancelled) return;
        setConfig(normalizeConfig(raw));
        setConfigReady(true);
      })
      .catch(() => {
        if (!cancelled) setConfigReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 读取缓存元数据 + 后台补齐缺失
  useEffect(() => {
    let cancelled = false;
    setMetaMap({});
    setThumbnails({});
    thumbFailedRef.current = new Set();
    thumbCacheRef.current = {};
    getFileMetadata(item.id)
      .then((rows) => {
        if (cancelled) return;
        setMetaMap(Object.fromEntries(rows.map((row) => [row.fileName, row])));
      })
      .catch(() => undefined);
    setProbing(true);
    probeItemFiles(item.id)
      .then((rows) => {
        if (cancelled) return;
        setMetaMap(Object.fromEntries(rows.map((row) => [row.fileName, row])));
      })
      .catch((err: unknown) => console.warn('探测文件元数据失败', err))
      .finally(() => {
        if (!cancelled) setProbing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [item.id]);

  // 进度变化后刷新缓存的元数据（「上次观看」等字段跟随更新）
  useEffect(() => {
    let cancelled = false;
    getFileMetadata(item.id)
      .then((rows) => {
        if (cancelled) return;
        setMetaMap((prev) => {
          const next = { ...prev };
          for (const row of rows) next[row.fileName] = row;
          return next;
        });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [item.id, progress]);

  // 动画绑定 Bangumi 时拉取剧集标题（封面模式卡片标题；未绑定/本地视频保持空）
  useEffect(() => {
    if (item.kind !== 'anime' || item.bangumiSubjectId === null) {
      setEpisodeTitles({});
      return;
    }
    let cancelled = false;
    itemEpisodeTitles(item.id)
      .then((rows) => {
        if (cancelled) return;
        setEpisodeTitles(Object.fromEntries(rows.map((row) => [row.episode, row.title])));
      })
      .catch(() => {
        if (!cancelled) setEpisodeTitles({});
      });
    return () => {
      cancelled = true;
    };
  }, [item.id, item.kind, item.bangumiSubjectId]);

  // 封面模式：逐个拉取缩略图（后台缓存，限制并发 2；事件结束后不在依赖里跟随结果重启，避免反复取消）
  const fileNamesKey = files.map((file) => file.name).join('\n');
  useEffect(() => {
    if (config.mode !== 'cover' || files.length === 0) return;
    let cancelled = false;
    const queue = files
      .map((file) => file.name)
      .filter((name) => !thumbCacheRef.current[name] && !thumbFailedRef.current.has(name));
    if (queue.length === 0) return;
    let nextIndex = 0;
    const worker = async () => {
      while (!cancelled) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= queue.length) break;
        const name = queue[index];
        try {
          const url = await itemFileThumbnail(item.id, name);
          if (cancelled) return;
          if (url) {
            thumbCacheRef.current[name] = url;
            setThumbnails((prev) => (prev[name] === url ? prev : { ...prev, [name]: url }));
          } else {
            thumbFailedRef.current.add(name);
          }
        } catch {
          // 单个缩略图失败不影响其他卡片，本次会话不再重复请求
          thumbFailedRef.current.add(name);
        }
      }
    };
    void Promise.all([worker(), worker()]);
    return () => {
      cancelled = true;
    };
  }, [config.mode, item.id, files, fileNamesKey]);

  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    };
  }, []);

  const persistConfig = useCallback((next: FileViewConfig) => {
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      saveFileViewConfig(next).catch((err: unknown) => console.warn('保存文件清单配置失败', err));
    }, 350);
  }, []);

  const updateConfig = useCallback(
    (updater: (prev: FileViewConfig) => FileViewConfig) => {
      setConfig((prev) => {
        const next = updater(prev);
        persistConfig(next);
        return next;
      });
    },
    [persistConfig],
  );

  const visibleColumns = useMemo(() => {
    const hidden = new Set(config.hidden);
    return config.columns
      .filter((key) => !hidden.has(key))
      .map((key) => ALL_COLUMNS.find((column) => column.key === key))
      .filter((column): column is ColumnDef => Boolean(column));
  }, [config.columns, config.hidden]);

  const rows = useMemo(() => {
    const merged = files.map((file, index) => ({
      file,
      index,
      episode: file.episode ?? index + 1,
      meta: metaMap[file.name],
      progressRow: progressByEpisode.get(file.episode ?? index + 1),
    }));
    const sort = config.sort.filter((level) => ALL_COLUMNS.some((c) => c.key === level.key));
    if (sort.length === 0) return merged;
    const valueFor = (entry: (typeof merged)[number], key: string): string | number | null => {
      const { file, episode, meta, progressRow } = entry;
      switch (key) {
        case 'name':
          return file.name.toLowerCase();
        case 'episode':
          return episode;
        case 'group':
          return file.group ?? '';
        case 'duration':
          return meta?.durationMs ?? null;
        case 'resolution':
          return meta?.width && meta.height ? meta.width * meta.height : null;
        case 'format':
          return formatFormat(meta).toLowerCase();
        case 'audio':
          return formatAudio(meta).toLowerCase();
        case 'fps':
          return meta?.fps ?? null;
        case 'size':
          return file.sizeBytes;
        case 'modified':
          return meta?.modifiedMs ?? null;
        case 'lastWatched':
          return meta?.lastWatchedAt ? Date.parse(meta.lastWatchedAt) : null;
        case 'status': {
          const text = statusText(progressRow);
          return text === '' ? null : text === '播放中' ? 1 : 2;
        }
        case 'progress': {
          if (!progressRow) return null;
          const pct = progressPercent(progressRow, meta);
          return pct ?? progressRow.watchedSeconds;
        }
        default:
          return null;
      }
    };
    return [...merged].sort((left, right) => {
      for (const level of sort) {
        const a = valueFor(left, level.key);
        const b = valueFor(right, level.key);
        if (a === b) continue;
        if (a === null) return 1;
        if (b === null) return -1;
        let cmp = 0;
        if (typeof a === 'number' && typeof b === 'number') cmp = a - b;
        else cmp = String(a).localeCompare(String(b), 'zh-CN', { numeric: true });
        if (cmp !== 0) return level.direction === 'asc' ? cmp : -cmp;
      }
      return left.index - right.index;
    });
  }, [files, metaMap, progressByEpisode, config.sort]);

  function handleSort(key: string, additive: boolean) {
    if (!ALL_COLUMNS.some((column) => column.key === key && column.sortable)) return;
    updateConfig((prev) => {
      const existing = prev.sort.find((level) => level.key === key);
      if (additive) {
        if (existing) {
          const nextDirection = existing.direction === 'asc' ? 'desc' : 'asc';
          return {
            ...prev,
            sort: prev.sort.map((level) =>
              level.key === key ? { ...level, direction: nextDirection } : level,
            ),
          };
        }
        return { ...prev, sort: [...prev.sort, { key, direction: 'asc' }] };
      }
      if (prev.sort.length === 1 && existing) {
        return {
          ...prev,
          sort: [{ key, direction: existing.direction === 'asc' ? 'desc' : 'asc' }],
        };
      }
      return { ...prev, sort: [{ key, direction: 'asc' }] };
    });
  }

  function moveColumn(source: string, target: string, after: boolean) {
    if (source === target) return;
    updateConfig((prev) => {
      if (!prev.columns.includes(source) || !prev.columns.includes(target)) return prev;
      const columns = prev.columns.filter((key) => key !== source);
      const targetIndex = columns.indexOf(target);
      if (targetIndex < 0) return prev;
      columns.splice(targetIndex + (after ? 1 : 0), 0, source);
      return { ...prev, columns };
    });
  }

  /** 根据指针横坐标找最近的可见列表头及落点（左半 / 右半）。 */
  function findDropTarget(
    clientX: number,
    sourceKey: string,
  ): { key: string; after: boolean } | null {
    let best: { key: string; after: boolean } | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    headerNodesRef.current.forEach((node, key) => {
      if (key === sourceKey) return;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0) return;
      const distance =
        clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = { key, after: clientX > rect.left + rect.width / 2 };
      }
    });
    return best;
  }

  function finishHeaderDrag(clientX: number, commit: boolean) {
    const drag = headerDragRef.current;
    if (!drag) return;
    headerDragRef.current = null;
    try {
      headerNodesRef.current.get(drag.key)?.releasePointerCapture(drag.pointerId);
    } catch {
      // 指针捕获可能已自动释放
    }
    if (drag.dragging) {
      suppressHeaderClickRef.current = true;
      if (commit) {
        const target = findDropTarget(clientX, drag.key) ?? dropTargetRef.current;
        if (target && target.key !== drag.key) {
          moveColumn(drag.key, target.key, target.after);
        }
      }
    }
    dropTargetRef.current = null;
    setDropTarget(null);
    setDraggingColumn(null);
  }

  function toggleColumn(key: string) {
    updateConfig((prev) => {
      const hidden = new Set(prev.hidden);
      if (hidden.has(key)) hidden.delete(key);
      else hidden.add(key);
      // 至少保留一列，避免出现空白表
      if (prev.columns.every((column) => hidden.has(column))) return prev;
      return { ...prev, hidden: [...hidden] };
    });
  }

  function setMode(mode: FileListMode) {
    updateConfig((prev) => ({ ...prev, mode }));
  }

  function resetColumns() {
    updateConfig((prev) => ({
      ...prev,
      columns: DEFAULT_COLUMNS,
      hidden: defaultConfig().hidden,
      sort: [{ key: 'episode', direction: 'asc' }],
    }));
  }

  const activeFile = (file: MediaFile, index: number) => {
    const episode = file.episode ?? index + 1;
    return activeSessionEpisode === episode || activeEpisode === episode;
  };

  return (
    <div className="space-y-3">
      {/* 工具栏：视图模式 / 列设置 / 探测状态 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1 bg-[var(--bg-deep)] p-1">
          {(
            [
              { key: 'list', label: '列表', icon: <List className="h-3.5 w-3.5" /> },
              { key: 'compact', label: '紧凑', icon: <RampIcon /> },
              { key: 'cover', label: '封面', icon: <LayoutGrid className="h-3.5 w-3.5" /> },
            ] as { key: FileListMode; label: string; icon: React.ReactNode }[]
          ).map((option) => (
            <button
              key={option.key}
              type="button"
              onClick={() => setMode(option.key)}
              title={
                option.key === 'list'
                  ? '列表模式：显示自定义属性列，可排序'
                  : option.key === 'compact'
                    ? '紧凑模式：多列文件名网格，不显示文件属性'
                    : '封面模式：视频帧缩略图卡片'
              }
              className={`clip-skew-badge inline-flex items-center gap-1.5 px-3 py-1 text-xs font-extrabold transition ${
                config.mode === option.key
                  ? 'bg-[var(--accent-primary)] text-[var(--text-on-primary)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              {option.icon}
              {option.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {probing && (
            <span className="font-mono-tech text-[10px] text-[var(--text-muted)]">
              正在读取媒体信息…
            </span>
          )}
          {config.mode === 'list' && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setColumnMenuOpen((open) => !open)}
                className="clip-chamfer-sm inline-flex items-center gap-1.5 border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold text-[var(--text-primary)] hover:border-[var(--accent-secondary)]"
              >
                <Columns3 className="h-3.5 w-3.5" />
                列设置
              </button>
              {columnMenuOpen && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    aria-hidden="true"
                    onClick={() => setColumnMenuOpen(false)}
                  />
                  <div className="clip-chamfer-sm absolute right-0 z-50 mt-1 w-60 border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2 shadow-[var(--shadow-float)]">
                    <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] font-bold text-[var(--text-muted)]">
                      <span>显示列（拖动表头可调整顺序）</span>
                      <button
                        type="button"
                        onClick={() => {
                          resetColumns();
                          setColumnMenuOpen(false);
                        }}
                        className="inline-flex items-center gap-1 text-[var(--accent-secondary)] hover:underline"
                      >
                        <RotateCcw className="h-3 w-3" />
                        重置
                      </button>
                    </div>
                    <div className="max-h-72 space-y-1 overflow-y-auto">
                      {config.columns.map((key) => {
                        const column = ALL_COLUMNS.find((item) => item.key === key);
                        if (!column) return null;
                        const visible = !config.hidden.includes(key);
                        return (
                          <label
                            key={key}
                            className="flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                          >
                            <input
                              type="checkbox"
                              checked={visible}
                              onChange={() => toggleColumn(key)}
                              className="accent-[var(--accent-primary)]"
                            />
                            {column.label}
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {files.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">
          目录内没有可识别的文件，可能已被移动或删除。
        </p>
      ) : config.mode === 'compact' ? (
        <div
          className="grid gap-x-4 gap-y-1 border-t border-[var(--border-subtle)] pt-2"
          style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}
        >
          {rows.map(({ file, index, episode }) => (
            <button
              key={file.name}
              type="button"
              disabled={busy}
              onClick={() => onPlay(file.name)}
              title={file.name}
              className={`clip-chamfer-sm flex min-w-0 items-center gap-2 border px-2 py-1.5 text-left text-xs transition ${
                activeFile(file, index)
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)] text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-primary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)]'
              }`}
            >
              <Film className="h-3.5 w-3.5 shrink-0 text-[var(--accent-secondary)]" />
              <span className="min-w-0 truncate">{file.name.split('/').pop() ?? file.name}</span>
              <span className="font-mono-tech ml-auto shrink-0 text-[10px] text-[var(--text-muted)]">
                {file.special ? `特典 ${file.specialIndex ?? episode}` : `第 ${episode} 集`}
              </span>
            </button>
          ))}
        </div>
      ) : config.mode === 'cover' ? (
        <CoverGrid
          rows={rows}
          episodeTitles={episodeTitles}
          thumbnails={thumbnails}
          activeFile={activeFile}
          onPlay={onPlay}
          busy={busy}
        />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-[11px] font-bold text-[var(--text-muted)] uppercase">
                {visibleColumns.map((column) => {
                  const sortIndex = config.sort.findIndex((level) => level.key === column.key);
                  const sortLevel = sortIndex >= 0 ? config.sort[sortIndex] : null;
                  return (
                    <th
                      key={column.key}
                      ref={(node) => {
                        if (node) headerNodesRef.current.set(column.key, node);
                        else headerNodesRef.current.delete(column.key);
                      }}
                      onPointerDown={(event) => {
                        if (event.button !== 0) return;
                        suppressHeaderClickRef.current = false;
                        headerDragRef.current = {
                          key: column.key,
                          pointerId: event.pointerId,
                          startX: event.clientX,
                          dragging: false,
                        };
                        event.currentTarget.setPointerCapture(event.pointerId);
                      }}
                      onPointerMove={(event) => {
                        const drag = headerDragRef.current;
                        if (!drag || drag.key !== column.key) return;
                        if (!drag.dragging && Math.abs(event.clientX - drag.startX) > 6) {
                          drag.dragging = true;
                          suppressHeaderClickRef.current = true;
                          setDraggingColumn(column.key);
                        }
                        if (drag.dragging) {
                          const target = findDropTarget(event.clientX, column.key);
                          dropTargetRef.current = target;
                          setDropTarget(target);
                        }
                      }}
                      onPointerUp={(event) => finishHeaderDrag(event.clientX, true)}
                      onPointerCancel={(event) => finishHeaderDrag(event.clientX, false)}
                      style={{ touchAction: 'none' }}
                      className={`${column.width ?? ''} cursor-grab select-none px-3 py-2 whitespace-nowrap ${
                        column.sortable ? 'hover:text-[var(--text-primary)]' : ''
                      } ${draggingColumn === column.key ? 'opacity-45' : ''} ${
                        dropTarget?.key === column.key
                          ? dropTarget.after
                            ? 'border-r-2 border-r-[var(--accent-primary)]'
                            : 'border-l-2 border-l-[var(--accent-primary)]'
                          : ''
                      }`}
                      title={
                        column.sortable
                          ? '点击排序；按住 Shift 点击追加为次级排序；按住表头左右拖动可调整列顺序'
                          : '按住表头左右拖动可调整列顺序'
                      }
                      onClick={(event) => {
                        if (suppressHeaderClickRef.current) {
                          suppressHeaderClickRef.current = false;
                          return;
                        }
                        handleSort(column.key, event.shiftKey);
                      }}
                    >
                      <span className="inline-flex items-center gap-1">
                        {column.label}
                        {sortLevel && (
                          <span className="text-[var(--accent-secondary)]">
                            {sortLevel.direction === 'asc' ? '▲' : '▼'}
                            {config.sort.length > 1 ? sortIndex + 1 : ''}
                          </span>
                        )}
                      </span>
                    </th>
                  );
                })}
                <th className="w-56 px-3 py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {rows.map(({ file, index, episode, meta, progressRow }) => {
                const isEditing = editing?.episode === episode;
                const isPlayingThis = activeFile(file, index);
                return (
                  <tr
                    key={file.name}
                    className={
                      isPlayingThis
                        ? 'bg-[var(--accent-primary-soft)]'
                        : 'hover:bg-[var(--bg-hover)]'
                    }
                  >
                    {visibleColumns.map((column) => {
                      switch (column.key) {
                        case 'name':
                          return (
                            <td
                              key={column.key}
                              className="max-w-[300px] truncate px-3 py-2.5 font-semibold text-[var(--text-primary)]"
                              title={file.name}
                            >
                              {file.name.split('/').pop() ?? file.name}
                            </td>
                          );
                        case 'episode':
                          return (
                            <td key={column.key} className="font-mono-tech px-3 py-2.5">
                              {file.special ? (
                                <span className="text-[var(--accent-tertiary)]">
                                  特典 {file.specialIndex ?? episode}
                                </span>
                              ) : file.episode === null ? (
                                `第 ${episode} 集（按序号）`
                              ) : (
                                `第 ${episode} 集`
                              )}
                            </td>
                          );
                        case 'group':
                          return (
                            <td
                              key={column.key}
                              className="max-w-[140px] truncate px-3 py-2.5 text-[var(--text-muted)]"
                              title={file.group ?? '主目录'}
                            >
                              {file.group ?? '主目录'}
                            </td>
                          );
                        case 'duration':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {meta?.durationMs != null
                                ? formatDurationMs(meta.durationMs)
                                : probing
                                  ? '读取中…'
                                  : '—'}
                            </td>
                          );
                        case 'resolution':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {formatResolution(meta) || (probing ? '…' : '—')}
                            </td>
                          );
                        case 'format':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {formatFormat(meta) || (probing ? '…' : '—')}
                            </td>
                          );
                        case 'audio':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {formatAudio(meta) || (probing ? '…' : '—')}
                            </td>
                          );
                        case 'fps':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {formatFps(meta) || (probing ? '…' : '—')}
                            </td>
                          );
                        case 'size':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {formatBytes(file.sizeBytes)}
                            </td>
                          );
                        case 'modified':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {formatTimestampMs(meta?.modifiedMs ?? null) || '—'}
                            </td>
                          );
                        case 'lastWatched':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {formatIsoTime(meta?.lastWatchedAt ?? null) || ''}
                            </td>
                          );
                        case 'status':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--text-muted)]"
                            >
                              {statusText(progressRow)}
                            </td>
                          );
                        case 'progress':
                          return (
                            <td
                              key={column.key}
                              className="font-mono-tech px-3 py-2.5 text-[var(--accent-secondary)]"
                            >
                              {progressText(progressRow, meta) || '—'}
                            </td>
                          );
                        default:
                          return <td key={column.key} />;
                      }
                    })}
                    <td className="px-3 py-2.5 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {isEditing ? (
                          <>
                            <input
                              className="clip-chamfer-sm w-24 border border-[var(--accent-secondary)] bg-[var(--bg-deep)] px-2 py-1 text-xs text-[var(--text-primary)] focus:outline-none"
                              placeholder="12:34 或 754"
                              value={editing.value}
                              onChange={(event) =>
                                onEditingChange({ episode, value: event.target.value })
                              }
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') {
                                  onSaveProgress(episode, editing.value);
                                }
                                if (event.key === 'Escape') onEditingChange(null);
                              }}
                            />
                            <button
                              type="button"
                              onClick={() => onSaveProgress(episode, editing.value)}
                              className="clip-chamfer-sm bg-[var(--accent-primary)] px-2.5 py-1 font-bold text-[var(--text-on-primary)]"
                            >
                              保存
                            </button>
                            <button
                              type="button"
                              onClick={() => onEditingChange(null)}
                              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1"
                            >
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => onPlay(file.name)}
                              disabled={busy}
                              title={
                                progressRow && progressRow.watchedSeconds > 0
                                  ? progressRow.completed
                                    ? '已看完，从头重新播放'
                                    : `从 ${formatDuration(progressRow.watchedSeconds)} 继续播放`
                                  : '从头播放'
                              }
                              className="clip-chamfer-sm inline-flex items-center gap-1 bg-[var(--accent-primary)] px-2.5 py-1 font-bold text-[var(--text-on-primary)] hover:brightness-110 disabled:opacity-45"
                            >
                              <Play className="h-3 w-3 fill-current" />
                              {progressRow && progressRow.completed
                                ? '重播'
                                : progressRow && progressRow.watchedSeconds > 0
                                  ? '继续'
                                  : '播放'}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                onEditingChange({
                                  episode,
                                  value: progressRow ? String(progressRow.watchedSeconds) : '',
                                })
                              }
                              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 font-bold hover:border-[var(--accent-secondary)]"
                            >
                              校正
                            </button>
                            <button
                              type="button"
                              onClick={() => onReveal(file.name)}
                              title="在资源管理器中定位该文件"
                              className="clip-chamfer-sm border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 font-bold hover:border-[var(--accent-secondary)]"
                            >
                              定位
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!configReady && <span className="sr-only">正在加载视图配置</span>}
    </div>
  );
}

function RampIcon() {
  return <Rows3 className="h-3.5 w-3.5" />;
}

/** 封面模式：视频帧缩略图卡片 + 底部「两位集号 + 标题」（Bangumi 动画用剧集标题，其余用文件名）。 */
function CoverGrid({
  rows,
  episodeTitles,
  thumbnails,
  activeFile,
  onPlay,
  busy,
}: {
  rows: {
    file: MediaFile;
    index: number;
    episode: number;
  }[];
  episodeTitles: Record<number, string>;
  thumbnails: Record<string, string>;
  activeFile: (file: MediaFile, index: number) => boolean;
  onPlay: (fileName: string) => void;
  busy: boolean;
}) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
      {rows.map(({ file, index, episode }) => {
        const fallbackTitle = (file.name.split('/').pop() ?? file.name).replace(/\.[^.]+$/, '');
        const title = episodeTitles[episode] || fallbackTitle;
        const label = file.special
          ? `特典 ${file.specialIndex ?? episode}`
          : String(episode).padStart(2, '0');
        const thumb = thumbnails[file.name];
        return (
          <button
            key={file.name}
            type="button"
            disabled={busy}
            onClick={() => onPlay(file.name)}
            title={file.name}
            className={`group relative aspect-video overflow-hidden rounded-md border bg-[var(--bg-deep)] text-left transition ${
              activeFile(file, index)
                ? 'border-[var(--accent-primary)]'
                : 'border-[var(--border-subtle)] hover:border-[var(--accent-secondary)]'
            }`}
          >
            {thumb ? (
              <img
                src={thumb}
                alt={title}
                loading="lazy"
                draggable={false}
                className="h-full w-full object-cover transition duration-200 group-hover:scale-[1.03]"
              />
            ) : (
              <div className="hashita-stripes flex h-full w-full items-center justify-center text-[var(--accent-secondary)]">
                <Film className="h-7 w-7 opacity-60" />
              </div>
            )}
            <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-baseline gap-1.5 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-2 pt-6 pb-1.5 text-white">
              <span className="font-mono-tech shrink-0 text-[11px] font-bold">{label}</span>
              <span className="truncate text-xs font-semibold">{title}</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}
