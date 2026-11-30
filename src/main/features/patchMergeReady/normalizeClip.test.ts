// eslint-disable-next-line import-js/no-extraneous-dependencies
import { describe, expect, it, vi } from 'vitest';

import type { MergeReadyProbe } from '../../../common/features/patchMergeReady/index.js';

// The real modules pull in electron (the logger) and spawn ffmpeg. The injected IO below is what
// the test drives; these stubs only keep the imports loadable.
vi.mock('../../ffmpeg.js', () => ({ runFfprobe: vi.fn(), runFfmpegConcat: vi.fn() }));
vi.mock('../../logger.js', () => ({ default: { info: vi.fn(), warn: vi.fn() } }));

// eslint-disable-next-line import-js/no-extraneous-dependencies
const { normalizeClipForMerge } = await import('./normalizeClip.js');

function makeIo({ probe = {}, tailProbe = {}, failConcat = false }: {
  probe?: MergeReadyProbe;
  tailProbe?: MergeReadyProbe;
  failConcat?: boolean;
} = {}) {
  const calls = {
    probes: [] as string[],
    tails: [] as { path: string, intervals: string }[],
    texts: [] as { path: string, text: string }[],
    concats: [] as { args: string[], concatTxt: string, totalDuration: number }[],
    renames: [] as { from: string, to: string }[],
    unlinks: [] as string[],
  };
  return {
    calls,
    io: {
      probe: async (path: string) => { calls.probes.push(path); return probe; },
      probeTail: async (path: string, intervals: string) => {
        calls.tails.push({ path, intervals });
        return tailProbe;
      },
      runConcat: async (args: string[], concatTxt: string, totalDuration: number) => {
        calls.concats.push({ args, concatTxt, totalDuration });
        if (failConcat) throw new Error('ffmpeg failed');
      },
      writeText: async (path: string, text: string) => { calls.texts.push({ path, text }); },
      rename: async (from: string, to: string) => { calls.renames.push({ from, to }); },
      unlink: async (path: string) => { calls.unlinks.push(path); },
      tempSuffix: () => 'fixed',
    },
  };
}

describe('normalizeClipForMerge', () => {
  it('re-muxes a clip with its chapters and explicit video duration, then replaces it', async () => {
    const { calls, io } = makeIo({
      probe: {
        format: { duration: '10' },
        chapters: [{ start_time: '0', end_time: '4', tags: { title: 'One' } }],
      },
      tailProbe: { format: { start_time: '0' }, packets: [{ pts_time: '4', duration_time: '0.04' }] },
    });

    await normalizeClipForMerge('C:/work/clips/a.mp4', io);

    expect(calls.probes).toStrictEqual(['C:/work/clips/a.mp4']);
    expect(calls.tails).toStrictEqual([{ path: 'C:/work/clips/a.mp4', intervals: '0%1,8%11' }]);
    expect(calls.texts).toHaveLength(1);
    expect(calls.texts[0]!.text).toContain('title=One');
    expect(calls.concats).toHaveLength(1);
    expect(calls.concats[0]!.totalDuration).toBeCloseTo(4.04, 5);
    expect(calls.concats[0]!.concatTxt).toContain('duration 4.040000');
    expect(calls.concats[0]!.args).toContain('-map_chapters');
    expect(calls.concats[0]!.args).toContain('mp4');
    expect(calls.renames).toHaveLength(1);
    expect(calls.renames[0]!.to).toBe('C:/work/clips/a.mp4');
    expect(calls.renames[0]!.from.endsWith('.a.llcmerge-fixed.mp4')).toBe(true);
    expect(calls.unlinks).toHaveLength(2);
  });

  it('skips the tail probe when the container duration is unusable', async () => {
    const { calls, io } = makeIo({ probe: { format: { duration: '0' } } });

    await normalizeClipForMerge('C:/work/clips/a.mkv', io);

    expect(calls.tails).toStrictEqual([]);
    expect(calls.concats[0]!.totalDuration).toBe(0);
    expect(calls.concats[0]!.concatTxt).toBe("file 'file:C:/work/clips/a.mkv'");
    expect(calls.texts).toStrictEqual([]);
    expect(calls.concats[0]!.args).toContain('matroska');
  });

  it('leaves the original in place and cleans up when the re-mux fails', async () => {
    const { calls, io } = makeIo({ probe: {}, failConcat: true });

    await expect(normalizeClipForMerge('C:/work/clips/a.mp4', io)).rejects.toThrow('ffmpeg failed');

    expect(calls.renames).toStrictEqual([]);
    expect(calls.unlinks).toHaveLength(1);
  });
});
