import type { TFunction } from 'i18next';

import type { PatchFinishWarning } from '../../../../common/features/patchFinish';

/**
The user-visible text of a finish warning (fork-owned).

The finish dialog shows the warnings before the job, and the completion summary shows them again
when the job carries one (a summary with a warning is never silenced). Both read the same table so
they cannot describe one warning in two ways.
*/
export function getFinishWarningText(t: TFunction, warning: PatchFinishWarning) {
  switch (warning) {
    case 'no-record': {
      return t('The app does not track the results of this video, so only the source video can be moved.');
    }
    case 'source-missing': {
      return t('The source video is no longer on disk.');
    }
    case 'source-unreadable': {
      return t('The source video could not be read. Check that it is not locked by another app.');
    }
    case 'source-inside-work-area': {
      return t('The source video is inside a work directory, so it is probably already finished. Open the folder and handle the files there.');
    }
    case 'merged-missing': {
      return t('The merged result is no longer on disk.');
    }
    case 'merged-unreadable': {
      return t('The merged result could not be read. Check that it is not locked by another app.');
    }
    case 'merged-stale': {
      return t('The merged result does not contain the current cut results, so the cut results cannot be deleted.');
    }
    case 'clips-outside-work-area': {
      return t('Some results are outside this work area. They are not touched.');
    }
    case 'clips-unreadable': {
      return t('Some cut results could not be read, so they are left out of this job.');
    }
    case 'clips-missing': {
      return t('Some cut results tracked by the export manifest are no longer at their recorded path, so they are left out of this job.');
    }
    case 'merged-outside-work-area': {
      return t('The merged result is outside this work area, so it cannot be deleted here.');
    }
    case 'project-move-failed': {
      return t('The project file could not be moved.');
    }
    case 'project-unreadable': {
      return t('The project file exists but could not be read, so it is left where it is.');
    }
    case 'work-dir-unreadable': {
      return t('The work directory could not be read, so it cannot be cleaned automatically.');
    }
    case 'work-dir-not-clearable': {
      return t('The work folder was left in place because it still contains files or folders that are not part of the work area.');
    }
    case 'work-dir-trash-failed': {
      return t('The empty work folder could not be moved to the recycle bin, so it was left in place.');
    }
    default: {
      return warning;
    }
  }
}
