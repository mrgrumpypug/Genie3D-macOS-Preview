import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { CutterMesh } from './geometry';
export function CutterPreview({ mesh, stamping }: { mesh: CutterMesh; stamping: boolean }) {
  const host = useRef<HTMLDivElement>(null), error = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const element = host.current; if (!element) return;
    let renderer: THREE.WebGLRenderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }); }
    catch { if (error.current) error.current.hidden = false; return; }
    if (error.current) error.current.hidden = true;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5)); renderer.setClearColor(0x0b0d12, 0);
    element.append(renderer.domElement);
    const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(38, 1, 0.1, 2000); camera.up.set(0, 0, 1);
    const radius = Math.max(...mesh.dimensions), target = new THREE.Vector3(0, 0, mesh.dimensions[2] / 2);
    camera.position.set(radius * 0.8, -radius * 1.25, radius * 1.65);
    const controls = new OrbitControls(camera, renderer.domElement); controls.target.copy(target); controls.minDistance = radius * 0.5; controls.maxDistance = radius * 5; controls.enablePan = false; controls.update();
    const geometry = new THREE.BufferGeometry(); geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3)); geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1)); geometry.computeVertexNormals();
    const material = new THREE.MeshStandardMaterial({ color: stamping ? 0x68bbff : 0xf0bc78, roughness: 0.55, metalness: 0.05, flatShading: true });
    const part = new THREE.Mesh(geometry, material);
    const light = new THREE.DirectionalLight(0xffefd9, 3.2);
    light.position.set(-radius, radius * 0.25, radius * 1.1);
    // The part and light are fixed. Render relief shadows once, even while orbiting.
    if (stamping) {
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = true;
      part.castShadow = part.receiveShadow = light.castShadow = true;
      Object.assign(light.shadow.camera, { left: -radius, right: radius, top: radius, bottom: -radius, far: radius * 3 });
      light.shadow.camera.updateProjectionMatrix();
      light.shadow.mapSize.set(1024, 1024);
      light.shadow.normalBias = radius * 0.0006;
    }
    scene.add(part, light, new THREE.HemisphereLight(0xf1f6ff, 0xaabbea, 1.45));
    const grid = new THREE.GridHelper(radius * 1.5, 12, 0x46505d, 0x242b35); grid.rotation.x = Math.PI / 2; grid.position.z = -0.03; scene.add(grid);
    const draw = () => renderer.render(scene, camera);
    controls.addEventListener('change', draw);
    const resize = new ResizeObserver(() => {
      const { width, height } = element.getBoundingClientRect(); if (!width || !height) return;
      renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix();
      // Frame portrait layouts as well as the initial desktop layout.
      camera.zoom = Math.min(1, camera.aspect / 0.85); camera.updateProjectionMatrix(); draw();
    }); resize.observe(element); draw();
    return () => { resize.disconnect(); controls.dispose(); geometry.dispose(); material.dispose(); grid.geometry.dispose();
      for (const m of Array.isArray(grid.material) ? grid.material : [grid.material]) m.dispose();
      light.shadow.dispose(); renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove(); };
  }, [mesh, stamping]);
  return <div className="cutter-preview" ref={host} aria-label="3D cookie cutter preview"><p ref={error} role="status" hidden>3D preview is unavailable. The validated cutter can still be exported.</p></div>;
}
