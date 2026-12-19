import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import type { Preview3DMetadata, PreviewEditState } from './workspaceProtocol.ts';
import {
  DEFAULT_PREVIEW_EDIT_STATE,
  PREVIEW_3D_MAX_BYTES,
  sanitizePreviewEditState,
} from './workspaceProtocol.ts';
import { disposeScene } from '../../components/disposeScene.ts';

const PREVIEW_TARGET_BYTES = 2_621_440; // 2.5 MiB

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
}

export function countGlbTrianglesFromBytes(glbBytes: Uint8Array): number {
  try {
    if (glbBytes.byteLength < 20) return 0;
    const view = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
    if (view.getUint32(0, true) !== 0x46546c67) return 0; // 'glTF'
    const jsonChunkLen = view.getUint32(12, true);
    const jsonChunkType = view.getUint32(16, true);
    if (jsonChunkType !== 0x4e4f534a || 20 + jsonChunkLen > glbBytes.byteLength) return 0;
    const jsonText = new TextDecoder().decode(glbBytes.subarray(20, 20 + jsonChunkLen));
    const gltf = JSON.parse(jsonText) as {
      meshes?: Array<{ primitives?: Array<{ indices?: number; attributes?: { POSITION?: number } }> }>;
      accessors?: Array<{ count?: number }>;
    };
    const accessors = gltf.accessors || [];
    let triangles = 0;
    for (const mesh of gltf.meshes || []) {
      for (const prim of mesh.primitives || []) {
        const accIdx = prim.indices ?? prim.attributes?.POSITION;
        if (typeof accIdx === 'number' && accessors[accIdx]?.count) {
          triangles += Math.floor((accessors[accIdx].count || 0) / 3);
        }
      }
    }
    return triangles;
  } catch {
    return 0;
  }
}

async function downscaleTexture(texture: THREE.Texture, maxEdgePx: number, quality: number): Promise<THREE.Texture> {
  const img = texture.image as (HTMLImageElement | HTMLCanvasElement | ImageBitmap | undefined);
  if (!img || typeof document === 'undefined') return texture;
  const srcW = ('naturalWidth' in img ? img.naturalWidth : 0) || img.width || 0;
  const srcH = ('naturalHeight' in img ? img.naturalHeight : 0) || img.height || 0;
  if (!srcW || !srcH) return texture;

  const scale = Math.min(1, maxEdgePx / Math.max(srcW, srcH));
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = dstW;
  canvas.height = dstH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return texture;
  ctx.drawImage(img as CanvasImageSource, 0, 0, dstW, dstH);
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) return texture;
  const bitmap = await createImageBitmap(blob);
  const next = new THREE.CanvasTexture(bitmap as unknown as HTMLCanvasElement);
  next.flipY = texture.flipY;
  next.colorSpace = texture.colorSpace;
  next.wrapS = texture.wrapS;
  next.wrapT = texture.wrapT;
  next.needsUpdate = true;
  return next;
}

function quantizeDecimateGeometry(geometry: THREE.BufferGeometry, targetTriangles: number): THREE.BufferGeometry {
  const nonIndexed = geometry.index ? geometry.toNonIndexed() : geometry.clone();
  const pos = nonIndexed.getAttribute('position');
  if (!pos) return nonIndexed;
  const triCount = Math.floor(pos.count / 3);
  if (triCount <= targetTriangles || targetTriangles < 4) return nonIndexed;

  const stride = Math.max(2, Math.ceil(triCount / targetTriangles));
  const keptIndices: number[] = [];
  for (let t = 0; t < triCount; t += stride) {
    const base = t * 3;
    keptIndices.push(base, base + 1, base + 2);
  }
  const out = new THREE.BufferGeometry();
  for (const attrName of Object.keys(nonIndexed.attributes)) {
    const attr = nonIndexed.getAttribute(attrName);
    const itemSize = attr.itemSize;
    const srcArr = attr.array as Float32Array;
    const nextArr = new Float32Array(keptIndices.length * itemSize);
    for (let i = 0; i < keptIndices.length; i++) {
      const srcIdx = keptIndices[i] * itemSize;
      for (let k = 0; k < itemSize; k++) {
        nextArr[i * itemSize + k] = srcArr[srcIdx + k];
      }
    }
    out.setAttribute(attrName, new THREE.BufferAttribute(nextArr, itemSize));
  }
  nonIndexed.dispose();
  if (!out.getAttribute('normal')) out.computeVertexNormals();
  return out;
}

async function exportSceneAsGlb(scene: THREE.Group): Promise<Uint8Array<ArrayBuffer>> {
  const exporter = new GLTFExporter();
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    exporter.parse(
      scene,
      result => {
        if (result instanceof ArrayBuffer) resolve(result);
        else reject(new Error('GLTFExporter did not return binary GLB.'));
      },
      err => reject(err),
      { binary: true },
    );
  });
  return new Uint8Array(buffer);
}

export async function buildCompactPreview3d(params: {
  id: string;
  revision: number;
  editState?: PreviewEditState;
  sourceBlob: Blob;
  apiBase?: string;
  maxFaces?: number;
  maxEdgePx?: number;
}): Promise<{ meta: Preview3DMetadata; bytes: Uint8Array<ArrayBuffer> }> {
  const safeId = (params.id || 'preview').slice(0, 128);
  const safeRevision = Math.max(0, Math.floor(params.revision));
  const editState = sanitizePreviewEditState(params.editState ?? DEFAULT_PREVIEW_EDIT_STATE);
  const maxFaces = params.maxFaces ?? 20000;
  const maxEdgePx = params.maxEdgePx ?? 1024;

  // 1. Try backend PyMeshLab + pygltflib decimation first when API is reachable
  if (params.apiBase) {
    try {
      const form = new FormData();
      form.append('mesh', params.sourceBlob, `${safeId}.glb`);
      form.append('max_faces', String(maxFaces));
      form.append('max_edge_px', String(maxEdgePx));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45000);
      try {
        const res = await fetch(`${params.apiBase.replace(/\/+$/, '')}/preview3d`, {
          method: 'POST',
          body: form,
          signal: controller.signal,
        });
        if (res.ok) {
          const buf = await res.arrayBuffer();
          const bytes = new Uint8Array(buf);
          if (bytes.byteLength > 0 && bytes.byteLength <= PREVIEW_3D_MAX_BYTES) {
            const sha = await sha256Hex(bytes);
            const hdrTriangles = Number(res.headers.get('X-Genie-Preview-Triangles'));
            const triangles = Number.isSafeInteger(hdrTriangles) && hdrTriangles >= 0
              ? hdrTriangles
              : countGlbTrianglesFromBytes(bytes);
            const hdrEdge = Number(res.headers.get('X-Genie-Preview-Max-Edge'));
            return {
              meta: {
                id: safeId,
                revision: safeRevision,
                sha256: sha,
                size: bytes.byteLength,
                triangles,
                format: 'glb',
                ...(Number.isSafeInteger(hdrEdge) && hdrEdge > 0 ? { maxEdgePx: hdrEdge } : { maxEdgePx }),
                editState,
              },
              bytes,
            };
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Backend offline or busy — fall through to client-side Three.js fallback
    }
  }

  // 2. Offline / direct fallback: if source GLB already fits within 2.5 MiB target and <= 20k tris, return directly
  const sourceBytes = new Uint8Array(await params.sourceBlob.arrayBuffer());
  const sourceTriangles = countGlbTrianglesFromBytes(sourceBytes);
  const maxAllowedTriangles = Math.min(maxFaces, 20_000);
  if (
    sourceBytes.byteLength > 0 &&
    sourceBytes.byteLength <= PREVIEW_TARGET_BYTES &&
    sourceTriangles > 0 &&
    sourceTriangles <= maxAllowedTriangles
  ) {
    const sha = await sha256Hex(sourceBytes);
    return {
      meta: {
        id: safeId,
        revision: safeRevision,
        sha256: sha,
        size: sourceBytes.byteLength,
        triangles: sourceTriangles,
        format: 'glb',
        maxEdgePx,
        editState,
      },
      bytes: sourceBytes,
    };
  }

  // 3. Three.js texture downscale + geometry budget reduction fallback
  const loader = new GLTFLoader();
  const gltf = await loader.parseAsync(sourceBytes.buffer.slice(0), '');
  const root = gltf.scene;
  const createdTextures: THREE.Texture[] = [];
  let best: { bytes: Uint8Array<ArrayBuffer>; triangles: number; maxEdgePx: number } | null =
    sourceBytes.byteLength > 0 &&
    sourceBytes.byteLength <= PREVIEW_3D_MAX_BYTES &&
    sourceTriangles > 0 &&
    sourceTriangles <= maxAllowedTriangles
      ? { bytes: sourceBytes, triangles: sourceTriangles, maxEdgePx }
      : null;
  try {
    const ladder: Array<{ edge: number; quality: number; faces: number }> = [
      { edge: Math.min(maxEdgePx, 1024), quality: 0.80, faces: maxAllowedTriangles },
      { edge: 512, quality: 0.72, faces: Math.min(maxAllowedTriangles, 12000) },
      { edge: 256, quality: 0.62, faces: Math.min(maxAllowedTriangles, 6000) },
    ];

    for (const step of ladder) {
      const meshes: THREE.Mesh[] = [];
      root.traverse(obj => { if (obj instanceof THREE.Mesh) meshes.push(obj); });
      for (const mesh of meshes) {
        const pos = mesh.geometry.getAttribute('position');
        const currentTris = mesh.geometry.index
          ? Math.floor(mesh.geometry.index.count / 3)
          : pos
            ? Math.floor(pos.count / 3)
            : sourceTriangles;
        if (currentTris > step.faces) {
          const prevGeo = mesh.geometry;
          mesh.geometry = quantizeDecimateGeometry(prevGeo, step.faces);
          prevGeo.dispose();
        }
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of mats) {
          if (mat instanceof THREE.MeshStandardMaterial && mat.map) {
            const down = await downscaleTexture(mat.map, step.edge, step.quality);
            if (down !== mat.map) {
              createdTextures.push(down);
              mat.map = down;
              mat.needsUpdate = true;
            }
          }
        }
      }

      const exported = await exportSceneAsGlb(root);
      const exportedTris = countGlbTrianglesFromBytes(exported);
      if (exported.byteLength > 0 && exportedTris <= maxAllowedTriangles && (!best || exported.byteLength < best.bytes.byteLength)) {
        best = {
          bytes: exported,
          triangles: exportedTris,
          maxEdgePx: step.edge,
        };
      }
      if (exported.byteLength > 0 && exported.byteLength <= PREVIEW_TARGET_BYTES && exportedTris <= maxAllowedTriangles) {
        const sha = await sha256Hex(exported);
        return {
          meta: {
            id: safeId,
            revision: safeRevision,
            sha256: sha,
            size: exported.byteLength,
            triangles: exportedTris,
            format: 'glb',
            maxEdgePx: step.edge,
            editState,
          },
          bytes: exported,
        };
      }
    }
    if (best && best.bytes.byteLength > 0 && best.bytes.byteLength <= PREVIEW_3D_MAX_BYTES && best.triangles <= maxAllowedTriangles) {
      const sha = await sha256Hex(best.bytes);
      return {
        meta: {
          id: safeId,
          revision: safeRevision,
          sha256: sha,
          size: best.bytes.byteLength,
          triangles: best.triangles,
          format: 'glb',
          maxEdgePx: best.maxEdgePx,
          editState,
        },
        bytes: best.bytes,
      };
    }
    throw new Error('Could not compact 3D preview under the 3.5 MiB mobile ceiling.');
  } finally {
    createdTextures.forEach(t => t.dispose());
    disposeScene(root);
  }
}

export async function buildImpostorPreview3d(params: {
  id: string;
  revision: number;
  editState?: PreviewEditState;
  sourceBlob: Blob;
  apiBase: string;
  quality?: 'fast' | 'studio';
  includeNormals?: boolean;
}): Promise<{ meta: Preview3DMetadata; bytes: Uint8Array<ArrayBuffer> }> {
  const safeId = (params.id || 'preview').slice(0, 128);
  const safeRevision = Math.max(0, Math.floor(params.revision));
  const editState = sanitizePreviewEditState(params.editState ?? DEFAULT_PREVIEW_EDIT_STATE);
  const form = new FormData();
  form.append('mesh', params.sourceBlob, `${safeId}.glb`);
  form.append('quality', params.quality ?? 'fast');
  form.append('include_normals', String(params.includeNormals ?? true));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch(`${params.apiBase.replace(/\/+$/, '')}/preview3d/impostor`, {
      method: 'POST',
      body: form,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Impostor bake failed (${res.status})`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    const sha = await sha256Hex(bytes);
    const triangles = Number(res.headers.get('X-Genie-Preview-Triangles')) || 0;
    const gridSize = Number(res.headers.get('X-Genie-Preview-Grid-Size')) || 8;
    const cellPx = Number(res.headers.get('X-Genie-Preview-Cell-Px')) || 256;
    const hasNormals = res.headers.get('X-Genie-Preview-Has-Normals') !== '0';
    return {
      meta: {
        id: safeId,
        revision: safeRevision,
        sha256: sha,
        size: bytes.byteLength,
        triangles,
        format: 'octa_atlas_v1',
        gridSize,
        cellPx,
        hasNormals,
        editState,
      },
      bytes,
    };
  } finally {
    clearTimeout(timer);
  }
}
