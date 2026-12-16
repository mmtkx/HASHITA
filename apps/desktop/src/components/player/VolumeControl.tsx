import { Volume1, Volume2, VolumeX } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

import { PlayerIconButton } from './PlayerPrimitives';

interface Props {
  volume: number;
  muted: boolean;
  onVolume: (volume: number) => void;
  onToggleMute: () => void;
}

/** 音量：拖动时只更新本地草案，停手后短防抖提交后端；静音与音量分开。 */
export default function VolumeControl({ volume, muted, onVolume, onToggleMute }: Props) {
  const [draft, setDraft] = useState(() => Math.round(volume));
  const draftRef = useRef(draft);
  const draggingRef = useRef(false);
  const lastSentRef = useRef(Math.round(volume));
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (draggingRef.current) return;
    const next = Math.round(volume);
    draftRef.current = next;
    lastSentRef.current = next;
    setDraft(next);
  }, [volume]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  function commit(value: number) {
    if (Math.abs(value - lastSentRef.current) < 1) return;
    lastSentRef.current = value;
    onVolume(value);
  }

  function schedule(value: number) {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      commit(value);
    }, 90);
  }

  function handleChange(value: number) {
    draftRef.current = value;
    setDraft(value);
    schedule(value);
  }

  function finishDrag() {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    commit(draftRef.current);
  }

  const icon =
    muted || draft === 0 ? (
      <VolumeX className="h-[18px] w-[18px]" />
    ) : draft < 50 ? (
      <Volume1 className="h-[18px] w-[18px]" />
    ) : (
      <Volume2 className="h-[18px] w-[18px]" />
    );

  return (
    <div className="flex items-center gap-1">
      <PlayerIconButton label={muted ? '取消静音' : '静音'} onClick={onToggleMute} active={muted}>
        {icon}
      </PlayerIconButton>
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={draft}
        aria-label="音量"
        title={`音量 ${draft}%`}
        onPointerDown={() => {
          draggingRef.current = true;
        }}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onBlur={finishDrag}
        onChange={(event) => handleChange(Number(event.target.value))}
        className="player-volume hidden w-20 sm:block lg:w-24"
        style={{ '--fill': `${draft}%` } as CSSProperties}
      />
    </div>
  );
}
