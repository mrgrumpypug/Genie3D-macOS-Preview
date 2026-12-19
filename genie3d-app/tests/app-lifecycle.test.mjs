import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

function setup() {
  const window = new EventTarget();
  const sent = [];
  window.fetch = async (input, init) => {
    init?.signal?.throwIfAborted();
    sent.push({ input, init });
    return { ok: true };
  };
  const exports = {};
  const source = readFileSync(new URL('../src/appLifecycle.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  vm.runInNewContext(outputText, {
    exports, window, location: { href: 'http://localhost:1420/' },
    AbortController, AbortSignal, Request, URL, Event,
    require: () => ({ isTauri: () => false }),
  });
  exports.installAppLifecycle();
  return { window, sent, ...exports };
}

test('shutdown cancels outstanding API requests and rejects new work exactly once', async () => {
  const app = setup();
  let events = 0;
  app.window.addEventListener('genie3d:shutting-down', () => events++);
  await app.window.fetch('http://127.0.0.1:8765/generate', { method: 'POST' });
  const pending = app.sent[0].init.signal;
  assert.equal(pending.aborted, false);
  app.beginShutdown();
  app.beginShutdown();
  assert.equal(events, 1);
  assert.equal(pending.aborted, true);
  await assert.rejects(app.window.fetch('http://127.0.0.1:8765/start_boot'));
  assert.equal(app.sent.length, 1);
  await app.window.fetch('/assets/icon.svg');
  assert.equal(app.sent.length, 2);
});

test('request cancellation remains independent of application shutdown', async () => {
  const app = setup();
  const caller = new AbortController();
  await app.window.fetch(new Request('http://127.0.0.1:8765/health', { signal: caller.signal }));
  caller.abort();
  assert.equal(app.sent[0].init.signal.aborted, true);
  assert.equal(app.isShuttingDown(), false);
  await app.window.fetch('http://127.0.0.1:8765/health');
  assert.equal(app.sent[1].init.signal.aborted, false);
});
