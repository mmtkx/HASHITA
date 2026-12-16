import { useCallback, useEffect, useState } from 'react';

import {
  SHORTCUT_DEFS,
  comboFromKeyEvent,
  defaultShortcuts,
  findShortcutConflict,
  formatShortcutKey,
  loadShortcuts,
  saveShortcuts,
  shortcutDef,
  type ShortcutAction,
  type ShortcutMap,
} from '../../playerShortcuts';

/** 播放器快捷键编辑器：点击录制新按键；冲突键位直接拒绝并提示，不覆盖已有绑定。 */
export default function ShortcutSettings() {
  const [bindings, setBindings] = useState<ShortcutMap>(() => loadShortcuts());
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [message, setMessage] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat) return;
      if (event.code === 'Escape') {
        setRecording(null);
        setMessage({ kind: 'info', text: '已取消录制' });
        return;
      }
      const parsed = comboFromKeyEvent(event);
      if (!parsed.combo) {
        if (parsed.error) setMessage({ kind: 'error', text: parsed.error });
        return;
      }
      const conflict = findShortcutConflict(bindings, recording, parsed.combo);
      if (conflict) {
        setMessage({
          kind: 'error',
          text: `键位「${formatShortcutKey(parsed.combo)}」已被「${conflict.label}」占用，禁止设置`,
        });
        setRecording(null);
        return;
      }
      const next = { ...bindings, [recording]: parsed.combo };
      saveShortcuts(next);
      setBindings(next);
      setRecording(null);
      setMessage({
        kind: 'info',
        text: `「${shortcutDef(recording).label}」已设为 ${formatShortcutKey(parsed.combo)}`,
      });
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [bindings, recording]);

  const handleReset = useCallback(() => {
    const defaults = defaultShortcuts();
    saveShortcuts(defaults);
    setBindings(defaults);
    setRecording(null);
    setMessage({ kind: 'info', text: '已恢复默认快捷键' });
  }, []);

  return (
    <div>
      {message && (
        <div
          className={`mx-4 mt-3 border px-3 py-2 text-[11px] leading-relaxed ${
            message.kind === 'error'
              ? 'border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger-fg)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]'
          }`}
          role={message.kind === 'error' ? 'alert' : 'status'}
        >
          {message.text}
        </div>
      )}
      {SHORTCUT_DEFS.map((def) => {
        const active = recording === def.action;
        return (
          <div
            key={def.action}
            className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3 last:border-b-0"
          >
            <div className="min-w-[180px] flex-1">
              <div className="text-xs font-bold text-[var(--text-primary)]">{def.label}</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
                {active ? '请按下新的按键（Esc 取消，Ctrl / Alt / Meta 暂不支持）' : def.hint}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setRecording(active ? null : def.action);
                setMessage(null);
              }}
              aria-label={`修改「${def.label}」快捷键`}
              className={`clip-chamfer-sm inline-flex min-w-[116px] items-center justify-center border px-3 py-2 transition ${
                active
                  ? 'border-[var(--accent-primary)] bg-[var(--accent-primary-soft)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-deep)] hover:border-[var(--accent-secondary)]'
              }`}
            >
              {active ? (
                <span className="text-[11px] font-bold text-[var(--accent-primary)]">
                  按下新按键…
                </span>
              ) : (
                <kbd className="font-mono-tech text-[11px] font-bold text-[var(--text-primary)]">
                  {formatShortcutKey(bindings[def.action])}
                </kbd>
              )}
            </button>
          </div>
        );
      })}
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <span className="text-[11px] text-[var(--text-muted)]">
          绑定保存在本机，重启应用后保留；倍速微调仅当前集生效。
        </span>
        <button
          type="button"
          onClick={handleReset}
          className="clip-chamfer-sm inline-flex shrink-0 items-center border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-1.5 text-xs font-bold text-[var(--text-muted)] transition hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]"
        >
          恢复默认快捷键
        </button>
      </div>
    </div>
  );
}
