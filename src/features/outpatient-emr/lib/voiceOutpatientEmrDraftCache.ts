import type { OutpatientEmrAnalysisRequest, OutpatientEmrTemplateField, VoiceOutpatientEmrTemplateIdentity } from '../types';

export type ReviewedVoiceSections = Record<string, {
  chapterId?: string;
  fieldEditOnly?: boolean;
  supplement?: boolean;
  snapshotId?: string;
  policyRevision?: number;
  ruleSetVersion?: string;
  text: string;
  values?: Record<string, string | null>;
  /** An existing exam description the doctor was editing, including when a pending mapping temporarily unbinds it. */
  previousExamDetailId?: string;
  error?: string;
}>;

/** Stored inside the existing patient- and visit-scoped voice editor snapshot. */
export interface VoiceOutpatientEmrReviewSnapshot extends VoiceOutpatientEmrTemplateIdentity {
  chapters: ReviewedVoiceSections[string][];
  fieldEdits: Record<string, string>;
}

/** Model output before the current request's structured values and doctor edits are applied. */
export interface CompletedOutpatientEmrGeneration {
  request: OutpatientEmrAnalysisRequest;
  templateHash: string;
  snapshotId: string;
  policyRevision: number;
  ruleSetVersion: string;
  fieldValues: Record<string, string | null>;
}

// Bounded to one exact request. Keep this module free of browser/service imports
// so the session workflow can invalidate a collapsed draft without loading AI I/O.
export const voiceOutpatientEmrDraftCache: {
  draft: {
    request: OutpatientEmrAnalysisRequest;
    chronicRefillRound?: string;
    values: Record<string, string>;
    fields: OutpatientEmrTemplateField[];
    reviewedSections: ReviewedVoiceSections;
    generation?: CompletedOutpatientEmrGeneration;
    initialDraftKey: string;
  } | null;
  epoch: number;
} = { draft: null, epoch: 0 };

export function clearVoiceOutpatientEmrRecordDraftCache(): void {
  voiceOutpatientEmrDraftCache.draft = null;
  voiceOutpatientEmrDraftCache.epoch += 1;
}
