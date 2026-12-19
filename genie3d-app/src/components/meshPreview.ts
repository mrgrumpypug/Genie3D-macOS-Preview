import * as THREE from 'three';

/** One static render using the viewport's existing WebGL context. */
export function captureMeshPreview(renderer: THREE.WebGLRenderer, model: THREE.Object3D): string {
  const size = 160;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#929292');
  const copy = model.clone(true);
  scene.add(copy);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x526078, 0.9));
  const light = new THREE.DirectionalLight(0xffffff, 1.2);
  light.position.set(3, 5, 4);
  scene.add(light);
  const box = new THREE.Box3().setFromObject(copy);
  const center = box.getCenter(new THREE.Vector3());
  const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.01);
  const camera = new THREE.PerspectiveCamera(35, 1, radius / 100, radius * 20);
  camera.position.copy(center).add(new THREE.Vector3(1, 0.65, 1.5).normalize().multiplyScalar(radius * 3.8));
  camera.lookAt(center);
  const target = new THREE.WebGLRenderTarget(size, size);
  // PNG readback needs display-encoded pixels, matching the thumbnail CSS backing.
  target.texture.colorSpace = THREE.SRGBColorSpace;
  const previous = renderer.getRenderTarget();
  const pixelRatio = renderer.getPixelRatio();
  const viewport = renderer.getViewport(new THREE.Vector4());
  const scissor = renderer.getScissor(new THREE.Vector4());
  const scissorTest = renderer.getScissorTest();
  const clearColor = renderer.getClearColor(new THREE.Color());
  const clearAlpha = renderer.getClearAlpha();
  try {
    renderer.setPixelRatio(1);
    renderer.setRenderTarget(target);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, size, size);
    renderer.clear();
    renderer.render(scene, camera);
    const pixels = new Uint8Array(size * size * 4);
    renderer.readRenderTargetPixels(target, 0, 0, size, size, pixels);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Thumbnail canvas unavailable');
    const image = ctx.createImageData(size, size);
    for (let row = 0; row < size; row++) {
      image.data.set(pixels.subarray((size - 1 - row) * size * 4, (size - row) * size * 4), row * size * 4);
    }
    ctx.putImageData(image, 0, 0);
    return canvas.toDataURL('image/png');
  } finally {
    renderer.setRenderTarget(previous);
    renderer.setPixelRatio(pixelRatio);
    renderer.setViewport(viewport);
    renderer.setScissor(scissor);
    renderer.setScissorTest(scissorTest);
    renderer.setClearColor(clearColor, clearAlpha);
    target.dispose();
    // The clone shares model geometry/materials: only the render target is owned here.
    scene.clear();
  }
}
