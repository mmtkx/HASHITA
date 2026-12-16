/**
 * 自动连播偏好：详情页、外部播放器（App 层）与内嵌播放器共用同一份设置。
 *
 * - 权威键是 `hashita.autoNext`；阶段四内嵌播放器曾用 `hashita.player.autoNext`，
 *   这里做单向兼容并在写入时同时同步，避免两个入口各改各的。
 * - 未设置过时默认开启（与内嵌播放器阶段四的默认体验一致）。
 */
const AUTO_NEXT_KEY = 'hashita.autoNext';
const LEGACY_AUTO_NEXT_KEY = 'hashita.player.autoNext';

export function readAutoNext(): boolean {
  const current = window.localStorage.getItem(AUTO_NEXT_KEY);
  if (current !== null) return current !== '0';
  return window.localStorage.getItem(LEGACY_AUTO_NEXT_KEY) !== '0';
}

export function writeAutoNext(enabled: boolean): void {
  const value = enabled ? '1' : '0';
  window.localStorage.setItem(AUTO_NEXT_KEY, value);
  window.localStorage.setItem(LEGACY_AUTO_NEXT_KEY, value);
}
