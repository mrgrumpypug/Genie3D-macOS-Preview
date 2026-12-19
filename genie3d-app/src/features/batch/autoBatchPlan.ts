export interface VariationDimension { id: string; label: string; choices: string[] }
export interface VariationPlan { scope: 'variants' | 'collection'; basePrompt: string; requirements: string[]; dimensions: VariationDimension[] }
export interface AutoPromptRow { id: string; prompt: string; selections: number[] | null; locked: boolean }
export interface AutoBatchDraft {
  source: string; count: number; seed: number; plan: VariationPlan | null;
  rows: AutoPromptRow[]; choices: Record<string, number | null>;
}
export const newVariationSeed = () => crypto.getRandomValues(new Uint32Array(1))[0] & 0x7fffffff;
export const createAutoBatchDraft = (source: string, count: number): AutoBatchDraft => ({
  source, count, seed: newVariationSeed(), plan: null, rows: [], choices: {},
});

const BARE_COLORS = new Set([
  'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'violet', 'indigo', 'pink',
  'brown', 'black', 'white', 'gray', 'grey', 'gold', 'golden', 'silver', 'bronze',
  'copper', 'beige', 'tan', 'cream', 'ivory', 'teal', 'cyan', 'turquoise', 'magenta',
  'crimson', 'scarlet', 'maroon', 'navy', 'olive', 'coral', 'amber', 'mint',
  'lavender', 'lilac', 'peach', 'plum', 'burgundy', 'charcoal', 'ochre', 'terracotta',
  'khaki', 'rust', 'jade', 'emerald', 'ruby', 'sapphire', 'cobalt', 'aqua', 'lime',
  'mustard', 'taupe', 'slate', 'mauve', 'fuchsia', 'salmon', 'mahogany', 'chestnut',
]);

const COLOR_MODIFIERS = new Set([
  'light', 'dark', 'bright', 'pale', 'deep', 'pastel', 'vivid', 'soft', 'muted',
  'warm', 'cool', 'rich', 'vibrant', 'dull', 'dusty', 'neon', 'metallic', 'matte',
  'glossy', 'shiny', 'satin', 'burnt', 'forest', 'sky', 'royal', 'baby', 'hot',
  'faded', 'earthy', 'solid', 'pure',
]);

const COLOR_META_WORDS = new Set([
  'color', 'colour', 'colors', 'colours', 'palette', 'hue', 'tone', 'shade', 'tint',
  'scheme', 'main', 'primary', 'secondary', 'overall', 'base', 'accent', 'accents',
  'theme', 'variation', 'variations', 'style', 'option', 'options',
]);

function cleanFragment(value: string): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  const stripped = collapsed.replace(/[\s.,;:\-—]+$/u, '').trim();
  return stripped || collapsed;
}

function normKey(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function normChoiceKey(value: string): string {
  return normKey(value).replace(/^(?:a|an|the)\s+/u, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsPhrase(haystack: string, needle: string): boolean {
  const normNeedle = normKey(needle);
  if (!normNeedle) return true;
  const normHaystack = normKey(haystack);
  if (!normHaystack) return false;
  return ` ${normHaystack} `.includes(` ${normNeedle} `);
}

function dedupeBaseClauses(value: string): string {
  const cleaned = cleanFragment(value);
  const parts = cleaned.split(/[.;,]+(?:\s+|$)/).map(part => part.trim()).filter(Boolean);
  if (parts.length <= 1) return cleaned;
  const kept: string[] = [];
  for (const part of parts) {
    const frag = cleanFragment(part);
    if (!frag || kept.some(prev => containsPhrase(prev, frag))) continue;
    kept.push(frag);
  }
  return kept.length ? kept.join(', ') : cleaned;
}

function stripBasePrefix(choice: string, base: string): string {
  if (!base) return choice;
  const stripped = choice.replace(new RegExp(`^${escapeRegExp(base)}\\s*[,.;:\\-—]+\\s*`, 'iu'), '').trim();
  return stripped ? cleanFragment(stripped) : choice;
}

function isBareColor(choice: string): boolean {
  const tokens = normKey(choice).split(/\s+/).filter(Boolean);
  if (tokens.length === 1) return BARE_COLORS.has(tokens[0]);
  if (tokens.length === 2) return (COLOR_MODIFIERS.has(tokens[0]) || BARE_COLORS.has(tokens[0])) && BARE_COLORS.has(tokens[1]);
  return false;
}

function extractColorTarget(label: string): string {
  const words = cleanFragment(label).split(/[\s/\-_]+/).filter(Boolean);
  return words.filter(word => !COLOR_META_WORDS.has(word.toLocaleLowerCase())).map(word => word.toLocaleLowerCase()).join(' ');
}

export function composeVariationPrompt(plan: VariationPlan, selections: number[]): string {
  const cleanBase = dedupeBaseClauses(plan.basePrompt);
  const retainedRequirements: string[] = [];
  const seenParts: string[] = [cleanBase];
  for (const rawReq of plan.requirements) {
    const req = cleanFragment(rawReq);
    if (!req || seenParts.some(part => containsPhrase(part, req))) continue;
    retainedRequirements.push(req);
    seenParts.push(req);
  }
  const headParts = [cleanBase, ...retainedRequirements];
  const head = plan.scope === 'collection'
    ? `One individual asset belonging to: ${headParts.join(', ')}`
    : headParts.join(', ');

  const details: string[] = [];
  plan.dimensions.forEach((dim, index) => {
    let choice = stripBasePrefix(cleanFragment(dim.choices[selections[index]]), cleanBase);
    if (isBareColor(choice)) {
      const target = extractColorTarget(dim.label);
      choice = target ? `${choice} ${target}` : `${choice} accents`;
    }
    if (!choice || seenParts.some(part => containsPhrase(part, choice))) return;
    details.push(choice);
    seenParts.push(choice);
  });
  return details.length > 0 ? `${head} — ${details.join(', ')}` : head;
}

export function validateVariationPlan(plan: VariationPlan) {
  if (!plan || !['variants', 'collection'].includes(plan.scope) || typeof plan.basePrompt !== 'string' || !plan.basePrompt.trim() || !Array.isArray(plan.requirements)
    || plan.requirements.some(value => typeof value !== 'string') || !Array.isArray(plan.dimensions)
    || plan.dimensions.length < 3 || plan.dimensions.length > 6
    || plan.dimensions.some(dim => !dim.id || !dim.label || !Array.isArray(dim.choices) || dim.choices.length < 3 || dim.choices.length > 8
      || dim.choices.some(value => typeof value !== 'string' || !value.trim())
      || new Set(dim.choices.map(normChoiceKey)).size !== dim.choices.length)
    || new Set(plan.dimensions.map(dim => dim.id)).size !== plan.dimensions.length) throw new Error('The local planner returned an invalid variation plan. Retry planning.');
}

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state += 0x6D2B79F5;
    let value = Math.imul(state ^ state >>> 15, 1 | state);
    value ^= value + Math.imul(value ^ value >>> 7, 61 | value);
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
  };
}

function shuffleCopy<T>(items: T[], rng: () => number): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function feistelMix(value: number, key: number): number {
  let h = (value ^ key) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Cycle-walking Feistel bijection over [0, capacity): O(1) space, zero mixed-radix lockstep. */
function createFeistelPermutation(capacity: number, rng: () => number): (index: number) => number {
  if (capacity <= 1) return () => 0;
  if (capacity === 2) {
    const flip = rng() < 0.5 ? 0 : 1;
    return index => index ^ flip;
  }
  const bits = Math.ceil(Math.log2(capacity));
  const leftBits = Math.floor(bits / 2);
  const rightBits = bits - leftBits;
  const leftMask = (1 << leftBits) - 1;
  const rightMask = (1 << rightBits) - 1;
  const keys = Array.from({ length: 6 }, () => Math.floor(rng() * 0x100000000) >>> 0);
  return (index: number) => {
    let x = index;
    do {
      let left = (x >>> rightBits) & leftMask;
      let right = x & rightMask;
      left ^= feistelMix(right, keys[0]) & leftMask;
      right ^= feistelMix(left, keys[1]) & rightMask;
      left ^= feistelMix(right, keys[2]) & leftMask;
      right ^= feistelMix(left, keys[3]) & rightMask;
      left ^= feistelMix(right, keys[4]) & leftMask;
      right ^= feistelMix(left, keys[5]) & rightMask;
      x = (left << rightBits) | right;
    } while (x >= capacity);
    return x;
  };
}

function decodeCode(code: number, shuffledAvailable: number[][]): number[] {
  let rest = code;
  return shuffledAvailable.map(values => {
    const value = values[rest % values.length];
    rest = Math.floor(rest / values.length);
    return value;
  });
}

function addReferenceStats(
  selections: number[],
  activeDims: number[],
  dimCounts: Map<number, number>[],
  pairCounts: Map<string, number>,
) {
  for (const d of activeDims) {
    dimCounts[d].set(selections[d], (dimCounts[d].get(selections[d]) ?? 0) + 1);
  }
  for (let i = 0; i < activeDims.length; i++) {
    const d1 = activeDims[i];
    for (let j = i + 1; j < activeDims.length; j++) {
      const d2 = activeDims[j];
      const key = `${d1}:${selections[d1]}|${d2}:${selections[d2]}`;
      pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
    }
  }
}

/** A seeded permutation visits distinct combinations with max-min diversity for interactive batches. */
export function sampleVariations(plan: VariationPlan, count: number, seed: number,
  choices: AutoBatchDraft['choices'] = {}, previous: AutoPromptRow[] = [], exclude: AutoPromptRow[] = []): AutoPromptRow[] {
  validateVariationPlan(plan);
  if (!Number.isInteger(count) || count < 1 || count > 10000) throw new Error('Use 1–10,000 prompts.');
  const available = plan.dimensions.map(dim => {
    const fixed = choices[dim.id];
    if (fixed !== undefined && fixed !== null && (!Number.isInteger(fixed) || fixed < 0 || fixed >= dim.choices.length)) throw new Error('Choose a valid variation option.');
    return fixed === undefined || fixed === null ? dim.choices.map((_, index) => index) : [fixed];
  });
  const capacity = available.reduce((size, values) => size * values.length, 1);
  const retained = previous.slice(0, count);
  const lockedRows = retained.filter(row => row.locked);
  const needed = count - lockedRows.length;
  const used = new Set([...lockedRows, ...exclude].filter(row => row.selections).map(row => row.selections!.join(',')));
  const rng = random(seed);
  const shuffledAvailable = available.map(values => shuffleCopy(values, rng));
  const permute = createFeistelPermutation(capacity, rng);
  const generated: { prompt: string; selections: number[] }[] = [];

  if (needed > 0 && needed <= 64) {
    const activeDims = available.map((values, index) => values.length > 1 ? index : -1).filter(index => index >= 0);
    const dimCounts = available.map(() => new Map<number, number>());
    const pairCounts = new Map<string, number>();
    const references: number[][] = [];
    for (const row of [...lockedRows, ...exclude]) {
      if (row.selections && row.selections.length === plan.dimensions.length) {
        references.push(row.selections);
        addReferenceStats(row.selections, activeDims, dimCounts, pairCounts);
      }
    }

    let feistelCursor = 0;
    const deferredFeistel: number[][] = [];
    const POOL_SIZE = 128;

    for (let step = 0; step < needed; step++) {
      const pool: { selections: number[]; key: string; fromDeferredIndex: number }[] = [];
      const poolKeys = new Set<string>();

      // 1) Stratified least-used candidates break lockstep correlation across equal-size dimensions.
      if (activeDims.length > 0) {
        const stratifiedBudget = Math.min(96, capacity);
        for (let attempt = 0; attempt < stratifiedBudget && pool.length < 96; attempt++) {
          const selections = shuffledAvailable.map((values, dimIndex) => {
            if (values.length === 1) return values[0];
            let minCount = Infinity;
            for (const value of values) {
              const seen = dimCounts[dimIndex].get(value) ?? 0;
              if (seen < minCount) minCount = seen;
            }
            const threshold = attempt < 72 ? minCount : minCount + 1;
            const preferred = values.filter(value => (dimCounts[dimIndex].get(value) ?? 0) <= threshold);
            const bucket = preferred.length ? preferred : values;
            return bucket[Math.floor(rng() * bucket.length)];
          });
          const key = selections.join(',');
          if (used.has(key) || poolKeys.has(key)) continue;
          poolKeys.add(key);
          pool.push({ selections, key, fromDeferredIndex: -1 });
        }
      }

      // 2) Pull previously deferred Feistel candidates so exact exhaustion never skips a valid combo.
      for (let i = 0; i < deferredFeistel.length && pool.length < POOL_SIZE; i++) {
        const selections = deferredFeistel[i];
        const key = selections.join(',');
        if (used.has(key) || poolKeys.has(key)) continue;
        poolKeys.add(key);
        pool.push({ selections, key, fromDeferredIndex: i });
      }

      // 3) Top up from the bijective Feistel stream.
      const newlyPulled: number[][] = [];
      while (feistelCursor < capacity && pool.length < POOL_SIZE) {
        const code = permute(feistelCursor++);
        const selections = decodeCode(code, shuffledAvailable);
        const key = selections.join(',');
        if (used.has(key) || poolKeys.has(key)) continue;
        poolKeys.add(key);
        newlyPulled.push(selections);
        pool.push({ selections, key, fromDeferredIndex: -2 });
      }

      if (pool.length === 0) break;

      let best = pool[0];
      let bestScore = { minHamming: -1, pairOverlap: Infinity, dimUsage: Infinity, totalHamming: -1, tie: -1 };
      for (const candidate of pool) {
        let minHamming = activeDims.length;
        let totalHamming = 0;
        if (references.length > 0) {
          for (const ref of references) {
            let hamming = 0;
            for (const d of activeDims) {
              if (candidate.selections[d] !== ref[d]) hamming++;
            }
            if (hamming < minHamming) minHamming = hamming;
            totalHamming += hamming;
          }
        }
        let pairOverlap = 0;
        for (let i = 0; i < activeDims.length; i++) {
          const d1 = activeDims[i];
          for (let j = i + 1; j < activeDims.length; j++) {
            const d2 = activeDims[j];
            pairOverlap += pairCounts.get(`${d1}:${candidate.selections[d1]}|${d2}:${candidate.selections[d2]}`) ?? 0;
          }
        }
        let dimUsage = 0;
        for (const d of activeDims) {
          dimUsage += dimCounts[d].get(candidate.selections[d]) ?? 0;
        }
        const tie = rng();
        const better =
          minHamming > bestScore.minHamming
          || (minHamming === bestScore.minHamming && pairOverlap < bestScore.pairOverlap)
          || (minHamming === bestScore.minHamming && pairOverlap === bestScore.pairOverlap && dimUsage < bestScore.dimUsage)
          || (minHamming === bestScore.minHamming && pairOverlap === bestScore.pairOverlap && dimUsage === bestScore.dimUsage && totalHamming > bestScore.totalHamming)
          || (minHamming === bestScore.minHamming && pairOverlap === bestScore.pairOverlap && dimUsage === bestScore.dimUsage && totalHamming === bestScore.totalHamming && tie > bestScore.tie);
        if (better) {
          best = candidate;
          bestScore = { minHamming, pairOverlap, dimUsage, totalHamming, tie };
        }
      }

      if (best.fromDeferredIndex >= 0) {
        deferredFeistel.splice(best.fromDeferredIndex, 1);
      }
      for (const pulled of newlyPulled) {
        if (pulled.join(',') !== best.key) deferredFeistel.push(pulled);
      }

      used.add(best.key);
      references.push(best.selections);
      addReferenceStats(best.selections, activeDims, dimCounts, pairCounts);
      const prompt = composeVariationPrompt(plan, best.selections);
      if (prompt.length > 4000) throw new Error('These choices exceed the 4,000-character prompt limit. Shorten the shared description.');
      generated.push({ prompt, selections: best.selections });
    }
  } else {
    for (let visited = 0; visited < capacity && generated.length < needed; visited++) {
      const code = permute(visited);
      const selections = decodeCode(code, shuffledAvailable);
      const key = selections.join(',');
      if (used.has(key)) continue;
      used.add(key);
      const prompt = composeVariationPrompt(plan, selections);
      if (prompt.length > 4000) throw new Error('These choices exceed the 4,000-character prompt limit. Shorten the shared description.');
      generated.push({ prompt, selections });
    }
  }

  if (generated.length < needed) throw new Error('These settings allow too few different combinations. Set more attributes to Randomize or keep fewer prompts locked.');
  let cursor = 0;
  return Array.from({ length: count }, (_, index) => retained[index]?.locked ? retained[index] : {
    id: retained[index]?.id ?? crypto.randomUUID(), ...generated[cursor++], locked: false,
  });
}

export function regenerateVariations(draft: AutoBatchDraft, seed: number): AutoBatchDraft {
  if (!draft.plan || draft.rows.length === 0) return draft;
  const unlockedPrevious = draft.rows.filter(row => !row.locked && row.selections);
  try {
    const rows = sampleVariations(draft.plan, draft.rows.length, seed, draft.choices, draft.rows, unlockedPrevious);
    return { ...draft, seed, rows };
  } catch (error) {
    if (error instanceof Error && /few different combinations/.test(error.message) && unlockedPrevious.length > 0) {
      const rows = sampleVariations(draft.plan, draft.rows.length, seed, draft.choices, draft.rows);
      return { ...draft, seed, rows };
    }
    throw error;
  }
}

export function rerollVariation(draft: AutoBatchDraft, index: number, seed: number): AutoBatchDraft {
  if (!draft.plan || !draft.rows[index] || draft.rows[index].locked) return draft;
  // Temporarily retain all other rows and exclude the old combination as well.
  const old = draft.rows[index];
  const [extra] = sampleVariations(draft.plan, 1, seed, draft.choices, [], draft.rows);
  return { ...draft, seed, rows: draft.rows.map((row, position) => position === index ? { ...extra, id: old.id, locked: old.locked } : row) };
}

