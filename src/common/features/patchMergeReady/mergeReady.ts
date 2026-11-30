/**
Make a cut result concat-compatible (fork-owned, pure).

The app merges files through ffmpeg's concat demuxer: both the batch merge (`concatFiles` in the
renderer) and the results-window `E` merge build a `-f concat` input and copy the streams into the
output. That re-mux is what makes the merged outputs comparable to each other, and it is also the
step a cut-only result never gets. The demuxer takes its stream list from the files it reads, so the
re-mux normalizes the container-level stream layout: data tracks (GoPro telemetry, timecode) are not
exposed by it, and the container duration becomes the last displayed video frame.

A single-input re-mux with the same arguments therefore turns a cut result into a file the merge
dialog accepts next to already-merged results. Chapters are written as an ffmetadata input on
purpose: the concat demuxer would drop them, and they are not part of the compatibility check.

Deliberately no `-video_track_timescale`: the merge does not pass one either, and forcing the
source's timescale is exactly what makes a cut result differ from a merged one.
*/

import { formatFfmpegNumber, parseFfprobeDuration } from '../../util.js';
import { getConcatProbeIntervals } from '../patchExportPolicy/concatWindow.js';

/** The ffprobe fields this slice reads from a clip. */
export interface MergeReadyProbe {
  format?: {
    start_time?: string;
    duration?: string;
  };
  packets?: {
    pts_time?: string;
    duration_time?: string;
  }[];
  chapters?: {
    start_time?: string;
    end_time?: string;
    tags?: { title?: string };
  }[];
}

/** One chapter of a clip, in seconds relative to the clip. */
export interface MergeReadyChapter {
  start: number;
  end: number;
  title?: string | undefined;
}

/** What a clip needs for its single-input re-mux. */
export interface MergeReadyPlan {
  /** The ffmpeg muxer, or `undefined` to let ffmpeg infer it from the output extension. */
  format: string | undefined;
  /** The last displayed video frame, used as the concat list's explicit `duration`. */
  duration: number | undefined;
  chapters: MergeReadyChapter[];
  /** The ffmetadata text, or `undefined` when the clip has no chapters. */
  chaptersText: string | undefined;
  /** The concat-list text (one file line, plus the duration when it is known). */
  concatText: string;
}

const extensionFormats: Record<string, string> = {
  mp4: 'mp4',
  m4v: 'mp4',
  mov: 'mov',
  mkv: 'matroska',
  webm: 'webm',
  ts: 'mpegts',
  m2ts: 'mpegts',
  mts: 'mpegts',
  avi: 'avi',
  flv: 'flv',
  ogv: 'ogg',
  ogg: 'ogg',
  '3gp': '3gp',
  '3g2': '3g2',
  f4v: 'f4v',
  ipod: 'ipod',
  psp: 'psp',
};

/** The ffmpeg muxer for a clip path, from its extension; `undefined` lets ffmpeg infer it. */
export function resolveMergeReadyFormat(filePath: string): string | undefined {
  const match = /\.([^./\\]+)$/.exec(filePath);
  if (match == null) return undefined;
  return extensionFormats[match[1]!.toLowerCase()];
}

/** The concat-list line for one clip. Apostrophes are escaped the way ffmpeg's parser expects. */
export function buildMergeReadyConcatText({ filePath, duration }: {
  filePath: string;
  duration?: number | undefined;
}): string {
  const escapedPath = filePath.replaceAll('\'', String.raw`'\''`);
  const fileLine = `file 'file:${escapedPath}'`;
  return duration != null ? `${fileLine}\nduration ${formatFfmpegNumber(duration)}` : fileLine;
}

/** The ffmpeg arguments for the single-input concat re-mux. */
export function buildMergeReadyArgs({ outPath, format, chaptersPath }: {
  outPath: string;
  format?: string | undefined;
  chaptersPath?: string | undefined;
}): string[] {
  return [
    '-hide_banner',
    '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file,pipe,fd', '-i', '-',
    ...(chaptersPath != null ? ['-f', 'ffmetadata', '-i', chaptersPath] : []),
    '-map', '0', '-c', 'copy',
    '-map_metadata', '0',
    ...(chaptersPath != null ? ['-map_chapters', '1'] : []),
    '-ignore_unknown',
    ...(format != null ? ['-f', format] : []),
    '-y', outPath,
  ];
}

/**
The end of the last displayed video frame, relative to the container start.

The concat demuxer rebases every file by its container start time, so the explicit duration must
subtract it (see the renderer's `readVideoConcatDuration`, the merge's source).
*/
export function parseMergeReadyConcatEnd(probe: MergeReadyProbe): number | undefined {
  let last: { pts: number; duration: number } | undefined;
  for (const packet of probe.packets ?? []) {
    const pts = Number(packet.pts_time);
    if (!Number.isFinite(pts)) continue;
    const duration = Number(packet.duration_time);
    if (last == null || pts > last.pts) last = { pts, duration: Number.isFinite(duration) ? duration : 0 };
  }
  if (last == null) return undefined;

  const start = Number(probe.format?.start_time);
  const startTime = Number.isFinite(start) ? Math.max(start, 0) : 0;
  const end = last.pts + last.duration - startTime;
  return end > 0 ? end : undefined;
}

/** The chapters ffprobe reported, without the ones that cannot be written back. */
export function parseMergeReadyChapters(chapters: MergeReadyProbe['chapters']): MergeReadyChapter[] {
  const parsed: MergeReadyChapter[] = [];
  for (const chapter of chapters ?? []) {
    const start = Number(chapter.start_time);
    const end = Number(chapter.end_time);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const title = chapter.tags?.title;
    parsed.push({ start, end, ...(title != null && title !== '' && { title }) });
  }
  return parsed;
}

/**
The title of one `key=value` line in the ffmetadata file.

The reader treats `\` as an escape (`A\B` reads back as `AB`), so a literal backslash is doubled.
A real newline is flattened to a space: a chapter title is one line in the file.
*/
function escapeChapterTitle(title: string) {
  return title.replaceAll('\\', String.raw`\\`).replaceAll(/\r?\n/g, ' ');
}

/** The `;FFMETADATA1` chapter file the re-mux maps back into the output. */
export function buildMergeReadyChaptersText(chapters: readonly MergeReadyChapter[]): string {
  const lines = [';FFMETADATA1'];
  for (const chapter of chapters) {
    lines.push(
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${Math.round(chapter.start * 1000)}`,
      `END=${Math.round(chapter.end * 1000)}`,
    );
    if (chapter.title != null) lines.push(`title=${escapeChapterTitle(chapter.title)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** The `-read_intervals` value for the tail probe, or `undefined` when the duration is unusable. */
export function getMergeReadyProbeIntervals(probe: MergeReadyProbe): string | undefined {
  return getConcatProbeIntervals(parseFfprobeDuration(probe.format?.duration));
}

/** Everything the single-input re-mux needs, from the metadata probe and the optional tail probe. */
export function planMergeReadyClip({ filePath, probe, tailProbe }: {
  filePath: string;
  probe: MergeReadyProbe;
  tailProbe?: MergeReadyProbe | undefined;
}): MergeReadyPlan {
  const duration = tailProbe != null ? parseMergeReadyConcatEnd(tailProbe) : undefined;
  const chapters = parseMergeReadyChapters(probe.chapters);
  return {
    format: resolveMergeReadyFormat(filePath),
    duration,
    chapters,
    chaptersText: chapters.length > 0 ? buildMergeReadyChaptersText(chapters) : undefined,
    concatText: buildMergeReadyConcatText({ filePath, duration }),
  };
}
