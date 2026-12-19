export type FusionDecision = {
  revision?: string;
  summary?: string;
  decision?: 'accepted' | 'rejected' | 'candidate_only' | 'preserved';
  rejection_reasons?: string[];
  proposal_asset?: string | null;
};

export function fusionCompletionPolicy(document: { regional_fusion?: FusionDecision }, cached: boolean,
  action: 'assemble' | 'use_candidate' = 'assemble') {
  const report = document.regional_fusion;
  if (action === 'use_candidate') {
    return { activate: report?.decision === 'candidate_only', message: 'Selected preserved surface.' };
  }
  if (!cached && report?.decision === 'preserved') {
    return { activate: true, message: report.revision?.startsWith('fusion-2.5')
      ? report.summary || 'Fusion 2.5 did not combine geometry. Source surface retained.' : 'Registered source preserved.' };
  }
  if (report?.decision === 'accepted') return { activate: true, message: '' };
  if (!cached && (report?.decision === 'rejected' || report?.decision === 'candidate_only')) {
    return { activate: true, message: 'Reconstruction incomplete; multi-view assembly was not applied. Original surface retained.' };
  }
  return { activate: false, message: `Assembly not applied. ${report?.rejection_reasons?.join('; ') || 'Result review is unavailable.'}` };
}
