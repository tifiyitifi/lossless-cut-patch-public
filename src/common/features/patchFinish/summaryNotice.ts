import type { PatchFinishSummaryNoticeId } from '../patchNotice/notices.js';
import { patchNoticeFinishSummaryCut, patchNoticeFinishSummaryMerge, patchNoticeFinishSummarySkip } from '../patchNotice/notices.js';

import type { PatchFinishFlow } from './flow.js';
import type { PatchFinishWarning } from './preview.js';

/**
Which finish summary a job belongs to (fork-owned, pure).

The finish dialog is one component for two workflows and two modes, but the summary is a
different notice for each of the three kinds of job: ending with the cut results, ending with the
merged result, and skipping the source. The user silences them one by one, so the dialog and the
summary shown after the job must pick the same id.

The workflow decides first: `Shift+F` is the skip job even when a results window forwards it as a
merge job or the user changes the source destination in the dialog. A `Shift+E` job is split by
what it ends with - the window the key was pressed in resolves that (`resolveFinishWindowMode`).
*/
export function finishSummaryNoticeId({ flow, mode }: { flow: PatchFinishFlow; mode: 'merge' | 'cut' }): PatchFinishSummaryNoticeId {
  if (flow === 'keepSource') return patchNoticeFinishSummarySkip;
  return mode === 'merge' ? patchNoticeFinishSummaryMerge : patchNoticeFinishSummaryCut;
}

/**
The warnings that make a finish summary a report the user must see.

`Shift+F` skips the video without cutting it: a source the manifest does not track has no results to
lose, which is exactly what the workflow expects, so `no-record` is not a warning there. Every other
warning stays: the summary may be silenced only for a clean job, while a warning is always reported.
*/
export function finishSummaryWarnings({ flow, warnings }: { flow: PatchFinishFlow; warnings: readonly PatchFinishWarning[] }): PatchFinishWarning[] {
  return warnings.filter((warning) => flow !== 'keepSource' || warning !== 'no-record');
}

/** Is this job's summary clean (may be silenced), or does it carry a warning (always shown)? */
export type PatchFinishSummarySeverity = 'clean' | 'warning';

export function finishSummarySeverity(params: { flow: PatchFinishFlow; warnings: readonly PatchFinishWarning[] }): PatchFinishSummarySeverity {
  return finishSummaryWarnings(params).length > 0 ? 'warning' : 'clean';
}
