import * as THREE from 'three';
import { MarchingCubes } from 'three/examples/jsm/objects/MarchingCubes.js';
import { EXTENT, RESOLUTION, smooth, updateLiquid } from './liquidField';
import { liquidMetal, studioMap } from './liquidMetal';
import { meshDistance } from './meshDistance';

export interface LiquidTarget {
  model: THREE.Object3D;
  camera: THREE.Camera;
  gl: THREE.WebGLRenderer;
  invalidate: () => void;
}

const IDENTITY = new THREE.Quaternion();
const IDLE_CAMERA = new THREE.Vector3(0, 0, 4.27);

// Resolve the last few voxels to the actual triangles, including gaps and
// thin parts. Borrow the editor's uploaded buffers for one opaque frame.
// The temporary meshes own no geometry and never enter the editor scene.
function captureCoat({ model, camera, gl, invalidate }: LiquidTarget, studio: THREE.Texture) {
  const { material } = liquidMetal();
  material.side = THREE.DoubleSide;
  const sample = new THREE.Scene();
  sample.environment = studio;
  model.traverseVisible(node => {
    if (!(node instanceof THREE.Mesh)) return;
    const mesh = new THREE.Mesh(node.geometry, material);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(node.matrixWorld);
    sample.add(mesh);
  });
  const canvas = document.createElement('canvas');
  canvas.width = gl.domElement.width;
  canvas.height = gl.domElement.height;
  const ctx = canvas.getContext('2d');
  try {
    if (!ctx || !sample.children.length || gl.getRenderTarget()) return;
    gl.render(sample, camera);
    ctx.drawImage(gl.domElement, 0, 0);
    return canvas;
  } finally {
    material.dispose();
    sample.clear();
    invalidate();
  }
}

export function createLiquidScene(host: HTMLElement) {
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = .91;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(45, 1, .01, 100);
  const metal = liquidMetal();
  const studio = studioMap();
  scene.environment = studio;
  const liquid = new MarchingCubes(RESOLUTION, metal.material, false, false, 100000);
  liquid.scale.setScalar(EXTENT);
  liquid.isolation = 1;
  scene.add(liquid);
  const { domElement } = renderer;
  domElement.style.display = 'block';
  host.appendChild(domElement);

  let width = 0, height = 0;
  let target: LiquidTarget | undefined;
  let distance: Float32Array | undefined;
  const coat = document.createElement('div');
  coat.className = 'liquid-coat';
  let exact: HTMLCanvasElement | undefined;
  return {
    prepare(result: LiquidTarget) {
      distance = meshDistance(result.model);
      target = result;
      exact = captureCoat(result, studio);
      if (exact) {
        coat.appendChild(exact);
        host.appendChild(coat);
      }
    },
    draw(time: number, elapsed: number, inset: number) {
      const area = host.getBoundingClientRect();
      if (!area.width || !area.height) return;
      if (width !== area.width || height !== area.height) {
        width = area.width;
        height = area.height;
        renderer.setSize(width, height);
      }
      const align = target ? smooth(elapsed / 1.25) : 0;
      const morph = distance ? smooth(elapsed / 1.4) : 0;
      // Use the editor's actual canvas rectangle, including its toolbars,
      // and the same perspective. No guess about aspect ratio or panel widths.
      const rect = target?.gl.domElement.getBoundingClientRect();
      const final = target?.camera as THREE.PerspectiveCamera | undefined;
      const idleHeight = Math.max(height - inset, height * .32);
      const fit = Math.min(1, width / idleHeight);
      const w = THREE.MathUtils.lerp(width, rect?.width || width, align);
      const h = THREE.MathUtils.lerp(idleHeight, rect?.height || height, align);
      const left = rect ? (rect.left - area.left) * align : 0;
      const top = rect ? (rect.top - area.top) * align : 0;
      if (exact && rect) {
        const polish = smooth((elapsed - 1.05) / .42);
        coat.style.opacity = String(polish);
        // A perspective camera's apparent scale follows canvas height.
        const width = rect.height * exact.width / exact.height;
        Object.assign(exact.style, { position: 'absolute', top: top + 'px',
          left: (left + (rect.width - width) / 2) + 'px', width: width + 'px', height: rect.height + 'px' });
        if (polish === 1) return;
      }
      camera.position.copy(IDLE_CAMERA);
      camera.quaternion.identity();
      if (final) {
        camera.position.lerp(final.position, align);
        camera.quaternion.slerp(final.quaternion, align);
      }
      camera.fov = THREE.MathUtils.lerp(45, final?.fov ?? 45, align);
      camera.zoom = THREE.MathUtils.lerp(fit, final?.zoom ?? 1, align);
      camera.setViewOffset(w, h, -left, -top, width, height);

      liquid.rotation.set(.24 + .27 * Math.sin(time * .57), .45 * Math.sin(time * .45 + .3), .62 * Math.sin(time * .34 - .5));
      liquid.quaternion.slerp(IDENTITY, align);
      updateLiquid(liquid, time, distance, morph);
      metal.tint(time, morph);
      renderer.render(scene, camera);
    },
    dispose() {
      liquid.geometry.dispose();
      metal.material.dispose();
      studio.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      domElement.remove();
      coat.remove();
    },
  };
}
