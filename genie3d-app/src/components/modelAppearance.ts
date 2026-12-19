import * as THREE from 'three';
import type { PreviewMaterialPreset } from '../features/phone/workspaceProtocol';

const surfaceMaps = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'bumpMap', 'alphaMap'] as const;
type SurfaceMaps = Partial<Pick<THREE.MeshStandardMaterial, typeof surfaceMaps[number]>>;
type DisplayMaterial = THREE.MeshStandardMaterial | THREE.MeshBasicMaterial;

function hasSurfaceMap(material: SurfaceMaps) {
  return surfaceMaps.some(key => material[key]);
}

/** Inspect the loaded asset, rather than the settings used by its last job. */
export function hasModelAppearance(root: THREE.Object3D) {
  let available = false;
  root.traverse(object => {
    if (!(object instanceof THREE.Mesh)) return;
    for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
      const standard = material as THREE.MeshStandardMaterial;
      if (hasSurfaceMap(standard)
        || (standard.vertexColors && object.geometry.getAttribute('color'))
        || material.name.startsWith('Mat_')) available = true;
    }
  });
  return available;
}

/** Preview overrides must never become the source for a later preset or export.
 * The snapshots share textures with the loader and are never sent to the GPU. */
export class ViewportMaterials {
  private readonly originals = new WeakMap<THREE.Material, DisplayMaterial>();

  cloneForExport(material: THREE.Material) {
    const copy = (this.originals.get(material) ?? material).clone();
    if ('wireframe' in copy) copy.wireframe = false;
    return copy;
  }

  // Reattach hidden textures so disposeScene can release them with the model.
  restoreMaps(material: THREE.Material) {
    const original = this.originals.get(material);
    if (original) this.setMaps(material as DisplayMaterial, original, true);
  }

  private setMaps(material: SurfaceMaps, original: SurfaceMaps, visible: boolean) {
    for (const key of surfaceMaps) {
      if (key in original) material[key] = visible ? original[key] : null;
    }
  }

  sync(root: THREE.Object3D, showTexture: boolean, wireframe: boolean, preset: PreviewMaterialPreset, tintHex: string | null) {
    const tint = tintHex ? new THREE.Color(tintHex) : null;
    const clay = preset === 'clay' || (preset === 'original' && !showTexture);
    const useTextures = showTexture && !clay;
    const seen = new Set<THREE.Material>();
    root.traverse(object => {
      if (!(object instanceof THREE.Mesh)) return;
      for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
        if (seen.has(material)) continue;
        seen.add(material);
        if (!(material instanceof THREE.MeshStandardMaterial || material instanceof THREE.MeshBasicMaterial)) continue;
        let source = this.originals.get(material);
        if (!source) {
          source = material.clone();
          this.originals.set(material, source);
        }
        this.setMaps(material, source, useTextures);
        material.wireframe = wireframe;
        if (tint) material.color.copy(tint);
        else if (clay) material.color.set('#9ca3af');
        else material.color.copy(source.color);
        material.opacity = clay ? 1 : source.opacity;
        material.transparent = clay ? false : source.transparent;
        material.depthWrite = clay ? true : source.depthWrite;
        material.vertexColors = useTextures && source.vertexColors;
        if (material instanceof THREE.MeshStandardMaterial && source instanceof THREE.MeshStandardMaterial) {
          material.roughness = clay ? 0.65 : preset === 'matte' ? 0.92 : preset === 'gloss' ? 0.16 : source.roughness;
          material.metalness = clay ? 0.05 : preset === 'matte' ? 0.02 : preset === 'gloss' ? 0.25 : source.metalness;
          if (clay) material.emissive.set(0);
          else material.emissive.copy(source.emissive);
        }
        material.needsUpdate = true;
      }
    });
  }
}
