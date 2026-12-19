/** Project stages only. Editing history and artifact-version selection are separate. */
export type ProjectStage = 'composer' | 'image' | 'photos' | 'model' | 'cutter' | 'cutter-preview' | 'batch-review' | 'batch-queue';
export interface StageContext {
  kind: 'single' | 'multi' | 'cutter' | 'batch';
  current: ProjectStage;
  preparation: boolean;
  result: boolean;
  review: boolean;
  queue: boolean;
  sideView?: boolean;
  owner?: ProjectStage;
  blocked?: string;
}
export function stageDestinations(context: StageContext): { back: ProjectStage | null; forward: ProjectStage | null } {
  if (context.blocked) return { back: null, forward: null };
  if (context.sideView) return { back: context.owner ?? context.current, forward: null };
  // Home starts a project. Back stays within that project once an editor
  // opens. An unsubmitted batch is still a draft with editable Home inputs.
  const draft = context.kind === 'batch' && context.current === 'batch-review' && !context.queue;
  const stages: ProjectStage[] = context.current === 'composer' || draft ? ['composer'] : [];
  if (context.kind === 'cutter') {
    if (context.preparation) stages.push('cutter');
    if (context.result) stages.push('cutter-preview');
  } else if (context.kind === 'batch') {
    if (context.review) stages.push('batch-review');
    if (context.queue) stages.push('batch-queue');
  } else {
    if (context.preparation) stages.push(context.kind === 'multi' ? 'photos' : 'image');
    if (context.result) stages.push('model');
  }
  // A view can become invalid while it is open (for example after editing an
  // outline). Back still leaves that view; Forward never fabricates its result.
  const index = stages.indexOf(context.current);
  if (index < 0) return { back: stages.at(-1) ?? null, forward: null };
  return { back: stages[index - 1] ?? null, forward: stages[index + 1] ?? null };
}
