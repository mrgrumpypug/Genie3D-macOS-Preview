import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { create } from 'zustand';

function setup(fetchImpl = async () => new Response(JSON.stringify({ available: true, simultaneous: false, reason: '' }))) {
  const modules = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file);
    const exports = {}; modules.set(file, exports);
    const text = readFileSync(new URL(`../src/${file}.ts`, import.meta.url), 'utf8');
    const code = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    vm.runInNewContext(code, { exports, crypto, Blob, File, URL, FormData, console, AbortSignal, setTimeout, clearTimeout,
      fetch: fetchImpl, require: name => name === 'zustand' ? { create }
        : name.includes('useProjectStore') ? load('store/useProjectStore')
        : name === './generationQueue' ? load('features/projects/generationQueue')
        : name === './projectSessions' ? load('features/projects/projectSessions')
        : { isTauri: () => false },
    });
    return exports;
  }
  const queue = load('features/projects/generationQueue');
  const sessions = load('features/projects/projectSessions');
  sessions.projectSessions.initialize({ view: 'drop' });
  return { ...queue, ...sessions, ...load('store/useProjectStore'), close: () => load('features/projects/closeSessions') };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test('batch review/group/selection belong to their project session and survive returning without leaking to a new composer', () => {
  const { projectSessions: manager } = setup();
  const first = manager.active();
  const draft = { id: 'draft-one', groupId: 'old-batch', images: [], prompts: [{ prompt: 'Old project', count: 5 }] };
  manager.setBatchField('reviewDraft', draft); manager.setBatchField('group', { id: 'old-batch' }); manager.setBatchField('selected', true);
  const fresh = manager.create({ view: 'drop', composerPrompt: 'Magic fantasy potion bottle' });
  assert.equal(fresh.batch.reviewDraft, null); assert.equal(fresh.batch.group, null); assert.equal(fresh.batch.selected, false); assert.equal(fresh.batch.reviewOpen, false);
  manager.setBatchField('selected', true); manager.setBatchField('stagedFiles', [new File(['new'], 'potion.png')]);
  manager.activate(first.id);
  assert.equal(manager.active().batch.reviewDraft, draft); assert.equal(manager.active().batch.group.id, 'old-batch'); assert.equal(manager.active().batch.stagedFiles.length, 0);
  manager.activate(fresh.id); assert.equal(manager.active().workspace.composerPrompt, 'Magic fantasy potion bottle'); assert.equal(manager.active().batch.stagedFiles.length, 1);
});

test('pause during availability prevents dispatch, retains FIFO and cancellation still works', async () => {
  const { GenerationQueue } = setup();
  let answer;
  const queue = new GenerationQueue(() => new Promise(resolve => { answer = resolve; }), 1);
  let started = false;
  const first = queue.acquire('A', status => { started ||= status === 'running'; });
  queue.pause(); answer({ available: true });
  await tick(); assert.equal(started, false);
  const second = queue.acquire('B', () => {}).catch(error => error.name);
  queue.cancel('B'); assert.equal(await second, 'QueuedGenerationCancelled');
  queue.resume(); answer({ available: true });
  (await first)(); assert.equal(started, true);
});

test('FIFO lease outlives project switching and requires actual release; cancellation never releases an active owner', async () => {
  const { GenerationQueue } = setup();
  const log = [];
  const queue = new GenerationQueue(async () => ({ available: true }), 1);
  const releaseA = await queue.acquire('A', status => log.push(`A:${status}`));
  let bStarted = false;
  const b = queue.acquire('B', status => { if (status === 'running') bStarted = true; });
  const cancelled = queue.acquire('C', () => {}).catch(error => error.name);
  assert.equal(queue.cancel('C'), true);
  assert.equal(await cancelled, 'QueuedGenerationCancelled');
  assert.equal(queue.cancel('A'), false);
  await tick(); assert.equal(bStarted, false);
  releaseA(); const releaseB = await b;
  assert.equal(bStarted, true); releaseA(); releaseB();
  assert.deepEqual(log, ['A:queued', 'A:running']);
});

test('unavailable or offline backend keeps work held and cancellation during capacity lookup cannot admit a stale head', async () => {
  const { GenerationQueue } = setup();
  let answer;
  const queue = new GenerationQueue(() => new Promise(resolve => { answer = resolve; }), 1);
  const cancelled = queue.acquire('A', () => {}).catch(error => error.name);
  assert.equal(queue.cancel('A'), true);
  let started = false;
  const b = queue.acquire('B', status => { started ||= status === 'running'; });
  answer({ available: true });
  assert.equal(await cancelled, 'QueuedGenerationCancelled');
  await tick(); assert.equal(started, false);
  answer({ available: true }); (await b)();
  const statuses = [];
  const offline = new GenerationQueue(async () => { throw Error('offline'); }, 10000);
  const held = offline.acquire('held', (status, reason) => statuses.push([status, reason])).catch(error => error.name);
  await tick(); assert.match(statuses.at(-1)[1], /reconnecting/);
  offline.cancel('held'); assert.equal(await held, 'QueuedGenerationCancelled');
});

test('late concept and mesh results update their originating document without touching the visible project', () => {
  const { projectSessions: manager, useProjectStore: visible, useProjectSessions, activeProjectRuntime } = setup();
  const a = manager.active(); a.project.getState().setProjectName('A');
  const captured = manager.capture(); captured.isGeneratingRef.current = true;
  const b = manager.create({ view: 'drop', composerPrompt: 'B draft' });
  assert.equal(activeProjectRuntime.isGeneratingRef.current, false);
  visible.getState().setProjectName('B');
  captured.project.getState().recordConceptIteration(new Blob(['A']), 'blob:A', 'A');
  const source = captured.project.getState().activeConceptId;
  captured.project.getState().recordMeshVersion('A.glb', undefined, 42, 3, 1, { sourceConceptId: source });
  captured.setState(previous => ({ ...previous, view: 'viewport', glbUrl: 'A.glb' }));
  assert.equal(visible.getState().projectName, 'B');
  assert.equal(visible.getState().meshVersions.length, 0);
  assert.equal(manager.get(b.id).workspace.composerPrompt, 'B draft');
  manager.activate(a.id);
  assert.equal(visible.getState().meshVersions[0].sourceConceptId, source);
  assert.equal(visible.getState().projectName, 'A');
  assert.equal(activeProjectRuntime.isGeneratingRef.current, true);
  assert.equal(useProjectSessions.getState().sessions.length, 2);
  assert.equal(manager.hasProtectedWork(), true);
});

test('explicit busy rejection is queued again with exact body; ambiguous transport failure is not resubmitted', async () => {
  const body = new FormData(); body.append('steps', '40');
  let submissions = 0;
  const { projectSessions: manager } = setup(async (url, options) => {
    if (url.endsWith('/availability')) return Response.json({ available: true, simultaneous: false, reason: '' });
    submissions++; assert.equal(options.body, body);
    return submissions === 1 ? Response.json({ error: 'Generation already in progress' }, { status: 429 }) : Response.json({ job_id: 'job' });
  });
  const id = manager.active().id;
  await manager.acquire(id);
  assert.equal((await manager.submit(id, '/generate', { method: 'POST', body })).ok, true);
  assert.equal(submissions, 2); manager.finish(id);
  let attempts = 0;
  const second = setup(async url => {
    if (url.endsWith('/availability')) return Response.json({ available: true, simultaneous: false, reason: '' });
    attempts++; throw Error('connection lost');
  });
  await assert.rejects(second.projectSessions.submit(second.projectSessions.active().id, '/generate', { method: 'POST', body }), /connection lost/);
  assert.equal(attempts, 1);
});

test('close review includes dirty background documents; cancellation keeps every session', async () => {
  const { projectSessions: manager, useProjectStore: visible, useProjectSessions, close } = setup();
  const a = manager.active(); a.project.getState().setProjectName('Background A'); a.project.getState().recordMeshVersion('a.glb');
  const b = manager.create({ view: 'drop' }); b.project.getState().setProjectName('B');
  const review = close().reviewProjectSessionsBeforeClose();
  await tick(); assert.equal(useProjectSessions.getState().activeId, a.id);
  assert.match(visible.getState().closeGuardReason, /Background A/);
  visible.getState().closeCloseGuard(false);
  assert.equal(await review, false); assert.equal(useProjectSessions.getState().sessions.length, 2);
  assert.equal(a.project.getState().meshVersions.length, 1);
});

test('older backends use health and batch ownership without a RAM cutoff; unknown ownership stays unavailable', async () => {
  let lifecycle = 'GENERATING', groups = [];
  const { generationAvailability } = setup(async url => url.endsWith('/availability') ? new Response('', { status: 404 })
    : url.endsWith('/health') ? Response.json({ status: 'ok', lifecycle_state: lifecycle, ram_free_mb: 0 }) : Response.json({ groups }));
  assert.equal((await generationAvailability()).available, false);
  lifecycle = 'IDLE'; groups = [{ status: 'WAITING' }];
  assert.equal((await generationAvailability()).available, false);
  groups = [{ status: 'COMPLETED' }];
  assert.equal((await generationAvailability()).available, true);
  lifecycle = 'UNKNOWN'; await assert.rejects(generationAvailability(), /ownership is unknown/);
});

test('clean saved sessions are clean after a submitted prompt; closing held work uses explicit stop/keep controls', async () => {
  const { projectSessions: manager, useProjectStore: visible, generationQueue, close } = setup(async () => Response.json({ available: false, simultaneous: false, reason: 'busy' }));
  const session = manager.active();
  session.project.setState({ projectFilePath: 'saved.genie3d', isDirty: false });
  manager.setWorkspace(session.id, { view: 'viewport', composerPrompt: 'Previously submitted' });
  assert.equal(manager.hasProtectedWork(), false);
  const held = manager.acquire(session.id).catch(() => {});
  const review = close().reviewProjectSessionsBeforeClose();
  await tick(); assert.equal(visible.getState().closeGuardMode, 'stop-work');
  assert.match(visible.getState().closeGuardReason, /queued requests/);
  visible.getState().closeCloseGuard(false);
  assert.equal(await review, false);
  generationQueue.cancel(session.id); await held;
});
