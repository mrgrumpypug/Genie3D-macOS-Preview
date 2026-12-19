import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import ts from 'typescript';

const require = createRequire(import.meta.url);

function loadSetupWizard({ tauri = false } = {}) {
  const states = [];
  const refs = [];
  const effects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;

  const reactMock = {
    useState(initial) {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = value => {
        states[idx] = typeof value === 'function' ? value(states[idx]) : value;
      };
      return [states[idx], setState];
    },
    useRef(initial) {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: initial };
      return refs[idx];
    },
    useEffect(fn, deps) {
      const idx = effectIdx++;
      const prev = effects[idx];
      const changed =
        !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        effects[idx] = { fn, deps, cleanup: prev?.cleanup };
      }
    },
    useEffectEvent(fn) {
      return (...args) => fn(...args);
    },
  };

  const fetchCalls = [];
  let fetchHandler = async () => ({ ok: true, status: 200, json: async () => ({ phase: 'ready', dataDirectory: 'C:/Genie', requiredBytes: 0 }) });

  const tauriCalls = [];
  let tauriHandler = async () => null;

  const source = readFileSync(new URL('../src/components/SetupWizard.tsx', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const runnableText = outputText.replace(/import\.meta\.env/g, '({ VITE_GENIE_AUTO_SETUP: "0" })');

  const jsxRuntime = require('react/jsx-runtime');
  const exports = {};
  const BrandMark = props => ({ type: 'BrandMark', props });

  const pendingTimers = new Map();
  let nextTimerId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextTimerId++;
    pendingTimers.set(id, { fn, ms });
    return id;
  };
  const fakeClearTimeout = id => {
    pendingTimers.delete(id);
  };

  vm.runInNewContext(runnableText, {
    exports,
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      return fetchHandler(url, init);
    },
    navigator: { platform: 'Win32', userAgent: 'Windows NT 10.0' },
    document: { activeElement: null },
    HTMLElement: class {},
    AbortController,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    require: id => {
      if (id === 'react') return reactMock;
      if (id === 'react/jsx-runtime') return jsxRuntime;
      if (id === '@tauri-apps/api/core') {
        return {
          isTauri: () => tauri,
          invoke: async (cmd, args) => {
            tauriCalls.push({ cmd, args });
            return tauriHandler(cmd, args);
          },
        };
      }
      if (id === './BrandMark') return { BrandMark };
      if (id === './setupWizard.css') return {};
      return require(id);
    },
  });

  function render() {
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    const tree = exports.SetupWizard();
    for (const eff of effects) {
      if (eff && !eff.ran) {
        eff.ran = true;
        eff.cleanup?.();
        eff.cleanup = eff.fn();
      }
    }
    return tree;
  }

  async function flushPoll() {
    const entries = [...pendingTimers.entries()];
    pendingTimers.clear();
    for (const [, entry] of entries) {
      await entry.fn();
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  function cleanup() {
    pendingTimers.clear();
    for (const eff of effects) {
      eff?.cleanup?.();
    }
  }

  return {
    render,
    flushPoll,
    cleanup,
    setFetchHandler(fn) { fetchHandler = fn; },
    setTauriHandler(fn) { tauriHandler = fn; },
    fetchCalls,
    tauriCalls,
    source,
  };
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props?.children) findAll(node.props.children, predicate, out);
  return out;
}

function textContent(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (typeof node === 'object' && node.props?.children) return textContent(node.props.children);
  return '';
}

const tick = () => new Promise(resolve => setTimeout(resolve, 15));

test('branding: SetupWizard uses BrandMark master (never reflector-one-ink.svg) and preview embeds base64 PNG', () => {
  const { source } = loadSetupWizard();
  assert.match(source, /<BrandMark\s+variant="master"\s+size=\{48\}\s*\/>/);
  assert.doesNotMatch(source, /reflector-one-ink\.svg/);

  const previewPath = 'C:/Users/filip/.gemini/antigravity/brain/3e6533ad-ed67-4759-a5f0-8813ec7c946c/genie3d-installer-preview.html';
  const previewHtml = readFileSync(previewPath, 'utf8');
  assert.match(previewHtml, /data:image\/png;base64,/);
  assert.doesNotMatch(previewHtml, /<svg\b/);
});

test('backward compatibility: minimal ready status renders null and legacy models->ready auto-dismisses', async () => {
  const wiz = loadSetupWizard();
  let phase = 'ready';
  wiz.setFetchHandler(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ phase, dataDirectory: 'C:/Fixture', requiredBytes: 0 }),
  }));

  assert.equal(wiz.render(), null);
  await tick();
  assert.equal(wiz.render(), null);
  wiz.cleanup();

  // Now simulate legacy required -> models -> ready without items
  const wiz2 = loadSetupWizard();
  let p2 = 'required';
  wiz2.setFetchHandler(async (url, init) => {
    if (url.endsWith('/setup/start')) {
      assert.equal(init.headers['X-Genie-Setup'], '1');
      assert.deepEqual(JSON.parse(init.body), { existingRoot: null, includeConcepts: false });
      p2 = 'models';
      return { ok: true, status: 200, json: async () => ({ started: true }) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        phase: p2,
        dataDirectory: 'C:/Fixture',
        requiredBytes: 1024 ** 3,
        message: p2 === 'models' ? 'Downloading Hunyuan3D' : 'Getting ready',
        downloaded: p2 === 'models' ? 1024 ** 3 : 0,
        total: p2 === 'models' ? 2 * 1024 ** 3 : 0,
        file: p2 === 'models' ? 'Hunyuan shape model' : '',
      }),
    };
  });

  wiz2.render();
  await tick();
  let tree = wiz2.render();
  assert.ok(tree, 'Stage 1 should render for required phase');
  const brand = findAll(tree, n => n.type?.name === 'BrandMark')[0];
  assert.equal(brand.props.variant, 'master');

  const startBtn = findAll(tree, n => n.type === 'button' && textContent(n).includes('Download & Install'))[0];
  await startBtn.props.onClick();
  await tick();
  await wiz2.flushPoll();

  tree = wiz2.render();
  assert.match(textContent(tree), /Downloading Hunyuan3D/);
  const progress = findAll(tree, n => n.type === 'progress')[0];
  assert.equal(progress.props['aria-label'], 'Current download');
  assert.equal(progress.props.value, 1024 ** 3);

  p2 = 'ready';
  await wiz2.flushPoll();
  assert.equal(wiz2.render(), null, 'Legacy mock without items should auto-dismiss on ready');
  wiz2.cleanup();
});

test('4-stage flow: Welcome (macOS pill & FLUX toggle), Downloading (Pause/Resume & badges), Fallback (URL & Tauri file/folder), Ready', async () => {
  const wiz = loadSetupWizard({ tauri: true });
  let statusPayload = {
    phase: 'required',
    platform: 'macos',
    accelerator: 'Metal / MPS',
    dataDirectory: '/Users/test/Genie3D',
    requiredBytes: 4 * 1024 ** 3,
    items: [
      { id: 'runtime', name: 'Python + PyTorch Runtime', status: 'queued' },
      { id: 'hunyuan', name: 'Hunyuan3D Shape Model', status: 'queued' },
    ],
  };

  wiz.setFetchHandler(async (url, init) => {
    if (url.endsWith('/setup/status')) {
      return { ok: true, status: 200, json: async () => statusPayload };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  wiz.setTauriHandler(async cmd => {
    if (cmd === 'pick_setup_file') return '/Users/test/Downloads/hunyuan.safetensors';
    if (cmd === 'pick_folder') return '/Users/test/CustomGenie';
    return null;
  });

  wiz.render();
  await tick();
  let tree = wiz.render();

  // Stage 1 assertions
  const text1 = textContent(tree);
  assert.match(text1, /Apple Silicon/);
  assert.match(text1, /Metal \/ MPS/);
  assert.match(text1, /Clean empty workspace guarantee/);
  assert.match(text1, /FLUX\.2 klein 4B/);

  // Toggle FLUX.2 klein 4B and click Download & Install
  const fluxCheckbox = findAll(tree, n => n.type === 'input' && n.props.type === 'checkbox')[0];
  fluxCheckbox.props.onChange({ target: { checked: true } });
  tree = wiz.render();
  const startBtn = findAll(tree, n => n.type === 'button' && textContent(n).includes('Download & Install'))[0];
  await startBtn.props.onClick();
  await tick();

  const startCall = wiz.fetchCalls.find(c => c.url.endsWith('/setup/start'));
  assert.ok(startCall);
  assert.equal(startCall.init.headers['X-Genie-Setup'], '1');
  assert.equal(JSON.parse(startCall.init.body).includeConcepts, true);

  // Stage 2: Downloading + Pause/Resume + Fallback Needed badge
  statusPayload = {
    phase: 'models',
    platform: 'macos',
    accelerator: 'Metal / MPS',
    dataDirectory: '/Users/test/Genie3D',
    requiredBytes: 4 * 1024 ** 3,
    overallDownloaded: 2 * 1024 ** 3,
    overallTotal: 4 * 1024 ** 3,
    paused: false,
    message: 'Downloading Hunyuan3D from Hugging Face',
    items: [
      { id: 'runtime', name: 'Python + PyTorch Runtime', status: 'verified' },
      { id: 'hunyuan', name: 'Hunyuan3D Shape Model', status: 'fallback_needed', error: '429 Too Many Requests' },
    ],
  };
  await wiz.flushPoll();
  tree = wiz.render();
  const text2 = textContent(tree);
  assert.match(text2, /50%/);
  assert.match(text2, /Verified/);
  assert.match(text2, /Fallback Needed/);

  const pauseBtn = findAll(tree, n => n.type === 'button' && textContent(n) === 'Pause')[0];
  await pauseBtn.props.onClick();
  await tick();
  assert.ok(wiz.fetchCalls.some(c => c.url.endsWith('/setup/pause') && c.init.headers['X-Genie-Setup'] === '1'));

  // Click Fallback button on failed item -> Stage 3
  const fallbackBtn = findAll(tree, n => n.type === 'button' && textContent(n) === 'Fallback')[0];
  fallbackBtn.props.onClick();
  tree = wiz.render();

  // Stage 3A: Provide Link (URL)
  const urlInput = findAll(tree, n => n.type === 'input' && n.props.type === 'url')[0];
  const tokenInput = findAll(tree, n => n.type === 'input' && n.props.type === 'password')[0];
  urlInput.props.onChange({ target: { value: 'https://mirror.example.com/hunyuan.safetensors' } });
  tokenInput.props.onChange({ target: { value: 'hf_test_token' } });
  tree = wiz.render();

  const applyUrlBtn = findAll(tree, n => n.type === 'button' && textContent(n).includes('Verify & Install'))[0];
  await applyUrlBtn.props.onClick();
  await tick();

  const fbUrlCall = wiz.fetchCalls.find(c => c.url.endsWith('/setup/fallback'));
  assert.ok(fbUrlCall);
  assert.equal(fbUrlCall.init.headers['X-Genie-Setup'], '1');
  assert.deepEqual(JSON.parse(fbUrlCall.init.body), {
    itemId: 'hunyuan',
    url: 'https://mirror.example.com/hunyuan.safetensors',
    hfToken: 'hf_test_token',
  });

  // Re-open Stage 3B: Provide Local File / Folder with Tauri picker
  statusPayload = { ...statusPayload, phase: 'fallback' };
  await wiz.flushPoll();
  tree = wiz.render();

  const localTab = findAll(tree, n => n.props?.role === 'tab' && textContent(n).includes('Local File'))[0];
  localTab.props.onClick();
  tree = wiz.render();

  const chooseFileBtn = findAll(tree, n => n.type === 'button' && textContent(n).includes('Choose File'))[0];
  await chooseFileBtn.props.onClick();
  await tick();
  assert.ok(wiz.tauriCalls.some(c => c.cmd === 'pick_setup_file'));

  tree = wiz.render();
  const applyLocalBtn = findAll(tree, n => n.type === 'button' && textContent(n).includes('Verify & Install'))[0];
  await applyLocalBtn.props.onClick();
  await tick();

  const fbCalls = wiz.fetchCalls.filter(c => c.url.endsWith('/setup/fallback'));
  assert.equal(fbCalls.length, 2);
  assert.deepEqual(JSON.parse(fbCalls[1].init.body), {
    itemId: 'hunyuan',
    localFile: '/Users/test/Downloads/hunyuan.safetensors',
  });

  // Stage 4: Ready with Verified checkmarks + Launch Genie 3D
  statusPayload = {
    phase: 'ready',
    platform: 'macos',
    accelerator: 'Metal / MPS',
    dataDirectory: '/Users/test/Genie3D',
    requiredBytes: 4 * 1024 ** 3,
    items: [
      { id: 'runtime', name: 'Python + PyTorch Runtime', status: 'verified' },
      { id: 'hunyuan', name: 'Hunyuan3D Shape Model', status: 'verified' },
    ],
  };
  await wiz.flushPoll();
  tree = wiz.render();
  assert.match(textContent(tree), /✓ Verified/);
  const launchBtn = findAll(tree, n => n.type === 'button' && textContent(n).includes('Launch Genie 3D'))[0];
  assert.ok(launchBtn);
  launchBtn.props.onClick();
  assert.equal(wiz.render(), null, 'Clicking Launch Genie 3D should dismiss wizard');
  wiz.cleanup();
});
