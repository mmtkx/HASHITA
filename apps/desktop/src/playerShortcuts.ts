/**
 * 播放器快捷键：定义、持久化与冲突检测。
 *
 * - 绑定保存在 localStorage（`hashita.player.shortcuts`），重启应用保留；
 * - 修改后派发 `hashita:shortcuts-updated`，播放页监听并同步内存表；
 * - 键位以 `KeyboardEvent.code` 存储，可带 `Shift+` 前缀；Ctrl / Alt / Meta 组合暂不支持。
 */

export type ShortcutAction =
  | 'togglePlay'
  | 'seekBack'
  | 'seekForward'
  | 'volumeUp'
  | 'volumeDown'
  | 'mute'
  | 'fullscreen'
  | 'speedDown'
  | 'speedUp'
  | 'toggleChrome';

export type ShortcutMap = Record<ShortcutAction, string>;

export interface ShortcutDef {
  action: ShortcutAction;
  label: string;
  hint: string;
  defaultKey: string;
}

export const SHORTCUT_DEFS: ShortcutDef[] = [
  {
    action: 'togglePlay',
    label: '播放 / 暂停',
    hint: '切换播放与暂停；有浮层打开时先关闭浮层。',
    defaultKey: 'Space',
  },
  {
    action: 'seekBack',
    label: '快退 5 秒',
    hint: '未占用 Shift 组合键时，按住 Shift 触发可快退 30 秒。',
    defaultKey: 'ArrowLeft',
  },
  {
    action: 'seekForward',
    label: '快进 5 秒',
    hint: '未占用 Shift 组合键时，按住 Shift 触发可快进 30 秒。',
    defaultKey: 'ArrowRight',
  },
  {
    action: 'volumeUp',
    label: '音量 +5%',
    hint: '音量提高 5（上限 100）。',
    defaultKey: 'ArrowUp',
  },
  {
    action: 'volumeDown',
    label: '音量 -5%',
    hint: '音量降低 5（下限 0）。',
    defaultKey: 'ArrowDown',
  },
  { action: 'mute', label: '静音切换', hint: '静音 / 取消静音。', defaultKey: 'KeyM' },
  { action: 'fullscreen', label: '全屏切换', hint: '进入 / 退出全屏。', defaultKey: 'KeyF' },
  {
    action: 'speedDown',
    label: '倍速 -0.1×',
    hint: '小数级微调当前集倍速（0.25×–4.0×）；切换集数或条目后重置为默认倍速。',
    defaultKey: 'BracketLeft',
  },
  {
    action: 'speedUp',
    label: '倍速 +0.1×',
    hint: '小数级微调当前集倍速（0.25×–4.0×）；切换集数或条目后重置为默认倍速。',
    defaultKey: 'BracketRight',
  },
  {
    action: 'toggleChrome',
    label: '显示 / 隐藏播放器界面',
    hint: '立即呼起或隐藏播放器浮层控件；播放时仍会在鼠标静止 3 秒后自动隐藏，移动鼠标浮现。',
    defaultKey: 'KeyH',
  },
];

const STORAGE_KEY = 'hashita.player.shortcuts';
export const SHORTCUTS_UPDATED_EVENT = 'hashita:shortcuts-updated';

const KEY_LABELS: Record<string, string> = {
  Space: '空格',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  Enter: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Insert: 'Insert',
};

const MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'CapsLock',
  'Dead',
  'Unidentified',
]);

export function formatShortcutKey(combo: string): string {
  if (!combo) return '未绑定';
  return combo
    .split('+')
    .map((part) => {
      if (part === 'Shift' || part === 'Ctrl' || part === 'Alt' || part === 'Meta') return part;
      if (KEY_LABELS[part]) return KEY_LABELS[part];
      if (part.startsWith('Key')) return part.slice(3);
      if (part.startsWith('Digit')) return part.slice(5);
      if (part.startsWith('Numpad')) return `小键盘 ${part.slice(6)}`;
      return part;
    })
    .join(' + ');
}

export function shortcutDef(action: ShortcutAction): ShortcutDef {
  return SHORTCUT_DEFS.find((def) => def.action === action) ?? SHORTCUT_DEFS[0];
}

/** 把按键事件规范化成组合键字符串；不支持的组合、纯修饰键与 Escape 返回 null。 */
export function comboFromKeyEvent(event: KeyboardEvent): { combo: string | null; error?: string } {
  if (MODIFIER_CODES.has(event.code) || !event.code) return { combo: null };
  if (event.code === 'Escape') return { combo: null };
  if (event.ctrlKey || event.altKey || event.metaKey) {
    return { combo: null, error: '暂不支持 Ctrl / Alt / Meta 组合键' };
  }
  const combo = event.shiftKey ? `Shift+${event.code}` : event.code;
  return { combo };
}

export function defaultShortcuts(): ShortcutMap {
  return SHORTCUT_DEFS.reduce((acc, def) => {
    acc[def.action] = def.defaultKey;
    return acc;
  }, {} as ShortcutMap);
}

function isValidCombo(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 48;
}

/** 读取持久化快捷键；缺失或损坏的项回退默认值，重复键位按定义顺序保留先出现者。 */
export function loadShortcuts(): ShortcutMap {
  let stored: Record<string, unknown> = {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        stored = parsed as Record<string, unknown>;
      }
    }
  } catch {
    stored = {};
  }
  const result = {} as ShortcutMap;
  const used = new Set<string>();
  for (const def of SHORTCUT_DEFS) {
    const raw = stored[def.action];
    let candidate = isValidCombo(raw) ? raw : def.defaultKey;
    if (used.has(candidate)) {
      candidate = used.has(def.defaultKey) ? '' : def.defaultKey;
    }
    result[def.action] = candidate;
    if (candidate) used.add(candidate);
  }
  return result;
}

export function saveShortcuts(map: ShortcutMap): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 存储不可用时只影响持久化，本次会话仍按内存中的绑定生效
  }
  window.dispatchEvent(new Event(SHORTCUTS_UPDATED_EVENT));
}

export function findShortcutConflict(
  map: ShortcutMap,
  action: ShortcutAction,
  combo: string,
): ShortcutDef | null {
  const owner = SHORTCUT_DEFS.find((def) => def.action !== action && map[def.action] === combo);
  return owner ?? null;
}

export function actionFromEvent(event: KeyboardEvent, map: ShortcutMap): ShortcutAction | null {
  const { combo } = comboFromKeyEvent(event);
  if (!combo) return null;
  return SHORTCUT_DEFS.find((def) => map[def.action] === combo)?.action ?? null;
}
