import type { ReactNode } from 'react';

export type MessageKind = 'info' | 'error' | 'hint';

export interface MessageContent {
  kind: MessageKind;
  text: ReactNode;
}

interface Props {
  /** 当前消息；传 null 时只留一个空框，避免出现 / 消失时布局跳动。 */
  message: MessageContent | null;
}

/**
 * 页面共用消息窗口：夹在页面说明与下方内容之间，始终占位。
 *
 * 分类页原先用的是文档流里「有才渲染」的 banner + 拖拽提示条，出现 / 消失时会把
 * 整排卡片顶下去；这里保留固定高度与边框，空消息时只是留白。
 */
export default function MessageBar({ message }: Props) {
  return (
    <div
      className={message ? `message-bar is-${message.kind}` : 'message-bar'}
      role="status"
      aria-live="polite"
    >
      {message ? <span className="message-bar-text">{message.text}</span> : null}
    </div>
  );
}
