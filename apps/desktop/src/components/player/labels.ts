import type { MediaFile, PlayerTrack } from '../../api';

export const SPEED_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4] as const;

export interface PlaylistEntry {
  file: MediaFile;
  episode: number;
  label: string;
}

export function fileNameFromPath(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export function episodeLabel(file: MediaFile, fallbackEpisode: number): string {
  const episode = file.episode ?? fallbackEpisode;
  if (file.special) return `特典 ${file.specialIndex ?? episode}`;
  return `第 ${episode} 集`;
}

/** 按集号排好序的播放列表；没有集号的文件按探测顺序接在后面。 */
export function buildPlaylist(files: MediaFile[]): PlaylistEntry[] {
  return files
    .map((file, index) => {
      const episode = file.episode ?? index + 1;
      return { file, episode, label: episodeLabel(file, episode), order: index };
    })
    .sort((a, b) => a.episode - b.episode || a.order - b.order)
    .map(({ file, episode, label }) => ({ file, episode, label }));
}

export function trackTitle(track: PlayerTrack, index: number, kind: 'audio' | 'subtitle'): string {
  const title = track.title?.trim();
  if (title) return title;
  if (kind === 'subtitle' && track.external && track.externalFileName) {
    return fileNameFromPath(track.externalFileName);
  }
  const lang = track.lang?.trim();
  if (lang) return lang.toUpperCase();
  return kind === 'subtitle' ? `字幕轨 ${index + 1}` : `音轨 ${index + 1}`;
}

export function trackMeta(track: PlayerTrack, kind: 'audio' | 'subtitle'): string {
  const bits: string[] = [];
  const lang = track.lang?.trim();
  if (lang) bits.push(lang.toUpperCase());
  if (track.codec) bits.push(track.codec.toUpperCase());
  if (kind === 'subtitle') {
    if (track.external) {
      bits.push(
        track.externalFileName ? `外挂 · ${fileNameFromPath(track.externalFileName)}` : '外挂',
      );
    } else {
      bits.push('内嵌');
    }
  }
  if (track.default) bits.push('默认');
  if (track.forced) bits.push('强制');
  return bits.join(' · ') || '未标注轨道信息';
}

export function formatSpeed(speed: number): string {
  const rounded = Math.round(speed * 100) / 100;
  return `${rounded}×`;
}

export function hwdecLabel(hwdec: string | null | undefined): string {
  if (!hwdec) return '读取中';
  if (hwdec === 'no') return '软解';
  return `硬解 · ${hwdec}`;
}

export const STATUS_LABEL: Record<string, string> = {
  idle: '空闲',
  opening: '载入中',
  playing: '播放中',
  paused: '已暂停',
  stopped: '已停止',
  ended: '已结束',
  error: '出错了',
};
