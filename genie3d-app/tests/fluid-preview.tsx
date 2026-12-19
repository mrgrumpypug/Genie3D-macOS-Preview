// Dev-only synthetic fixture. No user files, backend or model launch needed.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { Viewport3D } from '../src/components/Viewport3D';
import { FluidEraserControls } from '../src/components/DevTools/FluidEraserControls';
import { MeshDiagnostics } from '../src/components/DevTools/metrics/MeshDiagnostics';
import { useDevStore } from '../src/store/useDevStore';
import { FluidWorkerClient } from '../src/features/sculpting/core/FluidWorkerClient';
import { packGeometry } from '../src/features/sculpting/core/fluidGeometry';
import '../src/styles/globals.css';

const root = new THREE.Group();
const textureCanvas = document.createElement('canvas'); textureCanvas.width = textureCanvas.height = 128;
const ctx = textureCanvas.getContext('2d')!;
for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { ctx.fillStyle = (x + y) % 2 ? '#83c5dd' : '#e4edf4'; ctx.fillRect(x * 16, y * 16, 16, 16); }
const texture = new THREE.CanvasTexture(textureCanvas); texture.colorSpace = THREE.SRGBColorSpace;
root.add(new THREE.Mesh(new THREE.SphereGeometry(1, 128, 96), new THREE.MeshStandardMaterial({ map: texture, roughness: 0.7 })));
const small = new THREE.Mesh(new THREE.BoxGeometry(0.65, 0.65, 0.65), new THREE.MeshStandardMaterial({ color: '#c993d6' }));
small.position.set(1.4, 0, -0.8); root.add(small);
const data = await new GLTFExporter().parseAsync(root, { binary: true }) as ArrayBuffer;
const url = URL.createObjectURL(new Blob([data], { type: 'model/gltf-binary' }));
useDevStore.getState().setFluidOptions({ fluidEraser: true });

export function Harness() {
  const metrics = useDevStore(s => s.metrics);
  const [checks, setChecks] = useState('Worker smoke check not run');
  const [interactionChecks, setInteractionChecks] = useState('Hold/cancel checks not run');
  const [flowChecks, setFlowChecks] = useState('Stroke flow checks not run');
  async function flow() {
    const canvas = document.querySelector('canvas')!;
    const capture = canvas.setPointerCapture;
    canvas.setPointerCapture = () => {};
    const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const idle = async () => {
      const deadline = performance.now() + 20000;
      while (useDevStore.getState().fluidBusy) {
        if (performance.now() > deadline) throw new Error('Stroke did not finish');
        await pause(30);
      }
      await pause(50);
    };
    const erase = [...document.querySelectorAll('button')].find(b => b.textContent?.startsWith('✂️'))!;
    if (!erase.classList.contains('active')) erase.click();
    useDevStore.getState().setFluidOptions({ fluidHoldToDeepen: false });
    await pause(100);
    const rect = canvas.getBoundingClientRect();
    const event = (type: string, x: number, y: number) => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 502, pointerType: 'mouse', button: 0,
      buttons: type === 'pointerup' ? 0 : 1, clientX: rect.left + rect.width * x, clientY: rect.top + rect.height * y,
    }));
    const undo = async () => {
      const button = document.querySelector<HTMLButtonElement>('button[data-tooltip="Undo (Ctrl+Z)"]')!;
      if (button.disabled) throw new Error('Missing undo entry');
      button.click(); await pause(50);
      return useDevStore.getState().metrics.triangleCount;
    };
    try {
      setFlowChecks('Checking empty-start drag and rapid taps…');
      event('pointerdown', 0.1, 0.2);
      if (!useDevStore.getState().fluidBusy) throw new Error('Empty-space press was not armed');
      for (let i = 0; i <= 20; i++) event('pointermove', 0.1 + 0.37 * i / 20, 0.2 + 0.32 * i / 20);
      event('pointerup', 0.47, 0.52); await idle();
      const cut = useDevStore.getState().metrics.triangleCount;
      const original = await undo();
      if (cut === original) throw new Error('Drag-in produced no cut');
      for (let i = 0; i < 3; i++) { event('pointerdown', 0.47, 0.52); event('pointerup', 0.47, 0.52); }
      await idle();
      const stages = [useDevStore.getState().metrics.triangleCount];
      for (let i = 0; i < 3; i++) stages.push(await undo());
      if (stages[3] !== original || new Set(stages).size !== 4) throw new Error(`Rapid taps lost or repeated stale geometry: ${stages}`);
      event('pointerdown', 0.47, 0.52); event('pointerup', 0.47, 0.52);
      event('pointerdown', 0.47, 0.52); event('pointerup', 0.47, 0.52);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await idle(); await pause(300);
      if (useDevStore.getState().metrics.triangleCount !== original) throw new Error('Cancelled pending tap replayed');
      setFlowChecks('Flow PASS — empty-start drag, 3 rapid taps / 3 undos, queued Escape rollback');
    } catch (error) { setFlowChecks(`Flow FAIL — ${error}`); }
    finally { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); canvas.setPointerCapture = capture; }
  }
  async function interactions() {
    const canvas = document.querySelector('canvas')!;
    const originalCapture = canvas.setPointerCapture;
    // Native pointer capture is covered by manual drag. Synthetic temporal tests
    // need a capture stub because browsers reject capture for untrusted pointers.
    canvas.setPointerCapture = () => {};
    const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const until = async (condition: () => boolean) => {
      const deadline = performance.now() + 15000;
      while (!condition()) { if (performance.now() > deadline) throw new Error('Interaction timeout'); await pause(30); }
    };
    const erase = [...document.querySelectorAll('button')].find(b => b.textContent?.startsWith('✂️'))!;
    if (!erase.classList.contains('active')) erase.click();
    useDevStore.getState().setFluidOptions({ fluidHoldToDeepen: true });
    await pause(100);
    const rect = canvas.getBoundingClientRect();
    const event = (type: string) => canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: 501, pointerType: 'mouse', button: 0,
      buttons: type === 'pointerup' ? 0 : 1, clientX: rect.left + rect.width * 0.47, clientY: rect.top + rect.height * 0.52,
    }));
    try {
      setInteractionChecks('Checking stationary hold…');
      event('pointerdown');
      if (!useDevStore.getState().fluidBusy) throw new Error('Synthetic pointer missed the sphere');
      await until(() => useDevStore.getState().metrics.validation === 'checking');
      const first = useDevStore.getState().metrics.triangleCount;
      await pause(1400);
      const deeper = useDevStore.getState().metrics.triangleCount;
      if (first === deeper) throw new Error('Holding did not update geometry');
      event('pointerup'); await until(() => !useDevStore.getState().fluidBusy);
      const committed = useDevStore.getState().metrics.triangleCount;
      setInteractionChecks('Checking Escape rollback…');
      event('pointerdown'); await pause(900);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await until(() => !useDevStore.getState().fluidBusy);
      if (useDevStore.getState().metrics.triangleCount !== committed) throw new Error('Escape did not restore geometry diagnostics');
      await pause(200);
      if (useDevStore.getState().metrics.triangleCount !== committed) throw new Error('Late result overwrote cancelled stroke');
      setInteractionChecks('Hold + Escape rollback PASS (synthetic timing; native drag checked separately)');
    } catch (error) { setInteractionChecks(`Interaction FAIL — ${error}`); }
    finally {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      canvas.setPointerCapture = originalCapture;
    }
  }
  async function smoke() {
    const client = new FluidWorkerClient();
    try {
      const geometry = new THREE.SphereGeometry(1, 32, 24);
      await client.request({ type: 'init', geometry: packGeometry(geometry), segments: 32, preserveUVs: true, interiorMaterial: 1 });
      const cut = await client.request({ type: 'cut', samples: [{ point: [0, 0, 1], radius: 0.4, breakBefore: true }] });
      const final = await client.request({ type: 'finish' });
      if (!cut.geometry?.uvs || !final.triangles) throw new Error('Missing geometry or UVs');
      setChecks(`Worker PASS — ${final.triangles} triangles, ${cut.elapsedMs.toFixed(1)} ms cut`);
      geometry.dispose();
    } catch (e) { setChecks(`Worker FAIL — ${e}`); }
    finally { client.dispose(); }
  }
  return <div style={{ height: '100vh', display: 'flex', background: '#080e18', color: '#d8e5ef' }}>
    <div style={{ flex: 1, minWidth: 0 }}><Viewport3D glbUrl={url} jobId="synthetic-test" hasTexture originalFileName="synthetic-test.glb" /></div>
    <aside style={{ width: 310, padding: 14, overflow: 'auto' }}>
      <h3>Fluid eraser test fixture</h3><p style={{ fontSize: 12 }}>Choose ✂️, then carve the sphere. Test Undo, textures, wireframe, holds, Escape and the smaller rear cube.</p>
      <FluidEraserControls /><MeshDiagnostics metrics={metrics} />
      <button onClick={smoke} style={{ padding: 8, marginTop: 12 }}>Run worker smoke check</button>
      <p role="status" style={{ fontSize: 12 }}>{checks}</p>
      <button onClick={interactions} style={{ padding: 8 }}>Run hold/cancel checks</button>
      <p role="status" style={{ fontSize: 12 }}>{interactionChecks}</p>
      <button onClick={flow} style={{ padding: 8 }}>Run stroke flow checks</button>
      <p role="status" style={{ fontSize: 12 }}>{flowChecks}</p>
    </aside>
  </div>;
}
createRoot(document.getElementById('root')!).render(<Harness />);
