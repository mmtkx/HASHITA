import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { useEffect } from 'react';
import type { ReactNode } from 'react';

export type MessageKind = 'info' | 'error' | 'hint';

export interface MessageContent {
  kind: MessageKind;
  text: ReactNode;
}

interface Props {
  /** 当前消息；传 null 时只留一个空框，避免出现 / 消失时布局跳动。 */
  message: MessageContent | null;
  /** 到点自动消失时回调；不传则一直保留。 */
  onDismiss?: () => void;
}

/** 自动消失时长：普通提示 5 秒够读完，错误留 8 秒；拖动提示由操作结束时手动回收。 */
const TIMEOUT_MS: Record<MessageKind, number> = { info: 5000, error: 8000, hint: 0 };

/**
 * 页面共用消息窗口：始终占位，所以出现 / 消失都不会把下方内容顶下去。
 *
 * 计时依赖 `kind + text` 而不是 message 对象本身。
 */
export default function MessageBar({ message, onDismiss }: Props) {
  const kind = message?.kind;
  const text = message?.text;

  useEffect(() => {
    if (!kind || !onDismiss) return;
    const timeout = TIMEOUT_MS[kind];
    if (timeout <= 0) return;
    const timer = window.setTimeout(onDismiss, timeout);
    return () => window.clearTimeout(timer);
  }, [kind, text, onDismiss]);

  return (
    <div
      className={message ? `message-bar is-${message.kind}` : 'message-bar'}
      role="status"
      aria-live="polite"
    >
      {message ? (
        <>
          {message.kind === 'error' ? (
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--danger)]" />
          ) : message.kind === 'hint' ? (
            <Info className="h-4 w-4 shrink-0 text-[var(--accent-tertiary)]" />
          ) : (
            <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--accent-secondary)]" />
          )}
          <span className="min-w-0 flex-1 leading-snug">{message.text}</span>
          {onDismiss && message.kind !== 'hint' && (
            <button
              type="button"
              onClick={onDismiss}
              className="shrink-0 text-xs font-bold opacity-70 hover:opacity-100"
            >
              关闭
            </button>
          )}
        </>
      ) : (
        <span className="font-mono-tech text-[10px] tracking-[0.18em] text-[var(--text-muted)] uppercase opacity-45">
          STATUS // READY
        </span>
      )}
    </div>
  );
}
