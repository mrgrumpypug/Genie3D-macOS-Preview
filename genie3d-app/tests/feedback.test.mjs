import test from 'node:test';
import assert from 'node:assert/strict';
import { buildReport } from '../src/features/feedback/report.ts';

test('only visible answers and opted-in version enter a bug report', () => {
  const answers = { 'Where in Genie?': 'Export', 'What happened?': '  Export stopped.  ',
    path: 'C:/Private', logs: 'redacted', Slicer: 'Other', 'What did you expect?': ' ' };
  assert.equal(buildReport('Bug report', answers), 'Genie3D · Bug report\n\nWhere in Genie?\nExport\n\nWhat happened?\nExport stopped.');
  assert.match(buildReport('Bug report', answers, '0.1.0'), /App version — 0\.1\.0/);
});

test('blank reports and unsupported choices cannot pass review', () => {
  assert.equal(buildReport('Feature request', {'Where in Genie?': 'Other', 'What would you like to do?': '  '}), '');
  assert.equal(buildReport('Print result', {'Last successful step': 'Sliced'}), '');
  assert.equal(buildReport('Print result', {'Last successful step': 'Sliced', Outcome: 'Still testing', Slicer: 'C:/nonstandard'}), '');
});

test('print outcomes are explicit, including incomplete attempts', () => {
  const report = buildReport('Print result', {'Last successful step': 'Opened in slicer', Outcome: 'Still testing'});
  assert.match(report, /Opened in slicer/);
  assert.match(report, /Still testing/);
  assert.doesNotMatch(report, /Print finished/);
});
