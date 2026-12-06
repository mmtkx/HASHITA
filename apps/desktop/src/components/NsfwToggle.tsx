import { useEffect, useRef, useState } from 'react';

import { setHideNsfw } from '../api';

interface Props {
  /** true 表示当前隐藏成人内容（关闭状态）。 */
  hidden: boolean;
  onChange: (hidden: boolean) => void;
}

/**
 * 全局「显示 / 隐藏成人内容」按钮：
 * 打开（高亮）= 显示全部条目；关闭 = 隐藏 nsfw 条目。
 */
export default function NsfwToggle({ hidden, onChange }: Props) {
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  function flash(text: string) {
    setMessage(text);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMessage(null), 2600);
  }

  async function handleClick() {
    if (busy) return;
    const nextHidden = !hidden;
    setBusy(true);
    try {
      const settings = await setHideNsfw(nextHidden);
      onChange(settings.hideNsfw);
      flash(settings.hideNsfw ? '牡蛎牡蛎，H 是不行的！！' : 'H 是对的！');
    } catch (err) {
      console.warn('切换成人内容显示失败', err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="relative inline-flex items-center" onClick={(event) => event.stopPropagation()}>
      <button
        type="button"
        onClick={() => void handleClick()}
        disabled={busy}
        aria-pressed={!hidden}
        aria-label="切换成人内容显示"
        title={hidden ? '当前隐藏成人内容，点击显示' : '当前显示成人内容，点击隐藏'}
        className={`clip-chamfer-sm font-display flex h-9 w-9 items-center justify-center border text-sm font-black transition disabled:opacity-50 ${
          !hidden
            ? 'border-[var(--accent-primary)] bg-[var(--accent-primary)] text-[var(--text-on-primary)] shadow-[0_0_16px_var(--accent-primary-soft)]'
            : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:border-[var(--accent-secondary)] hover:text-[var(--text-primary)]'
        }`}
      >
        H
      </button>
      {message && (
        <span className="clip-chamfer-sm pointer-events-none absolute top-11 right-0 z-50 border border-[var(--accent-primary)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-bold whitespace-nowrap text-[var(--text-primary)] shadow-xl">
          {message}
        </span>
      )}
    </div>
  );
}
