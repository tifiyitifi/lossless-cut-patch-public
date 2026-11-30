// eslint-disable-next-line import-js/no-extraneous-dependencies
import { describe, expect, it } from 'vitest';

import {
  buildMergeReadyArgs, buildMergeReadyChaptersText, buildMergeReadyConcatText, getMergeReadyProbeIntervals,
  parseMergeReadyChapters, parseMergeReadyConcatEnd, planMergeReadyClip, resolveMergeReadyFormat,
} from './mergeReady.js';

describe('resolveMergeReadyFormat', () => {
  it('maps the extensions the app writes to their ffmpeg muxer', () => {
    expect(resolveMergeReadyFormat('C:/work/clips/a.mp4')).toBe('mp4');
    expect(resolveMergeReadyFormat('C:/work/clips/a.MKV')).toBe('matroska');
    expect(resolveMergeReadyFormat('C:/work/clips/a.ts')).toBe('mpegts');
    expect(resolveMergeReadyFormat('C:/work/clips/a.m4v')).toBe('mp4');
    expect(resolveMergeReadyFormat('C:/work/clips/a.webm')).toBe('webm');
  });

  it('lets ffmpeg infer an unknown extension', () => {
    expect(resolveMergeReadyFormat('C:/work/clips/a.xyz')).toBeUndefined();
    expect(resolveMergeReadyFormat('C:/work/clips/a')).toBeUndefined();
  });
});

describe('buildMergeReadyConcatText', () => {
  it('writes the single file line and the explicit duration', () => {
    expect(buildMergeReadyConcatText({ filePath: 'C:/work/clips/a.mp4', duration: 1.23456789 }))
      .toBe("file 'file:C:/work/clips/a.mp4'\nduration 1.234568");
  });

  it('escapes an apostrophe in the path and omits an unknown duration', () => {
    expect(buildMergeReadyConcatText({ filePath: "C:/work/a'b.mp4" }))
      .toBe(String.raw`file 'file:C:/work/a'\''b.mp4'`);
  });
});

describe('buildMergeReadyArgs', () => {
  it('copies every stream like a merge, with the chapters as an ffmetadata input', () => {
    expect(buildMergeReadyArgs({ outPath: 'C:/work/out.mp4', format: 'mp4', chaptersPath: 'C:/work/chapters.txt' })).toStrictEqual([
      '-hide_banner',
      '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file,pipe,fd', '-i', '-',
      '-f', 'ffmetadata', '-i', 'C:/work/chapters.txt',
      '-map', '0', '-c', 'copy',
      '-map_metadata', '0',
      '-map_chapters', '1',
      '-ignore_unknown',
      '-f', 'mp4', '-y', 'C:/work/out.mp4',
    ]);
  });

  it('omits the chapter input and lets ffmpeg infer an unknown format', () => {
    expect(buildMergeReadyArgs({ outPath: 'C:/work/out.mkv' })).toStrictEqual([
      '-hide_banner',
      '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file,pipe,fd', '-i', '-',
      '-map', '0', '-c', 'copy',
      '-map_metadata', '0',
      '-ignore_unknown',
      '-y', 'C:/work/out.mkv',
    ]);
  });
});

describe('parseMergeReadyConcatEnd', () => {
  it('returns the last video frame end minus the container start', () => {
    expect(parseMergeReadyConcatEnd({
      format: { start_time: '0.040000' },
      packets: [
        { pts_time: '0.000000', duration_time: '0.033333' },
        { pts_time: '5.966667', duration_time: '0.033333' },
      ],
    })).toBeCloseTo(5.96, 5);
  });

  it('treats a missing / unusable start as zero and ignores non-numeric packets', () => {
    expect(parseMergeReadyConcatEnd({
      format: { start_time: 'N/A' },
      packets: [
        { pts_time: 'N/A', duration_time: '0.033333' },
        { pts_time: '4.000000', duration_time: '0.040000' },
      ],
    })).toBeCloseTo(4.04, 5);
  });

  it('returns undefined when there is no usable packet or the end is not positive', () => {
    expect(parseMergeReadyConcatEnd({ packets: [] })).toBeUndefined();
    expect(parseMergeReadyConcatEnd({ format: { start_time: '10' }, packets: [{ pts_time: '1', duration_time: '0' }] })).toBeUndefined();
  });
});

describe('parseMergeReadyChapters', () => {
  it('keeps the usable chapters and their titles', () => {
    expect(parseMergeReadyChapters([
      { start_time: '0.000000', end_time: '5.000000', tags: { title: 'One' } },
      { start_time: '5.000000', end_time: '5.000000' },
      { start_time: 'N/A', end_time: '8.000000' },
      { start_time: '8.000000', end_time: '9.500000', tags: { title: '' } },
    ])).toStrictEqual([
      { start: 0, end: 5, title: 'One' },
      { start: 8, end: 9.5 },
    ]);
  });
});

describe('buildMergeReadyChaptersText', () => {
  it('writes ffmetadata chapters, flattening a newline in a title', () => {
    expect(buildMergeReadyChaptersText([
      { start: 0, end: 5.5, title: 'A\nB' },
      { start: 5.5, end: 10 },
    ])).toBe([
      ';FFMETADATA1',
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      'START=0',
      'END=5500',
      'title=A B',
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      'START=5500',
      'END=10000',
      '',
    ].join('\n'));
  });

  it('escapes a backslash in a title, so ffmetadata keeps it', () => {
    // A raw `\` starts an escape sequence in the ffmetadata reader: `A\B` would read back as `AB`.
    expect(buildMergeReadyChaptersText([{ start: 0, end: 5, title: String.raw`A\B` }]))
      .toBe([';FFMETADATA1', '[CHAPTER]', 'TIMEBASE=1/1000', 'START=0', 'END=5000', String.raw`title=A\\B`, ''].join('\n'));
  });
});

describe('getMergeReadyProbeIntervals', () => {
  it('asks for the head and the tail of a known duration, and for nothing without one', () => {
    expect(getMergeReadyProbeIntervals({ format: { duration: '10' } })).toBe('0%1,8%11');
    expect(getMergeReadyProbeIntervals({ format: { duration: '0' } })).toBeUndefined();
    expect(getMergeReadyProbeIntervals({})).toBeUndefined();
  });
});

describe('planMergeReadyClip', () => {
  it('combines the probe, the tail duration and the chapters', () => {
    const plan = planMergeReadyClip({
      filePath: 'C:/work/clips/a.mp4',
      probe: {
        format: { duration: '10' },
        chapters: [{ start_time: '0', end_time: '4', tags: { title: 'One' } }],
      },
      tailProbe: {
        format: { start_time: '0' },
        packets: [{ pts_time: '4', duration_time: '0.04' }],
      },
    });

    expect(plan).toStrictEqual({
      format: 'mp4',
      duration: 4.04,
      chapters: [{ start: 0, end: 4, title: 'One' }],
      chaptersText: ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=4000\ntitle=One\n',
      concatText: "file 'file:C:/work/clips/a.mp4'\nduration 4.040000",
    });
  });

  it('works without a tail probe and without chapters', () => {
    const plan = planMergeReadyClip({ filePath: 'C:/work/clips/a.mkv', probe: {} });
    expect(plan).toStrictEqual({
      format: 'matroska',
      duration: undefined,
      chapters: [],
      chaptersText: undefined,
      concatText: "file 'file:C:/work/clips/a.mkv'",
    });
  });
});
