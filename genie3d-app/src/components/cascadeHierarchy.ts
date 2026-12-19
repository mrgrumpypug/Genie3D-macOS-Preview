/**
 * Code-enforced Cascade Hierarchy rule for nested popup / menu chains.
 *
 * Invariant (prefix-only contiguity):
 * Given an ordered hierarchy `[L_0, L_1, ..., L_{k-1}]` (for example
 * `['model', 'instructions', 'view']`), the open panels MUST always form a
 * contiguous prefix `[L_0, ..., L_{d-1}]` of length `d` (`0 <= d <= k`):
 *   1. No panel at depth `i > 0` may open unless its direct parent `L_{i-1}`
 *      is already open (`d >= i`).
 *   2. Opening panel `L_i` atomically closes every descendant `L_j` (`j > i`)
 *      so the new active depth is `i + 1`.
 *   3. Closing or trimming from `L_i` atomically closes the entire suffix
 *      `[L_i, ..., L_{k-1}]` so the new active depth is `min(d, i)`.
 *   4. Stepping back removes only the deepest open panel (`d - 1`).
 *   5. Every structural transition increments a monotonic `generation` so
 *      delayed async work or out-of-order native IPC cannot resurrect a closed
 *      branch or leave an orphan descendant visible.
 *
 * Because the active path is stored as a contiguous `entries` array indexed
 * from root (`0`), non-contiguous states (such as `Model` + `View` without
 * `Instructions`) are unrepresentable by construction.
 */

export const CASCADE_HIERARCHY_RULE = 'contiguous-prefix-whole-branch-invalidation-v1' as const;

export interface CascadeEntry<P extends string, T> {
  readonly panel: P;
  readonly value: T;
}

export interface CascadeState<P extends string, T> {
  readonly order: readonly P[];
  /** Contiguous prefix of open levels: `entries[i].panel === order[i]`. */
  readonly entries: readonly CascadeEntry<P, T>[];
  /** Monotonic structural generation incremented whenever `entries` changes. */
  readonly generation: number;
}

export interface CascadeTransition<P extends string, T> {
  readonly state: CascadeState<P, T>;
  readonly changed: boolean;
  /** Lowest panel removed by this transition (its entire suffix was closed). */
  readonly hiddenFrom: P | null;
  /** Exact panels removed by this transition, in parent-to-child order. */
  readonly removed: readonly P[];
}

export function assertCascadeHierarchyInvariant<P extends string, T>(
  state: CascadeState<P, T>,
): void {
  if (state.entries.length > state.order.length) {
    throw new Error(
      `Cascade hierarchy violation: depth ${state.entries.length} exceeds order length ${state.order.length}`,
    );
  }
  for (let i = 0; i < state.entries.length; i += 1) {
    if (state.entries[i].panel !== state.order[i]) {
      throw new Error(
        `Cascade hierarchy violation: expected "${state.order[i]}" at depth ${i}, got "${state.entries[i].panel}"`,
      );
    }
  }
}

export function createCascadeState<P extends string, T>(
  order: readonly P[],
  rootValue?: T,
): CascadeState<P, T> {
  if (order.length === 0) {
    throw new Error('Cascade hierarchy order must contain at least one level');
  }
  const entries: CascadeEntry<P, T>[] =
    rootValue !== undefined ? [{ panel: order[0], value: rootValue }] : [];
  const state: CascadeState<P, T> = { order, entries, generation: rootValue !== undefined ? 1 : 0 };
  assertCascadeHierarchyInvariant(state);
  return state;
}

export function getCascadeDepth<P extends string, T>(state: CascadeState<P, T>): number {
  return state.entries.length;
}

export function getCascadePanelValue<P extends string, T>(
  state: CascadeState<P, T>,
  panel: P,
): T | undefined {
  const index = state.order.indexOf(panel);
  if (index < 0 || index >= state.entries.length) return undefined;
  return state.entries[index].value;
}

export function isCascadePanelOpen<P extends string, T>(
  state: CascadeState<P, T>,
  panel: P,
): boolean {
  const index = state.order.indexOf(panel);
  return index >= 0 && index < state.entries.length;
}

export function getDeepestCascadePanel<P extends string, T>(
  state: CascadeState<P, T>,
): P | null {
  return state.entries.length > 0 ? state.entries[state.entries.length - 1].panel : null;
}

export function getCascadeParent<P extends string>(
  order: readonly P[],
  panel: P,
): P | null {
  const index = order.indexOf(panel);
  return index > 0 ? order[index - 1] : null;
}

export function getCascadeSuffix<P extends string>(
  order: readonly P[],
  panel: P,
): readonly P[] {
  const index = order.indexOf(panel);
  return index >= 0 ? order.slice(index) : [];
}

/**
 * Opens `panel` with `value` ONLY if its direct parent is already open (or it
 * is the root level `order[0]`). Atomically closes any descendants deeper than
 * `panel` so reopening a parent can never orphan a child.
 */
export function openCascadePanel<P extends string, T>(
  state: CascadeState<P, T>,
  panel: P,
  value: T,
  equals?: (previous: T, next: T) => boolean,
): CascadeTransition<P, T> {
  assertCascadeHierarchyInvariant(state);
  const index = state.order.indexOf(panel);
  // Rule 1: a panel cannot open if its direct parent is not currently open.
  if (index < 0 || index > state.entries.length) {
    return { state, changed: false, hiddenFrom: null, removed: [] };
  }

  const removedEntries = state.entries.slice(index + 1);
  const removed = removedEntries.map(entry => entry.panel);
  const hiddenFrom = removed.length > 0 ? removed[0] : null;

  const existing = state.entries[index];
  const sameValue =
    existing !== undefined && (equals ? equals(existing.value, value) : existing.value === value);

  if (sameValue && removed.length === 0) {
    return { state, changed: false, hiddenFrom: null, removed: [] };
  }

  const nextEntries: CascadeEntry<P, T>[] = [
    ...state.entries.slice(0, index),
    { panel, value },
  ];
  const next: CascadeState<P, T> = {
    order: state.order,
    entries: nextEntries,
    generation: state.generation + 1,
  };
  assertCascadeHierarchyInvariant(next);
  return { state: next, changed: true, hiddenFrom, removed };
}

/**
 * Closes `panel` and its entire descendant branch `[panel, ...]`.
 */
export function closeCascadeFrom<P extends string, T>(
  state: CascadeState<P, T>,
  panel: P,
): CascadeTransition<P, T> {
  assertCascadeHierarchyInvariant(state);
  const index = state.order.indexOf(panel);
  if (index < 0 || index >= state.entries.length) {
    return { state, changed: false, hiddenFrom: null, removed: [] };
  }

  const removed = state.entries.slice(index).map(entry => entry.panel);
  const next: CascadeState<P, T> = {
    order: state.order,
    entries: state.entries.slice(0, index),
    generation: state.generation + 1,
  };
  assertCascadeHierarchyInvariant(next);
  return { state: next, changed: true, hiddenFrom: removed[0] ?? null, removed };
}

/**
 * Steps back one level by closing the deepest open panel.
 */
export function stepCascadeBack<P extends string, T>(
  state: CascadeState<P, T>,
): CascadeTransition<P, T> {
  const deepest = getDeepestCascadePanel(state);
  if (!deepest) {
    return { state, changed: false, hiddenFrom: null, removed: [] };
  }
  return closeCascadeFrom(state, deepest);
}

/**
 * Collapses all descendants while keeping the root panel open (if present).
 */
export function collapseCascadeToRoot<P extends string, T>(
  state: CascadeState<P, T>,
): CascadeTransition<P, T> {
  if (state.order.length < 2) {
    return { state, changed: false, hiddenFrom: null, removed: [] };
  }
  return closeCascadeFrom(state, state.order[1]);
}
