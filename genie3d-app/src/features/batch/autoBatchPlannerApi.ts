import { batchRequest } from './batchApi';
import { validateVariationPlan, type VariationPlan } from './autoBatchPlan';

export async function requestVariationPlan(source: string, count: number, seed: number, signal: AbortSignal) {
  const plan = await batchRequest<VariationPlan>('/prompt-planner/plan', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: source, count, seed }), signal,
  });
  validateVariationPlan(plan);
  return plan;
}
