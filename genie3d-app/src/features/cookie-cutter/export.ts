import { invoke, isTauri } from '@tauri-apps/api/core';
import { BufferGeometry, BufferAttribute, Mesh, MeshStandardMaterial } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { binaryStl } from './geometry';
import type { CutterMesh } from './geometry';
export interface CutterSlicer { id: string; name: string; path: string | null; installed: boolean; preferred_format: string }
export function safeStem(name: string) { return (Array.from(name, c => c.charCodeAt(0) < 32 ? ' ' : c).join('').replace(/[<>:"/\\|?*]/g, ' ').replace(/[. ]+$/, '').trim().slice(0, 75) || 'Cookie cutter'); }
export async function saveCutterBlob(blob: Blob, name: string, extension: string): Promise<string | null> {
  if (isTauri()) {
    const path = await invoke<string | null>('pick_save_path', { defaultName: safeStem(name), extension, filterName: `Cookie cutter ${extension.toUpperCase()}`, defaultFolder: null });
    if (!path) return null;
    await invoke('atomic_write_file', { path, data: Array.from(new Uint8Array(await blob.arrayBuffer())) }); return path;
  }
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = `${safeStem(name)}.${extension}`; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000); return link.download;
}
export function cutterStlBlob(mesh: CutterMesh) { return new Blob([binaryStl(mesh)], { type: 'model/stl' }); }
export async function cutterGlb(mesh: CutterMesh): Promise<Blob> {
  // Existing upload/export expects metres, glTF Y-up. Backend auto-level restores Z-up and scales to mm.
  const positions = new Float32Array(mesh.positions.length);
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = mesh.positions[i] / 1000; positions[i + 1] = mesh.positions[i + 2] / 1000; positions[i + 2] = -mesh.positions[i + 1] / 1000;
  }
  const geometry = new BufferGeometry(); geometry.setAttribute('position', new BufferAttribute(positions, 3)); geometry.setIndex(new BufferAttribute(new Uint32Array(mesh.indices), 1));
  const material = new MeshStandardMaterial();
  try {
    const buffer = await new GLTFExporter().parseAsync(new Mesh(geometry, material), { binary: true });
    if (!(buffer instanceof ArrayBuffer)) throw new Error('Could not prepare the cutter for export.');
    return new Blob([buffer], { type: 'model/gltf-binary' });
  } finally { geometry.dispose(); material.dispose(); }
}
export async function exportCutter3mf(mesh: CutterMesh, name: string, signal: AbortSignal, destination?: string): Promise<string | null> {
  let path = destination;
  if (!path) {
    if (!isTauri()) throw new Error('3MF export needs the desktop app. STL and SVG can be downloaded here.');
    path = await invoke<string | null>('pick_save_path', { defaultName: safeStem(name), extension: '3mf', filterName: '3MF print package', defaultFolder: null }) ?? undefined;
    if (!path) return null;
  }
  if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
  const form = new FormData(); form.append('mesh', await cutterGlb(mesh), 'cookie-cutter.glb');
  form.append('format', '3mf'); form.append('units', 'mm'); form.append('apply_transforms', 'true'); form.append('auto_level', 'true'); form.append('repair', 'false'); form.append('destination_path', path);
  const response = await fetch('http://127.0.0.1:8765/export/upload', { method: 'POST', body: form, signal });
  const result = await response.json();
  if (!response.ok || result.status !== 'completed' || typeof result.path !== 'string' || !(result.size_bytes > 0)) throw new Error(typeof result.detail === 'string' ? result.detail : 'The cutter export was not confirmed.');
  return result.path;
}
export async function sendCutterToSlicer(mesh: CutterMesh, name: string, slicer: CutterSlicer, signal: AbortSignal): Promise<string | null> {
  if (!isTauri() || !slicer.installed || !slicer.path) throw new Error('Choose an installed slicer in the desktop app.');
  // Let the user choose the export location; do not overwrite a previous export silently.
  const path = slicer.preferred_format === '3mf' ? await exportCutter3mf(mesh, name, signal) : await saveCutterBlob(cutterStlBlob(mesh), name, 'stl');
  if (path && !signal.aborted) await invoke('launch_slicer', { executablePath: slicer.path, filePath: path });
  return path;
}
