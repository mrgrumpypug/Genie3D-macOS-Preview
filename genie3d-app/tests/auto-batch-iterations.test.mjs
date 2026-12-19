import test from 'node:test';
import assert from 'node:assert/strict';
import { autoBatchIterations, validAutoBatchIterations } from '../src/features/batch/autoBatchIterations.ts';

test('Auto recognizes requested numeric and written output quantities', () => {
  for (const [prompt, expected] of [
    ['Create 5 brass robots', 5], ['Three brass robots', 3], ['Generate twenty-one variations of a fox', 21],
    ['A robot; iterations: 6', 6], ['A robot, versions = 9', 9], ['5 | A brass robot', 5],
    ['Create 1,000 models of a chair', 1000], ['one hundred owls', 100], ['a hundred variations of a cat', 100],
    ['I want ten tiny owls', 10], ['A batch of 12 robots', 12], ['A robot, repeat 7 times', 7],
    ['Create 5 variants of a robot with 4 arms', 5], ['Please generate 8 versions of a 3D printed robot', 8],
  ]) assert.equal(autoBatchIterations(prompt), expected, prompt);
});

test('Auto asks for missing or ambiguous quantities and ignores object details', () => {
  for (const prompt of ['A 3D printed robot', 'A robot with 4 arms and 2 eyes', 'A robot, 40 steps, 512x512',
    'A 20 cm tall fox', 'Cyberpunk 2077 robot', 'A robot version 2', 'Create a brass robot',
    'Create 3 robots and 2 cars', '5 variants, 8 iterations', 'A robot with twenty wheels', 'A robot with 4 arms and 2 hands']) {
    assert.equal(autoBatchIterations(prompt), null, prompt);
  }
});

test('Explicit invalid requests are retained for correction, never silently reduced', () => {
  for (const [prompt, expected] of [['Create 0 robots', 0], ['10001 iterations of a robot', 10001],
    ['Create 3.5 models of a robot', 3.5], ['-5 variations of a robot', -5]]) {
    assert.equal(autoBatchIterations(prompt), expected, prompt);
    assert.equal(validAutoBatchIterations(String(expected)), null);
  }
});

test('Count input requires a whole number within the existing per-prompt API limit', () => {
  for (const value of ['', ' ', '0', '-1', '1.2', '3e2', '10001', 'Infinity', 'five', '3,000']) assert.equal(validAutoBatchIterations(value), null, value);
  for (const [value, expected] of [['1', 1], ['10000', 10000], [' 25 ', 25]]) assert.equal(validAutoBatchIterations(value), expected);
});
