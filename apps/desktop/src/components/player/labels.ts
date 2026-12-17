import type { MediaFile, PlayerChapter, PlayerTrack } from '../../api';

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

/** 字幕条目的展示名：优先用 mpv 给出的短标题；过长时按同组字幕去掉公共前缀，只留差异部分。 */
export function subtitleTrackLabel(
  track: PlayerTrack,
  index: number,
  subtitleTracks: PlayerTrack[],
): string {
  const base = trackTitle(track, index, 'subtitle');
  if (base.length <= 36 || subtitleTracks.length < 2) return base;
  const names = subtitleTracks.map((item, i) => trackTitle(item, i, 'subtitle'));
  const minLength = Math.min(...names.map((name) => name.length));
  let prefix = 0;
  while (prefix < minLength && names.every((name) => name[prefix] === names[0][prefix])) {
    prefix += 1;
  }
  if (prefix >= 8) {
    const shortened = base.slice(prefix);
    if (shortened.length > 0) return shortened;
  }
  return base;
}

/** 右键菜单用的字幕元信息：只保留语言 / 编码 / 内外挂等关键差异，不带完整文件名。 */
export function subtitleTrackMeta(track: PlayerTrack): string {
  const bits: string[] = [];
  const lang = track.lang?.trim();
  if (lang) bits.push(lang.toUpperCase());
  if (track.codec) bits.push(track.codec.toUpperCase());
  bits.push(track.external ? '外挂' : '内嵌');
  if (track.default) bits.push('默认');
  if (track.forced) bits.push('强制');
  return bits.join(' · ');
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

/** 当前时间落在第几个章节（从 0 起）；没有章节或早于第一章返回 -1。 */
export function chapterIndexAt(chapters: PlayerChapter[], time: number): number {
  let index = -1;
  for (let i = 0; i < chapters.length; i += 1) {
    if (chapters[i].timeSeconds <= time + 0.05) index = i;
    else break;
  }
  return index;
}

function pad2(value: number): string {
  return String(Math.floor(value)).padStart(2, '0');
}

/** OSD 时钟：始终 HH:MM:SS（例如 00:12:24）。 */
export function formatOsdClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(rest)}`;
}

/** 章节起始时间：HH:MM:SS.mmm（例如 00:10:27.961）。 */
export function formatOsdChapterTime(seconds: number): string {
  const value = Math.max(0, seconds);
  const whole = Math.floor(value);
  const millis = Math.round((value - whole) * 1000);
  const carry = millis >= 1000 ? 1 : 0;
  const adjusted = whole + carry;
  const hours = Math.floor(adjusted / 3600);
  const minutes = Math.floor((adjusted % 3600) / 60);
  const rest = adjusted % 60;
  const ms = String(millis % 1000).padStart(3, '0');
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(rest)}.${ms}`;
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
