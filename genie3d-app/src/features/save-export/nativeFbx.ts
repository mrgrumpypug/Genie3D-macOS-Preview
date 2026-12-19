import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { disposeScene } from '../../components/disposeScene';
import { calibrationMeters, surfaceDocumentOf } from '../surfaces/portability';

export interface FbxMesh {
  name: string;
  materialName?: string;
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  indices: number[];
  color: number[];
  opacity: number;
  roughness?: number;
  metalness?: number;
  texture?: string;
  wrapS: number;
  wrapT: number;
}

function texturePng(texture: THREE.Texture): string {
  const image = texture.image as CanvasImageSource & { width: number; height: number };
  if (!image?.width || !image.height) throw new Error('The base-color texture could not be read for FBX export.');
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not prepare the FBX texture.');
  context.drawImage(image, 0, 0);
  return canvas.toDataURL('image/png').split(',')[1];
}

/** Bake static scene placement and split material groups without modifying the live editor. */
export function collectFbxMeshes(scene: THREE.Object3D, encodeTexture = texturePng): FbxMesh[] {
  scene.updateMatrixWorld(true);
  const physicalScale = calibrationMeters(surfaceDocumentOf(scene));
  const meshes: FbxMesh[] = [];
  const textureCache = new Map<THREE.Texture, string>();
  scene.traverseVisible(object => {
    if (!(object instanceof THREE.Mesh)) return;
    if (object instanceof THREE.SkinnedMesh || object.geometry.morphAttributes.position?.length || object instanceof THREE.InstancedMesh) {
      throw new Error('FBX export supports static meshes. Bake skinning, morphs or instances before exporting.');
    }
    const geometry = object.geometry.clone();
    try {
      if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
      geometry.applyMatrix4(object.matrixWorld);
      if (physicalScale !== 1) geometry.scale(physicalScale, physicalScale, physicalScale);
      const position = geometry.getAttribute('position');
      const normal = geometry.getAttribute('normal');
      if (!position) throw new Error('The mesh has no positions to export.');
      const uv = geometry.getAttribute('uv');
      const color = geometry.getAttribute('color');
      const index = geometry.getIndex();
      const count = index?.count ?? position.count;
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      const groups = Array.isArray(object.material) ? geometry.groups : [{ start: 0, count, materialIndex: 0 }];
      for (const group of groups) {
        const material = materials[group.materialIndex ?? 0] as THREE.MeshStandardMaterial | undefined;
        if (!material?.visible) continue;
        const start = Math.max(group.start, geometry.drawRange.start);
        const end = Math.min(group.start + group.count, geometry.drawRange.start + geometry.drawRange.count, count);
        if (end <= start) continue;
        if (start % 3 || (end - start) % 3) throw new Error('FBX export requires complete triangles.');
        const map = material.map;
        if (map && (!uv || (map.channel ?? 0) !== 0)) throw new Error('FBX base-color textures require the first UV channel.');
        if (map && (map.wrapS === THREE.MirroredRepeatWrapping || map.wrapT === THREE.MirroredRepeatWrapping)) throw new Error('FBX export does not support mirrored texture wrapping.');
        if (map) map.updateMatrix();
        const mesh: FbxMesh = {
          name: object.name || material.name || `Mesh_${meshes.length + 1}`,
          ...(material.name ? { materialName: material.name } : {}),
          positions: [], normals: [], uvs: [], colors: [], indices: [],
          color: material.color ? material.color.toArray() : [1, 1, 1], opacity: material.opacity,
          ...(typeof material.roughness === 'number' && Number.isFinite(material.roughness) ? { roughness: material.roughness } : {}),
          ...(typeof material.metalness === 'number' && Number.isFinite(material.metalness) ? { metalness: material.metalness } : {}),
          wrapS: map?.wrapS === THREE.ClampToEdgeWrapping ? 1 : 0, wrapT: map?.wrapT === THREE.ClampToEdgeWrapping ? 1 : 0,
        };
        const remap = new Map<number, number>();
        const coord = new THREE.Vector2();
        for (let i = start; i < end; i++) {
          const source = index ? index.getX(i) : i;
          let target = remap.get(source);
          if (target === undefined) {
            target = remap.size;
            remap.set(source, target);
            mesh.positions.push(position.getX(source), position.getY(source), position.getZ(source));
            mesh.normals.push(normal.getX(source), normal.getY(source), normal.getZ(source));
            if (uv) {
              coord.set(uv.getX(source), uv.getY(source));
              if (map) coord.applyMatrix3(map.matrix);
              // glTF image/UV origin is top-left; FBX uses bottom-left.
              mesh.uvs.push(coord.x, map?.flipY ? coord.y : 1 - coord.y);
            }
            if (color && material.vertexColors) {
              const rgb = new THREE.Color(color.getX(source), color.getY(source), color.getZ(source)).convertLinearToSRGB();
              mesh.colors.push(rgb.r, rgb.g, rgb.b, color.itemSize > 3 ? color.getW(source) : 1);
            }
          }
          mesh.indices.push(target);
        }
        // Baking a reflection reverses winding; normals already use the inverse transpose.
        if (object.matrixWorld.determinant() < 0) {
          for (let i = 0; i < mesh.indices.length; i += 3) [mesh.indices[i + 1], mesh.indices[i + 2]] = [mesh.indices[i + 2], mesh.indices[i + 1]];
        }
        if (map) {
          let encoded = textureCache.get(map);
          if (!encoded) { encoded = encodeTexture(map); textureCache.set(map, encoded); }
          mesh.texture = encoded;
        }
        meshes.push(mesh);
      }
    } finally { geometry.dispose(); }
  });
  if (!meshes.length) throw new Error('There are no visible triangles to export.');
  return meshes;
}

export async function exportNativeFbx(blob: Blob, destination: string, units: string, signal: AbortSignal, unique = false) {
  if (!isTauri()) throw new Error('FBX export is available in the Genie 3D desktop app.');
  const gltf = await new GLTFLoader().parseAsync(await blob.arrayBuffer(), '');
  try {
    signal.throwIfAborted();
    const meshes = collectFbxMeshes(gltf.scene);
    signal.throwIfAborted();
    return await invoke<{ status: string; path: string; size_bytes: number; duration_sec: number }>('export_fbx', { meshes, destination, units, unique });
  } finally {
    for (const scene of gltf.scenes) disposeScene(scene);
  }
}
