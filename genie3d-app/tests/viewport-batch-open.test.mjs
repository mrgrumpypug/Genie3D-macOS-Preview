import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import React from 'react';
import ts from 'typescript';
import * as THREE from 'three';

const compile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function loadMeshPreview() {
  const exports = {};
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {},
    }),
    toDataURL: () => 'data:image/png;base64,ok',
  };
  vm.runInNewContext(compile('../src/components/meshPreview.ts'), {
    exports,
    Uint8Array,
    document: { createElement: () => fakeCanvas },
    require: name => name === 'three' ? THREE : {},
  });
  return exports.captureMeshPreview;
}

function createMockRenderer({ pixelRatio = 2, throwOnRender = false } = {}) {
  const calls = [];
  let currentTarget = { id: 'main-target' };
  let currentPixelRatio = pixelRatio;
  const currentViewport = new THREE.Vector4(10, 20, 800, 600);
  const currentScissor = new THREE.Vector4(0, 0, 800, 600);
  let currentScissorTest = true;
  const currentClearColor = new THREE.Color('#050508');
  let currentClearAlpha = 0;
  let renderedPhysicalViewport = null;

  const renderer = {
    getRenderTarget: () => currentTarget,
    setRenderTarget: target => { calls.push(['setRenderTarget', target]); currentTarget = target; },
    getPixelRatio: () => currentPixelRatio,
    setPixelRatio: value => {
      calls.push(['setPixelRatio', value]);
      currentPixelRatio = value;
      // Mirrors Three.js WebGLRenderer.setPixelRatio -> setSize resetting viewport.
      currentViewport.set(0, 0, 1280, 720);
      currentScissor.set(0, 0, 1280, 720);
    },
    getViewport: out => out.copy(currentViewport),
    setViewport: (x, y, w, h) => {
      if (x instanceof THREE.Vector4) currentViewport.copy(x);
      else currentViewport.set(x, y, w, h);
      calls.push(['setViewport', currentViewport.clone(), currentPixelRatio]);
    },
    getScissor: out => out.copy(currentScissor),
    setScissor: (x, y, w, h) => {
      if (x instanceof THREE.Vector4) currentScissor.copy(x);
      else currentScissor.set(x, y, w, h);
      calls.push(['setScissor', currentScissor.clone()]);
    },
    getScissorTest: () => currentScissorTest,
    setScissorTest: value => { calls.push(['setScissorTest', value]); currentScissorTest = value; },
    getClearColor: out => out.copy(currentClearColor),
    getClearAlpha: () => currentClearAlpha,
    setClearColor: (color, alpha) => {
      currentClearColor.set(color);
      currentClearAlpha = alpha;
      calls.push(['setClearColor', currentClearColor.getHexString(), alpha]);
    },
    clear: () => { calls.push(['clear']); },
    render: scene => {
      renderedPhysicalViewport = currentViewport.clone().multiplyScalar(currentPixelRatio);
      // Mirrors Three.js mutating clearColor/clearAlpha when scene.background is a Color.
      if (scene.background instanceof THREE.Color) {
        currentClearColor.copy(scene.background);
        currentClearAlpha = 1;
      }
      calls.push(['render', renderedPhysicalViewport]);
      if (throwOnRender) throw new Error('render boom');
    },
    readRenderTargetPixels: () => { calls.push(['readRenderTargetPixels']); },
  };

  return {
    renderer,
    calls,
    state: () => ({
      currentTarget,
      currentPixelRatio,
      currentViewport: currentViewport.toArray(),
      currentScissor: currentScissor.toArray(),
      currentScissorTest,
      currentClearHex: currentClearColor.getHexString(),
      currentClearAlpha,
      renderedPhysicalViewport: renderedPhysicalViewport?.toArray(),
    }),
  };
}

test('captureMeshPreview renders at pixelRatio 1 on HiDPI and restores full renderer state in finally', () => {
  const captureMeshPreview = loadMeshPreview();
  const mock = createMockRenderer({ pixelRatio: 2 });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());

  const url = captureMeshPreview(mock.renderer, mesh);
  assert.equal(url, 'data:image/png;base64,ok');

  const after = mock.state();
  assert.deepEqual(after.renderedPhysicalViewport, [0, 0, 160, 160], 'render target must use exact 160x160 physical viewport at 2x DPI');
  assert.equal(after.currentPixelRatio, 2);
  assert.deepEqual(after.currentTarget, { id: 'main-target' });
  assert.deepEqual(after.currentViewport, [10, 20, 800, 600], 'logical viewport must be restored after setPixelRatio');
  assert.deepEqual(after.currentScissor, [0, 0, 800, 600], 'logical scissor must be restored after setPixelRatio');
  assert.equal(after.currentScissorTest, true);
  assert.equal(after.currentClearHex, '050508');
  assert.equal(after.currentClearAlpha, 0);

  // Even when render throws, finally must restore every field.
  const failing = createMockRenderer({ pixelRatio: 1.5, throwOnRender: true });
  assert.throws(() => captureMeshPreview(failing.renderer, mesh), /render boom/);
  const recovered = failing.state();
  assert.equal(recovered.currentPixelRatio, 1.5);
  assert.deepEqual(recovered.currentViewport, [10, 20, 800, 600]);
  assert.deepEqual(recovered.currentScissor, [0, 0, 800, 600]);
  assert.equal(recovered.currentScissorTest, true);
  assert.equal(recovered.currentClearHex, '050508');
  assert.equal(recovered.currentClearAlpha, 0);
});

test('Viewport3D forces redraw on dense dpr/frameloop changes, guards context loss and uses a dark fallback', () => {
  const source = readFileSync(new URL('../src/components/Viewport3D.tsx', import.meta.url), 'utf8');
  assert.match(source, /function ViewportRenderGuard\(/);
  assert.match(source, /invalidate\(\);\s*const rafId = window\.requestAnimationFrame\(\(\) => invalidate\(\)\);/);
  assert.match(source, /canvas\.addEventListener\('webglcontextlost', handleContextLost/);
  assert.match(source, /event\.preventDefault\(\)/);
  assert.match(source, /canvas\.addEventListener\('webglcontextrestored', handleContextRestored/);
  assert.match(source, /gl\.setClearColor\(0x050508, 0\)/);
  assert.match(source, /backgroundColor: '#050508', background: VIEWPORT_STUDIO_BACKGROUND/);
  assert.match(source, /get\(\)\.invalidate\(\);\s*loadRafId = window\.requestAnimationFrame\(/);
});

test('each lighting preset keeps the model outside Suspense and supplies lights on load and failure', () => {
  const source = readFileSync(new URL('../src/components/Viewport3D.tsx', import.meta.url), 'utf8');
  const lighting = source.match(/<StudioLightingErrorBoundary\b[\s\S]*?<\/StudioLightingErrorBoundary>/)?.[0];
  assert.ok(lighting);
  assert.doesNotMatch(lighting, /<Model\b/);
  // Evaluate the mounted JSX with the real preset and fallback components.
  // Only the environment loaders stand in for resources that require WebGL.
  const definitions = ts.createSourceFile('Viewport3D.tsx', source, ts.ScriptTarget.Latest)
    .statements.filter(node => (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node))
      && ['StudioLightingFallback', 'ViewportPresetLighting', 'StudioLightingErrorBoundary'].includes(node.name?.text))
    .map(node => source.slice(node.pos, node.end)).join('\n');
  const { outputText } = ts.transpileModule(`${definitions}\n(floorY, lightingPreset) => (${lighting})`, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
  });
  const StudioLighting = () => null;
  const Environment = () => null;
  const render = vm.runInNewContext(outputText, { React, StudioLighting, Environment });
  for (const preset of ['studio', 'soft', 'dramatic']) {
    const element = render(-2, preset);
    const boundary = new element.type(element.props);
    const suspense = boundary.render();
    assert.equal(suspense.type, React.Suspense);
    const active = suspense.props.children;
    assert.equal(active.props.preset, preset);
    assert.equal(active.props.floorY, -2);
    const rig = active.type(active.props);
    if (preset === 'studio') {
      assert.equal(rig.type, StudioLighting);
      assert.equal(rig.props.floorY, -2);
    } else {
      assert.ok(React.Children.toArray(rig.props.children).some(light => light.type === Environment));
    }
    boundary.state = element.type.getDerivedStateFromError(new Error('HDR unavailable'));
    for (const fallback of [suspense.props.fallback, boundary.render()]) {
      assert.equal(fallback.props.preset, preset);
      assert.equal(fallback.props.floorY, -2);
      const lights = React.Children.toArray(fallback.type(fallback.props).props.children);
      assert.ok(lights.some(light => light.type === 'directionalLight' && light.props.intensity > 0));
      assert.ok(lights.every(light => typeof light.type === 'string'), 'fallback lights must not need the HDR loader');
    }
  }
});

test('App.tsx openProjectFile preserves batch child document name and does not leak Groups archives into root sidebar', () => {
  const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  const match = appSource.match(/await useProjectStore\.getState\(\)\.importProject\(file\);\s*if \(savedPath\) \{([\s\S]*?)\n      \}/);
  assert.ok(match, 'expected savedPath handling block in App.tsx openProjectFile');
  const block = ts.transpileModule(`(() => { ${match[1]} })()`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  function runCase({ importedName, fileName, savedPath }) {
    let state = { projectName: importedName };
    const remembered = [];
    vm.runInNewContext(block, {
      file: { name: fileName },
      savedPath,
      useProjectStore: {
        getState: () => state,
        setState: patch => { state = { ...state, ...patch }; },
      },
      useProjectLibraryStore: {
        getState: () => ({ remember: path => remembered.push(path) }),
      },
    });
    return { state, remembered };
  }

  // Batch child inside Windows Groups path keeps document.name and is NOT remembered in root library.
  const batchWin = runCase({
    importedName: 'warhammer soldier — cracked black plate helmet',
    fileName: 'project.genie3d',
    savedPath: 'C:\\Users\\filip\\Projects\\Groups\\d72b6d28\\items\\item-1\\attempt-0002\\project.genie3d',
  });
  assert.equal(batchWin.state.projectName, 'warhammer soldier — cracked black plate helmet');
  assert.deepEqual(batchWin.remembered, []);

  // Forward-slash /groups/ path (case-insensitive) is also excluded from root library.
  const batchPosix = runCase({
    importedName: 'Panda miniature',
    fileName: 'project.genie3d',
    savedPath: '/tmp/projects/groups/abc123/attempt-0001/project.genie3d',
  });
  assert.equal(batchPosix.state.projectName, 'Panda miniature');
  assert.deepEqual(batchPosix.remembered, []);

  // Regular project with generic "Untitled" name falls back to filename stem and IS remembered.
  const untitledRegular = runCase({
    importedName: 'Untitled project',
    fileName: 'Crystal Dragon.genie3d',
    savedPath: 'C:\\Users\\filip\\Projects\\Crystal Dragon.genie3d',
  });
  assert.equal(untitledRegular.state.projectName, 'Crystal Dragon');
  assert.deepEqual(untitledRegular.remembered, ['C:\\Users\\filip\\Projects\\Crystal Dragon.genie3d']);

  // Regular project with empty name falls back to filename stem and IS remembered.
  const blankRegular = runCase({
    importedName: '   ',
    fileName: 'SavedCar.genie3d',
    savedPath: 'C:\\Users\\filip\\Projects\\SavedCar.genie3d',
  });
  assert.equal(blankRegular.state.projectName, 'SavedCar');
  assert.deepEqual(blankRegular.remembered, ['C:\\Users\\filip\\Projects\\SavedCar.genie3d']);

  // Regular project with meaningful document name preserves it and IS remembered.
  const namedRegular = runCase({
    importedName: 'Stylized Mech',
    fileName: 'mech_v2.genie3d',
    savedPath: 'C:\\Users\\filip\\Projects\\mech_v2.genie3d',
  });
  assert.equal(namedRegular.state.projectName, 'Stylized Mech');
  assert.deepEqual(namedRegular.remembered, ['C:\\Users\\filip\\Projects\\mech_v2.genie3d']);
});
