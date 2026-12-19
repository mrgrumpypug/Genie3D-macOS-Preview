import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
const compile = path => ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const queueExports = {};
vm.runInNewContext(compile('../src/features/projects/generationQueue.ts'), { exports: queueExports, setTimeout, clearTimeout });
const tick = () => new Promise(resolve => setTimeout(resolve, 10));
async function until(check) { for (let i = 0; i < 100 && !check(); i++) await tick(); assert.ok(check()); }
function setup() {
  let available = false, fail = false;
  const sessions = [], requests = [], events = [];
  const queue = new queueExports.GenerationQueue(async () => ({ available, simultaneous: false, reason: 'Existing work' }), 5);
  const manager = {
    create(workspace, activate) {
      assert.equal(activate, false, 'enqueue never switches the visible project');
      const session = { id: `session-${sessions.length}`, workspace, batch: {}, project: { getState: () => ({ setProjectName: name => { session.name = name; } }) } };
      sessions.push(session); return session;
    },
    setBatchField(key, value, id) { sessions.find(session => session.id === id).batch[key] = value; },
    setWorkspace(id, update) { const session = sessions.find(session => session.id === id); session.workspace = update(session.workspace); },
    async acquire(id) { const session = sessions.find(session => session.id === id); session.release = await queue.acquire(id, status => { session.status = status; }); },
    finish(id) { const session = sessions.find(session => session.id === id); session.status = 'idle'; const release = session.release; session.release = undefined; release?.(); },
  };
  const exports = {};
  vm.runInNewContext(compile('../src/features/projects/queuedPromptBatch.ts'), { exports, CustomEvent,
    window: { dispatchEvent: event => events.push(event) }, require(path) {
      if (path.includes('batchApi')) return { batchRequest: async path => { requests.push(path); if (fail) throw new Error('Start failed'); available = false; return { id: path.split('/')[1], status: 'RUNNING' }; } };
      if (path.includes('useProjectLibraryStore')) return { useProjectLibraryStore: { getState: () => ({ refresh: async () => {} }) } };
      if (path.includes('generationQueue')) return queueExports;
      return { projectSessions: manager };
    },
  });
  const add = id => exports.enqueuePromptBatch({ id, name: id, status: 'DRAFT', total: 3 }, { settings: { concept_model: 'flux' }, prompts: [{ prompt: id }], groupId: id });
  return { add, sessions, requests, events, queue, admit() { available = true; queue.resume(); }, fail() { fail = true; } };
}
test('two background batch additions wait behind current work and dispatch FIFO without replacing one another', async () => {
  const f = setup(), first = f.add('first'), second = f.add('second');
  await tick();assert.deepEqual(f.requests, []);assert.deepEqual(f.sessions.map(session => session.status), ['queued', 'queued']);
  assert.equal(f.events.filter(event => event.type === 'genie:queue-added').length, 2);
  f.admit();await first.started;assert.deepEqual(f.requests, ['/first/start']);assert.equal(f.sessions[1].status, 'queued');
  assert.equal(f.sessions[0].batch.group.status, 'RUNNING');assert.equal(f.sessions[0].release, undefined);
  f.admit();await second.started;assert.deepEqual(f.requests, ['/first/start', '/second/start']);
  assert.equal(f.sessions[1].batch.group.status, 'RUNNING');assert.ok(f.sessions.every(session => session.status === 'idle' && !session.release));
});
test('canceling a waiting addition preserves its saved draft; startup failure reports error and releases admission', async () => {
  const f = setup(), cancelled = f.add('cancelled');
  assert.equal(f.queue.cancel(cancelled.session.id), true);await cancelled.started;assert.deepEqual(f.requests, []);
  assert.equal(cancelled.session.batch.reviewDraft.groupId, 'cancelled');assert.equal(cancelled.session.workspace.error, undefined);
  const failed = f.add('failed');f.fail();f.admit();await failed.started;
  assert.match(failed.session.workspace.error, /Start failed/);assert.equal(failed.session.release, undefined);
  assert.equal(f.events.filter(event => event.type === 'genie:batch-queue-error').length, 1);
  const next = f.add('next');f.admit();await until(() => f.requests.includes('/next/start'));await next.started;
  assert.ok(f.sessions.every(session => !session.release));
});
