// eslint-disable-next-line import-js/no-extraneous-dependencies
import { describe, expect, it } from 'vitest';

import {
  isNoticeSuppressed, migrateSuppressedNotices, patchNoticeExportFinished, patchNoticeFinishSummaryCut, patchNoticeFinishSummaryMerge, patchNoticeFinishSummarySkip,
  patchNoticeIds, shouldShowExportFinishedNotice, shouldShowFinishSummaryNotice, suppressNotice, unsuppressNotice,
} from './notices.js';

const finishSummaryIds = [patchNoticeFinishSummaryCut, patchNoticeFinishSummaryMerge, patchNoticeFinishSummarySkip] as const;

describe('the notice registry', () => {
  it('has unique ids', () => {
    expect(new Set(patchNoticeIds).size).toBe(patchNoticeIds.length);
  });

  it('lists the export-finished notice', () => {
    expect(patchNoticeIds).toContain(patchNoticeExportFinished);
  });

  it('lists the three finish summaries', () => {
    for (const id of finishSummaryIds) expect(patchNoticeIds).toContain(id);
  });
});

describe('isNoticeSuppressed', () => {
  it('is false for a notice that was never silenced', () => {
    expect(isNoticeSuppressed([], patchNoticeExportFinished)).toBe(false);
  });

  it('is true once the notice is in the list', () => {
    expect(isNoticeSuppressed([patchNoticeExportFinished], patchNoticeExportFinished)).toBe(true);
  });
});

describe('suppressNotice', () => {
  it('silences a notice', () => {
    expect(suppressNotice([], patchNoticeExportFinished)).toStrictEqual([patchNoticeExportFinished]);
  });

  it('does not add the same id twice', () => {
    expect(suppressNotice([patchNoticeExportFinished], patchNoticeExportFinished)).toStrictEqual([patchNoticeExportFinished]);
  });

  it('keeps the other notices', () => {
    expect(suppressNotice(['other'], patchNoticeExportFinished)).toStrictEqual(['other', patchNoticeExportFinished]);
  });

  it('does not change the given list', () => {
    const list: string[] = [];
    suppressNotice(list, patchNoticeExportFinished);
    expect(list).toStrictEqual([]);
  });
});

describe('unsuppressNotice', () => {
  it('restores a notice', () => {
    expect(unsuppressNotice([patchNoticeExportFinished], patchNoticeExportFinished)).toStrictEqual([]);
  });

  it('keeps the other notices', () => {
    expect(unsuppressNotice([patchNoticeExportFinished, 'other'], patchNoticeExportFinished)).toStrictEqual(['other']);
  });

  it('does nothing for a notice that was never silenced', () => {
    expect(unsuppressNotice(['other'], patchNoticeExportFinished)).toStrictEqual(['other']);
  });
});

describe('shouldShowExportFinishedNotice', () => {
  it('shows the notice the first time', () => {
    expect(shouldShowExportFinishedNotice({ suppressed: [], hasWarnings: false })).toBe(true);
  });

  it('hides the notice once it is silenced', () => {
    expect(shouldShowExportFinishedNotice({ suppressed: [patchNoticeExportFinished], hasWarnings: false })).toBe(false);
  });

  it('always shows the notice when there is a warning', () => {
    expect(shouldShowExportFinishedNotice({ suppressed: [patchNoticeExportFinished], hasWarnings: true })).toBe(true);
  });
});

describe('shouldShowFinishSummaryNotice', () => {
  for (const noticeId of finishSummaryIds) {
    it(`shows the ${noticeId} summary the first time`, () => {
      expect(shouldShowFinishSummaryNotice({ suppressed: [], noticeId, ok: true, hasWarnings: false })).toBe(true);
    });

    it(`hides the ${noticeId} summary once it is silenced`, () => {
      expect(shouldShowFinishSummaryNotice({ suppressed: [noticeId], noticeId, ok: true, hasWarnings: false })).toBe(false);
    });

    it(`always reports a job that only partly finished (${noticeId})`, () => {
      expect(shouldShowFinishSummaryNotice({ suppressed: [noticeId], noticeId, ok: false, hasWarnings: false })).toBe(true);
    });

    it(`always reports a job with a warning (${noticeId})`, () => {
      expect(shouldShowFinishSummaryNotice({ suppressed: [noticeId], noticeId, ok: true, hasWarnings: true })).toBe(true);
    });
  }

  it('keeps the three summaries apart', () => {
    expect(shouldShowFinishSummaryNotice({ suppressed: [patchNoticeFinishSummaryCut], noticeId: patchNoticeFinishSummaryMerge, ok: true, hasWarnings: false })).toBe(true);
    expect(shouldShowFinishSummaryNotice({ suppressed: [patchNoticeFinishSummaryMerge], noticeId: patchNoticeFinishSummarySkip, ok: true, hasWarnings: false })).toBe(true);
    expect(shouldShowFinishSummaryNotice({ suppressed: [patchNoticeFinishSummarySkip], noticeId: patchNoticeFinishSummaryCut, ok: true, hasWarnings: false })).toBe(true);
  });

  it('keeps the finish summaries apart from the export notice', () => {
    expect(shouldShowFinishSummaryNotice({ suppressed: [patchNoticeExportFinished], noticeId: patchNoticeFinishSummaryCut, ok: true, hasWarnings: false })).toBe(true);
  });
});

describe('migrateSuppressedNotices', () => {
  it('expands the old single id into the three current ones', () => {
    expect(migrateSuppressedNotices(['finishSummary'])).toStrictEqual({ ids: [...finishSummaryIds], changed: true });
  });

  it('keeps the other notices', () => {
    expect(migrateSuppressedNotices(['exportFinished', 'finishSummary', 'other']))
      .toStrictEqual({ ids: ['exportFinished', ...finishSummaryIds, 'other'], changed: true });
  });

  it('does not add an id that is already there', () => {
    expect(migrateSuppressedNotices(['finishSummary', patchNoticeFinishSummaryCut]))
      .toStrictEqual({ ids: [...finishSummaryIds], changed: true });
  });

  it('leaves a list without the old id alone', () => {
    const list = [patchNoticeFinishSummarySkip, 'other'];
    expect(migrateSuppressedNotices(list)).toStrictEqual({ ids: list, changed: false });
  });

  it('ignores a value that is not a list', () => {
    expect(migrateSuppressedNotices(undefined)).toStrictEqual({ ids: [], changed: false });
    expect(migrateSuppressedNotices('finishSummary')).toStrictEqual({ ids: [], changed: false });
  });

  it('drops entries that are not strings', () => {
    expect(migrateSuppressedNotices(['exportFinished', 1, null]).ids).toStrictEqual(['exportFinished']);
  });
});
