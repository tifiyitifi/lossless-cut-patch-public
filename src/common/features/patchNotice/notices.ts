/**
Suppressible patch-mode notices (pure logic).

A notice is an informational message the app shows on its own, without the user asking for
anything (the "Export is done!" dialog after an export). In a batch run the same message
appears once per file, so the user can silence it for good.

Only the *noise* may be silenced: a notice that carries a warning is a signal that the output
might be wrong, so it is never silenced (see `shouldShowExportFinishedNotice`).

The ids are stable strings, so the silenced list in `patch-config.json` survives renames of the
code around it.
*/

/** Every notice the user can silence, in the order the settings list shows them. */
export const patchNoticeIds = ['exportFinished', 'finishSummaryCut', 'finishSummaryMerge', 'finishSummarySkip'] as const;

/** The id of a suppressible notice. */
export type PatchNoticeId = (typeof patchNoticeIds)[number];

/** The "Export is done!" dialog shown after a successful export. */
export const patchNoticeExportFinished = 'exportFinished' satisfies PatchNoticeId;

/**
The summary after a cut-only finish (`Shift+E`, "The job is finished").

A clean summary closes itself and its "do not show this again" box starts unticked: the summary is
shown by default, and only a deliberate tick silences it. The three finish summaries are silenced
independently.
*/
export const patchNoticeFinishSummaryCut = 'finishSummaryCut' satisfies PatchNoticeId;

/** The summary after a merge finish (`Shift+E` in the merged-result window). */
export const patchNoticeFinishSummaryMerge = 'finishSummaryMerge' satisfies PatchNoticeId;

/** The summary after a skipped source (`Shift+F`). */
export const patchNoticeFinishSummarySkip = 'finishSummarySkip' satisfies PatchNoticeId;

/** The three independently suppressible finish summaries. */
export type PatchFinishSummaryNoticeId = typeof patchNoticeFinishSummaryCut | typeof patchNoticeFinishSummaryMerge | typeof patchNoticeFinishSummarySkip;

/**
The id an older build stored for the one finish summary. It is no longer a valid notice id;
`migrateSuppressedNotices` expands it to the three current ones so a user who silenced the
summary keeps that choice.
*/
const legacyFinishSummaryNoticeId = 'finishSummary';

/** Is this notice silenced? */
export function isNoticeSuppressed(suppressed: readonly string[], id: PatchNoticeId) {
  return suppressed.includes(id);
}

/** Silence a notice. Idempotent, and it does not change the given list. */
export function suppressNotice(suppressed: readonly string[], id: PatchNoticeId): string[] {
  if (isNoticeSuppressed(suppressed, id)) return [...suppressed];
  return [...suppressed, id];
}

/** Un-silence a notice. Idempotent, and it does not change the given list. */
export function unsuppressNotice(suppressed: readonly string[], id: PatchNoticeId): string[] {
  return suppressed.filter((entry) => entry !== id);
}

/**
Should the export-finished notice be shown?

A warning (a HEVC quirk, a blocked overwrite, a name clash) can mean the output is wrong, so the
notice is never silenced: it shows every time until the problem is gone. Only the clean "it
worked" case can be silenced.
*/
export function shouldShowExportFinishedNotice({ suppressed, hasWarnings }: { suppressed: readonly string[], hasWarnings: boolean }) {
  if (hasWarnings) return true;
  return !isNoticeSuppressed(suppressed, patchNoticeExportFinished);
}

/**
Should this finish summary be shown?

A job that did not fully succeed (or that carries a warning) is always reported: the user has to
know which file was left behind. Only the clean "it worked" summary can be silenced - see
`patchNoticeFinishSummaryCut`. The caller decides what counts as a warning; the skip workflow's
`no-record` is normal (`finishSummaryWarnings` in `features/patchFinish`).
*/
export function shouldShowFinishSummaryNotice({ suppressed, noticeId, ok, hasWarnings }: { suppressed: readonly string[], noticeId: PatchFinishSummaryNoticeId, ok: boolean, hasWarnings: boolean }) {
  if (!ok || hasWarnings) return true;
  return !isNoticeSuppressed(suppressed, noticeId);
}

/**
Expand the single `finishSummary` id an older build stored into the three current ids.

The renderer passes unknown strings through unchanged, so a stale id must be replaced where the
config is read - otherwise a user who silenced the summary would start seeing it again after the
split. Other ids (and ids this build does not know yet) are kept as they are.
*/
export function migrateSuppressedNotices(suppressed: unknown): { ids: string[]; changed: boolean } {
  if (!Array.isArray(suppressed)) return { ids: [], changed: false };
  const ids = suppressed.filter((entry): entry is string => typeof entry === 'string');
  const expanded = ids.flatMap((id) => (id === legacyFinishSummaryNoticeId
    ? [patchNoticeFinishSummaryCut, patchNoticeFinishSummaryMerge, patchNoticeFinishSummarySkip]
    : [id]));
  const unique = [...new Set(expanded)];
  const changed = unique.length !== ids.length || unique.some((id, index) => id !== ids[index]);
  return { ids: unique, changed };
}
