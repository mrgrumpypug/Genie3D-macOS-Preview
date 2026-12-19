import test from 'node:test';
import assert from 'node:assert/strict';
import { composeVariationPrompt, regenerateVariations, rerollVariation, sampleVariations } from '../src/features/batch/autoBatchPlan.ts';

const plan = { scope: 'variants', basePrompt: 'An old green tree', requirements: ['no snow'], dimensions: [
  { id: 'shape', label: 'Trunk shape', choices: ['straight trunk', 'bent trunk', 'forked trunk'] },
  { id: 'branches', label: 'Branch layout', choices: ['wide branches', 'dense branches', 'sparse branches'] },
  { id: 'canopy', label: 'Canopy shape', choices: ['round canopy', 'tall canopy', 'broad canopy'] },
] };

const pandaPlan = {
  scope: 'variants',
  basePrompt: 'Panda with a hat',
  requirements: ['Panda with a hat', 'miniature figurine', 'stylized clay 3D render'],
  dimensions: [
    { id: 'hat', label: 'Hat style', choices: ['tall cylindrical top hat', 'pointed crooked wizard hat', 'woven straw sun hat', 'slouchy ribbed knit beanie', 'wide-brimmed explorer hat'] },
    { id: 'expression', label: 'Expression', choices: ['wide-eyed curious look', 'cheeky sly grin', 'focused determined gaze', 'sleepy gentle smile'] },
    { id: 'color', label: 'Hat color', choices: ['yellow', 'brown', 'red', 'blue'] },
    { id: 'surface', label: 'Clay finish', choices: ['hand-pinched dimpled clay texture', 'finely carved fur striations', 'smooth satin-glazed ceramic finish', 'matte bisque clay surface'] },
    { id: 'pose', label: 'Pose', choices: ['sitting cross-legged with bamboo', 'waving one paw playfully', 'standing proudly with paws on hips'] },
  ],
};

test('seeded sampling produces exact counts, unique combinations and natural phrasing', () => {
  const a = sampleVariations(plan, 20, 42), b = sampleVariations(plan, 20, 42);
  assert.equal(a.length, 20); assert.equal(new Set(a.map(row => row.prompt)).size, 20);
  assert.deepEqual(a.map(row => row.prompt), b.map(row => row.prompt));
  assert.ok(a.every(row => row.prompt.startsWith('An old green tree, no snow — ')));
  assert.ok(a.every(row => !row.prompt.includes('. ')));
  assert.notDeepEqual(a.map(row => row.prompt), sampleVariations(plan, 20, 43).map(row => row.prompt));
  assert.throws(() => sampleVariations(plan, 28, 42), /few different combinations/);
});

test('deduplicates repeated subject prefixes, redundant requirements, and floating bare colors', () => {
  const rows = sampleVariations(pandaPlan, 5, 101);
  for (const row of rows) {
    assert.equal(row.prompt.match(/Panda with a hat/gi)?.length, 1, `Duplicate prefix in: ${row.prompt}`);
    assert.ok(row.prompt.startsWith('Panda with a hat, miniature figurine, stylized clay 3D render — '), row.prompt);
    assert.ok(!/(?:^|,\s*|\.\s*)(?:yellow|brown|red|blue)(?:$|,|\.)/i.test(row.prompt), `Bare floating color in: ${row.prompt}`);
    assert.ok(/\b(?:yellow|brown|red|blue) hat\b/i.test(row.prompt), `Expected part-qualified hat color in: ${row.prompt}`);
  }
  const duplicatedBase = composeVariationPrompt({
    ...pandaPlan,
    basePrompt: 'Panda with a hat. Panda with a hat.',
    dimensions: [
      { id: 'hat', label: 'Hat style', choices: ['Panda with a hat, tall top hat', 'wizard hat', 'sun hat'] },
      { id: 'col', label: 'Color', choices: ['yellow', 'red', 'blue'] },
      { id: 'tex', label: 'Texture', choices: ['smooth clay', 'carved clay', 'glazed clay'] },
    ],
  }, [0, 0, 0]);
  assert.equal(duplicatedBase.match(/Panda with a hat/gi)?.length, 1, duplicatedBase);
  assert.ok(duplicatedBase.includes('yellow accents'), duplicatedBase);
});

test('interactive batches maximize multi-dimension diversity and eliminate lockstep repeats', () => {
  for (const seed of [1, 7, 42, 101, 202, 512, 999]) {
    const rows = sampleVariations(pandaPlan, 5, seed);
    assert.equal(rows.length, 5);
    assert.equal(new Set(rows.map(row => row.prompt)).size, 5);
    // Across 5 dimensions of sizes [5, 4, 4, 4, 3], every pair of rows differs in at least 4/5 dims
    // (zero repeated multi-attribute pairs, eliminating the old lockstep bug).
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const diff = rows[i].selections.filter((val, dim) => val !== rows[j].selections[dim]).length;
        assert.ok(diff >= 4, `Seed ${seed}: rows ${i + 1} and ${j + 1} only differ in ${diff}/5 dims (${rows[i].selections} vs ${rows[j].selections})`);
      }
    }
    // Every 4-choice dimension should cover all 4 distinct values across 5 prompts.
    for (const dimIndex of [1, 2, 3]) {
      const uniqueVals = new Set(rows.map(row => row.selections[dimIndex]));
      assert.equal(uniqueVals.size, 4, `Seed ${seed}: dim ${dimIndex} covered only ${uniqueVals.size}/4 choices`);
    }
  }
});

test('exact capacity exhaustion succeeds even when needed equals remaining capacity', () => {
  const rows = sampleVariations(plan, 27, 42);
  assert.equal(rows.length, 27);
  assert.equal(new Set(rows.map(row => row.selections.join(','))).size, 27);
});

test('modular choices affect every unlocked prompt while edited/locked rows survive unchanged', () => {
  const rows = sampleVariations(plan, 8, 42); rows[0] = { ...rows[0], prompt: 'My own hand-edited tree', locked: true };
  const next = sampleVariations(plan, 8, 43, { shape: 1 }, rows);
  assert.equal(next[0], rows[0]); assert.ok(next.slice(1).every(row => row.selections[0] === 1));
  assert.ok(next.slice(1).every(row => row.prompt.includes('bent trunk')));
  assert.equal(new Set(next.map(row => row.selections.join(','))).size, 8);
  assert.throws(() => sampleVariations(plan, 20, 42, { shape: 1 }, rows), /few different combinations/);
});

test('one-row reroll excludes the old combination and maximizes distinction from neighbors', () => {
  const rows = sampleVariations(pandaPlan, 5, 42);
  const draft = { source: 'panda', count: 5, seed: 42, plan: pandaPlan, rows, choices: {} };
  const next = rerollVariation(draft, 2, 78);
  assert.notEqual(next.rows[2].prompt, rows[2].prompt);
  assert.equal(next.rows[2].id, rows[2].id);
  assert.equal(new Set(next.rows.map(row => row.prompt)).size, 5);
  const diffFromOld = next.rows[2].selections.filter((val, dim) => val !== rows[2].selections[dim]).length;
  assert.ok(diffFromOld >= 3, `Expected reroll to change at least 3/5 dims, changed ${diffFromOld}`);
  rows.forEach((row, index) => { if (index !== 2) assert.equal(next.rows[index], row); });
  rows[0].locked = true;
  assert.equal(rerollVariation(draft, 0, 99), draft);
});

test('regenerateVariations produces fresh unlocked combos and gracefully handles tight capacity', () => {
  const rows = sampleVariations(pandaPlan, 5, 11);
  rows[0] = { ...rows[0], locked: true };
  const draft = { source: 'panda', count: 5, seed: 11, plan: pandaPlan, rows, choices: {} };
  const regenerated = regenerateVariations(draft, 22);
  assert.equal(regenerated.rows[0], rows[0]);
  const oldUnlocked = new Set(rows.slice(1).map(row => row.selections.join(',')));
  assert.ok(regenerated.rows.slice(1).every(row => !oldUnlocked.has(row.selections.join(','))));

  // Tight capacity (20 out of 27): cannot avoid all 20 previous unlocked rows, falls back cleanly.
  const tightRows = sampleVariations(plan, 20, 11);
  const tightNext = regenerateVariations({ source: 'tree', count: 20, seed: 11, plan, rows: tightRows, choices: {} }, 33);
  assert.equal(tightNext.rows.length, 20);
  assert.equal(new Set(tightNext.rows.map(row => row.prompt)).size, 20);
});

test('large plans use the same exact-count path and preserve the reference prompt limit', () => {
  const large = { ...plan, dimensions: Array.from({ length: 6 }, (_, dim) => ({ id: String(dim), label: String(dim), choices: Array.from({ length: 8 }, (_, value) => `${dim}:${value}`) })) };
  const rows = sampleVariations(large, 10000, 55);
  assert.equal(rows.length, 10000); assert.equal(new Set(rows.map(row => row.prompt)).size, 10000);
  const changed = rerollVariation({ source: 'tree', count: 10000, seed: 55, plan: large, rows, choices: {} }, 9999, 56);
  assert.equal(changed.rows.length, 10000); assert.notEqual(changed.rows[9999].prompt, rows[9999].prompt);
  assert.throws(() => sampleVariations({ ...plan, basePrompt: 'x'.repeat(4000) }, 1, 1), /4,000-character/);
});

test('environment collections explicitly request one belonging asset, rather than the whole scene', () => {
  const [row] = sampleVariations({ ...plan, scope: 'collection', basePrompt: 'a medieval village' }, 1, 42);
  assert.ok(row.prompt.startsWith('One individual asset belonging to: a medieval village, no snow — '));
});
