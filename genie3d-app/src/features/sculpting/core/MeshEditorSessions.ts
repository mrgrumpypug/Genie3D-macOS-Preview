import * as THREE from 'three';
import { SceneHistory } from './SceneHistory';
import { useProjectStore } from '../../../store/useProjectStore';

export interface MeshEditorSession {
  root: THREE.Group;
  history: SceneHistory;
  textureMaps: WeakMap<THREE.Material, THREE.Texture | null>;
  originalUrl: string;
}

const sessions = new Map<string, MeshEditorSession>();

export function getMeshEditorSession(id?: string | null): MeshEditorSession | undefined {
  return id ? sessions.get(id) : undefined;
}

export function keepMeshEditorSession(id: string, session: MeshEditorSession): boolean {
  const artifact = useProjectStore.getState().meshVersions.find(mesh => mesh.id === id);
  if (!artifact || artifact.glbUrl !== session.originalUrl) return false;
  sessions.set(id, session);
  return true;
}

function disposeSession(session: MeshEditorSession) {
  session.history.dispose();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  session.root.traverse(object => {
    if (!(object instanceof THREE.Mesh)) return;
    object.geometry.dispose();
    for (const material of Array.isArray(object.material) ? object.material : [object.material]) {
      materials.add(material);
      const original = session.textureMaps.get(material);
      if (original) textures.add(original);
      for (const value of Object.values(material)) if (value instanceof THREE.Texture) textures.add(value);
    }
  });
  textures.forEach(texture => texture.dispose());
  materials.forEach(material => material.dispose());
}

// New/open projects invalidate sessions even if imported artifact IDs happen to match.
useProjectStore.subscribe(state => {
  for (const [id, session] of sessions) {
    if (!state.meshVersions.some(mesh => mesh.id === id && mesh.glbUrl === session.originalUrl)) {
      sessions.delete(id);
      disposeSession(session);
    }
  }
});
