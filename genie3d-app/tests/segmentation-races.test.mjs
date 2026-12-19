import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

test('cancelled ingestion cannot publish a late response or launch its next tier', async () => {
  const requests = [];
  const proposals = [];
  const exports = {};
  const source = readFileSync(new URL('../src/features/segmentation/useTieredSegmentation.ts', import.meta.url), 'utf8')
    .replace('import.meta.url', "'file:///test/hook.ts'");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const react = { useRef: value => ({ current: value }), useState: value => [value, () => {}],
    useCallback: callback => callback, useEffect: () => {} };
  vm.runInNewContext(outputText, { exports, URL, File, FormData, AbortController, console,
    document: { createElement: () => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }) }) }) },
    fetch: (url, options) => new Promise(resolve => requests.push({ url, options, resolve })),
    require: name => name === 'react' ? react : { useDevStore: { getState: () => ({}) } },
  });
  const hook = exports.useTieredSegmentation({ onTier1Proposal: (_box, url) => proposals.push(url),
    onTier2Complete: value => proposals.push(value) });
  const image = { naturalWidth: 1, naturalHeight: 1 };
  const first = hook.startIngestion(new File(['a'], 'a.png'), image);
  await Promise.resolve();
  assert.equal(requests.length, 1);
  hook.cancel();
  assert.equal(requests[0].options.signal.aborted, true);
  requests[0].resolve({ ok: true, json: async () => ({ rgba_b64: 'old' }) });
  await first;
  assert.equal(proposals.length, 0);
  assert.equal(requests.length, 1);
  const second = hook.startIngestion(new File(['b'], 'b.png'), image);
  await Promise.resolve();
  requests[1].resolve({ ok: true, json: async () => ({ rgba_b64: 'current' }) });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(requests.length, 3);
  hook.cancel();
  requests[2].resolve({ ok: true, json: async () => ({ rgba_b64: 'late-production' }) });
  await second;
  assert.deepEqual(proposals, ['data:image/png;base64,current']);
});
