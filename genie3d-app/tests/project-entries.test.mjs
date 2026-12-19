import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpileModule(readFileSync(new URL('../src/features/projects/projectEntries.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const module = { exports: {} }; new Function('exports', code)(module.exports);
const { projectEntries } = module.exports;
const saved = (id, time = 1) => ({ id, name: 'Same name', path: `C:/Projects/${id}.genie3d`, modifiedAt: time, createdAt: 1 });
const session = (id, values = {}) => ({ id, status: 'idle', createdAt: 1, lastOpenedAt: 5, workspace: {}, project: { getState: () => ({ projectFilePath: '', projectName: 'Same name', ...values }) } });
test('empty sessions stay out of the list; real drafts with identical names remain distinct', () => {
  assert.deepEqual(projectEntries([], [session('a'), session('b')]), []);
  const a = session('a'); a.workspace.composerPrompt = 'Draft';
  assert.deepEqual(projectEntries([saved('x')], [a, session('b')]).map(entry => entry.id), ['x', 'a']);
});
test('explicit group identity merges a batch composer and routes child recency to its parent', () => {
  const group = { ...saved('group'), path: 'C:/Projects/Groups/G/group.genie3d-group.json', kind: 'group', groupId: 'G' };
  const a = session('a', { isDirty: true }); a.workspace.batchGroupId = 'G';
  const child = session('child', { projectFilePath: 'C:\\Projects\\Groups\\G\\items\\child.genie3d' }); child.lastOpenedAt = 9;
  const unrelated = session('b', { isDirty: true });
  const entries = projectEntries([group], [a, child, unrelated]);
  assert.deepEqual(entries.map(entry => entry.id), ['group', 'b']);
  assert.equal(entries[0].modifiedAt, 9);
});
test('last opened beats file modification and background session progress does not touch it', () => {
  const a = { ...saved('a', 100), lastOpenedAt: 3 };
  assert.equal(projectEntries([a], [])[0].modifiedAt, 3);
});
