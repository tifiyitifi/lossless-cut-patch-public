import { basename, dirname, extname, join } from 'node:path';
import { rename, unlink, writeFile } from 'node:fs/promises';

import { buildMergeReadyArgs, getMergeReadyProbeIntervals, planMergeReadyClip } from '../../../common/features/patchMergeReady/index.js';
import type { MergeReadyProbe } from '../../../common/features/patchMergeReady/index.js';
import { runFfmpegConcat, runFfprobe } from '../../ffmpeg.js';
import logger from '../../logger.js';

/**
Re-mux a kept cut result the way a merge does (main process, fork-owned).

The finish job calls this only when the user asked for merge-ready results. The clip is written to
a temporary file next to it and only replaces the original once ffmpeg succeeded, so a failed
re-mux leaves the clip as it was. The temporary files are removed on every exit.

All I/O is injectable so the orchestration can be tested without ffmpeg or a real disk.
*/

export interface NormalizeClipIo {
  probe: (filePath: string) => Promise<MergeReadyProbe>;
  probeTail: (filePath: string, intervals: string) => Promise<MergeReadyProbe>;
  runConcat: (ffmpegArgs: string[], concatTxt: string, totalDuration: number) => Promise<unknown>;
  writeText: (filePath: string, text: string) => Promise<void>;
  rename: (from: string, to: string) => Promise<void>;
  unlink: (filePath: string) => Promise<void>;
  /** A unique suffix for the temporary files; injected so tests stay deterministic. */
  tempSuffix: () => string;
}

function decodeStdout(stdout: unknown) {
  if (typeof stdout === 'string') return stdout;
  if (stdout instanceof Uint8Array) return Buffer.from(stdout).toString('utf8');
  return '';
}

async function probe(filePath: string): Promise<MergeReadyProbe> {
  const { stdout } = await runFfprobe([
    '-v', 'error',
    '-show_format', '-show_streams', '-show_chapters',
    '-of', 'json',
    filePath,
  ], { logCli: false });
  return JSON.parse(decodeStdout(stdout)) as MergeReadyProbe;
}

async function probeTail(filePath: string, intervals: string): Promise<MergeReadyProbe> {
  const { stdout } = await runFfprobe([
    '-v', 'error',
    '-read_intervals', intervals,
    '-select_streams', 'v:0',
    '-show_entries', 'format=start_time:packet=pts_time,duration_time',
    '-of', 'json',
    filePath,
  ], { logCli: false });
  return JSON.parse(decodeStdout(stdout)) as MergeReadyProbe;
}

const realIo: NormalizeClipIo = {
  probe,
  probeTail,
  runConcat: async (ffmpegArgs, concatTxt, totalDuration) => {
    await runFfmpegConcat({ ffmpegArgs, concatTxt, totalDuration, onProgress: () => undefined });
  },
  writeText: async (filePath, text) => writeFile(filePath, text, 'utf8'),
  rename: async (from, to) => rename(from, to),
  unlink: async (filePath) => unlink(filePath),
  tempSuffix: () => `${process.pid}-${Date.now()}`,
};

/** Make one cut result merge-ready. Throws when ffmpeg fails; the original stays in place then. */
export async function normalizeClipForMerge(filePath: string, io: NormalizeClipIo = realIo) {
  const probeResult = await io.probe(filePath);
  const intervals = getMergeReadyProbeIntervals(probeResult);
  const tailProbe = intervals != null ? await io.probeTail(filePath, intervals) : undefined;
  const plan = planMergeReadyClip({ filePath, probe: probeResult, tailProbe });

  const extension = extname(filePath);
  const stem = basename(filePath, extension);
  const suffix = io.tempSuffix();
  const tempPath = join(dirname(filePath), `.${stem}.llcmerge-${suffix}${extension}`);
  const chaptersPath = plan.chaptersText != null
    ? join(dirname(filePath), `.${stem}.llcmerge-${suffix}.txt`)
    : undefined;

  try {
    if (chaptersPath != null && plan.chaptersText != null) await io.writeText(chaptersPath, plan.chaptersText);
    const ffmpegArgs = buildMergeReadyArgs({ outPath: tempPath, format: plan.format, chaptersPath });
    await io.runConcat(ffmpegArgs, plan.concatText, plan.duration ?? 0);
    // Same directory, so this replaces the clip atomically on every supported file system.
    await io.rename(tempPath, filePath);
    logger.info('patch finish: re-muxed a cut result for merging', { filePath, chapters: plan.chapters.length });
  } finally {
    await io.unlink(tempPath).catch(() => undefined);
    if (chaptersPath != null) await io.unlink(chaptersPath).catch(() => undefined);
  }
}
