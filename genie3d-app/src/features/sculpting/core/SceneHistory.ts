import * as THREE from 'three';

interface MeshState {
  mesh: THREE.Mesh; parent: THREE.Object3D; geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[]; matrix: THREE.Matrix4; visible: boolean;
}

/** Scene membership and geometry must undo together when splitting objects. */
export class SceneHistory {
  private states: MeshState[][] = [];
  private index = -1;
  get canUndo() { return this.index > 0; }
  get canRedo() { return this.index < this.states.length - 1; }
  record(root: THREE.Object3D) {
    const previous = this.states[this.index];
    if (previous) {
      const meshes: THREE.Mesh[] = [];
      root.traverse(o => { if (o instanceof THREE.Mesh && o.parent) meshes.push(o); });
      const equal = (a: ArrayLike<number> | undefined, b: ArrayLike<number> | undefined) =>
        a === b || Boolean(a && b && a.length === b.length && Array.prototype.every.call(a, (n: number, i: number) => n === b[i]));
      if (meshes.length === previous.length && meshes.every((mesh, i) => {
        const entry = previous[i];
        mesh.updateMatrix();
        return mesh === entry.mesh && mesh.parent === entry.parent && mesh.visible === entry.visible
          && mesh.matrix.equals(entry.matrix)
          && equal(mesh.geometry.getAttribute('position')?.array, entry.geometry.getAttribute('position')?.array)
          && equal(mesh.geometry.index?.array, entry.geometry.index?.array)
          && JSON.stringify(mesh.geometry.groups) === JSON.stringify(entry.geometry.groups);
      })) return false;
    }
    this.states.splice(this.index + 1).forEach(state => this.free(state));
    const state: MeshState[] = [];
    root.traverse(object => {
      if (object instanceof THREE.Mesh && object.parent) {
        object.updateMatrix();
        state.push({ mesh: object, parent: object.parent, geometry: object.geometry.clone(),
          material: Array.isArray(object.material) ? [...object.material] : object.material,
          matrix: object.matrix.clone(), visible: object.visible });
      }
    });
    this.states.push(state); this.index++;
    const bytes = () => this.states.reduce((total, entries) => total + entries.reduce((sum, entry) => sum
      + Object.values(entry.geometry.attributes).reduce((n, a) => n + a.array.byteLength, 0)
      + (entry.geometry.index?.array.byteLength ?? 0), 0), 0);
    while (this.states.length > 2 && (this.states.length > 33 || bytes() > 128 * 1024 * 1024)) {
      this.free(this.states.splice(1, 1)[0]); this.index--;
    }
    return true;
  }
  undo(root: THREE.Object3D) { if (!this.canUndo) return false; this.restore(root, --this.index); return true; }
  redo(root: THREE.Object3D) { if (!this.canRedo) return false; this.restore(root, ++this.index); return true; }
  private restore(root: THREE.Object3D, index: number) {
    const state = this.states[index];
    const keep = new Set(state.map(s => s.mesh));
    const remove: THREE.Mesh[] = [];
    root.traverse(o => { if (o instanceof THREE.Mesh && !keep.has(o)) remove.push(o); });
    remove.forEach(mesh => { mesh.removeFromParent(); mesh.geometry.dispose(); });
    for (const entry of state) {
      entry.parent.add(entry.mesh);
      entry.mesh.geometry.dispose(); entry.mesh.geometry = entry.geometry.clone();
      entry.mesh.material = entry.material;
      entry.matrix.decompose(entry.mesh.position, entry.mesh.quaternion, entry.mesh.scale);
      entry.mesh.visible = entry.visible;
      entry.mesh.updateMatrixWorld(true);
    }
  }
  private free(state: MeshState[]) { state.forEach(s => s.geometry.dispose()); }
  dispose() { this.states.forEach(s => this.free(s)); this.states = []; this.index = -1; }
}
