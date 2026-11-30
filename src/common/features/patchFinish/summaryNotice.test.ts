// eslint-disable-next-line import-js/no-extraneous-dependencies
import { describe, expect, it } from 'vitest';

import { patchNoticeFinishSummaryCut, patchNoticeFinishSummaryMerge, patchNoticeFinishSummarySkip } from '../patchNotice/notices.js';

import { finishSummaryNoticeId, finishSummarySeverity, finishSummaryWarnings } from './summaryNotice.js';

describe('finishSummaryNoticeId', () => {
  it('uses the skip notice for the Shift+F workflow', () => {
    expect(finishSummaryNoticeId({ flow: 'keepSource', mode: 'cut' })).toBe(patchNoticeFinishSummarySkip);
    // A results window can forward Shift+F as a merge job: it is still the skip workflow.
    expect(finishSummaryNoticeId({ flow: 'keepSource', mode: 'merge' })).toBe(patchNoticeFinishSummarySkip);
  });

  it('uses the cut notice for a Shift+E job that ends with the cut results', () => {
    expect(finishSummaryNoticeId({ flow: 'finish', mode: 'cut' })).toBe(patchNoticeFinishSummaryCut);
  });

  it('uses the merge notice for a Shift+E job that ends with the merged result', () => {
    expect(finishSummaryNoticeId({ flow: 'finish', mode: 'merge' })).toBe(patchNoticeFinishSummaryMerge);
  });
});

describe('finishSummaryWarnings', () => {
  it('treats no-record as normal for a skipped source', () => {
    expect(finishSummaryWarnings({ flow: 'keepSource', warnings: ['no-record'] })).toStrictEqual([]);
  });

  it('keeps no-record for a Shift+E job (the cut results the user expected are missing)', () => {
    expect(finishSummaryWarnings({ flow: 'finish', warnings: ['no-record'] })).toStrictEqual(['no-record']);
  });

  it('keeps every other warning in both workflows', () => {
    expect(finishSummaryWarnings({ flow: 'keepSource', warnings: ['project-unreadable', 'merged-stale'] }))
      .toStrictEqual(['project-unreadable', 'merged-stale']);
    expect(finishSummaryWarnings({ flow: 'finish', warnings: ['work-dir-not-clearable'] }))
      .toStrictEqual(['work-dir-not-clearable']);
  });
});

describe('finishSummarySeverity', () => {
  it('is clean when nothing needs reporting', () => {
    expect(finishSummarySeverity({ flow: 'finish', warnings: [] })).toBe('clean');
    expect(finishSummarySeverity({ flow: 'keepSource', warnings: ['no-record'] })).toBe('clean');
  });

  it('is a warning when a warning is kept', () => {
    expect(finishSummarySeverity({ flow: 'keepSource', warnings: ['project-unreadable'] })).toBe('warning');
    expect(finishSummarySeverity({ flow: 'finish', warnings: ['no-record'] })).toBe('warning');
  });
});
