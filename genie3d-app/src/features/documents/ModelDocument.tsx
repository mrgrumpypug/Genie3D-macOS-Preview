import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Canvas, useThree } from '@react-three/fiber';
import { Bounds, OrbitControls } from '@react-three/drei';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { Object3D } from 'three';
import { disposeScene } from '../../components/disposeScene';
import type { DocumentRef } from './core';
import type { ResolvedDocument } from './registry';
import { useDocumentDock } from './store';

function CameraContext({ document }: { document: DocumentRef }) {
  const controls = useRef<ComponentRef<typeof OrbitControls>>(null);
  const { camera, invalidate } = useThree();
  useEffect(() => {
    const view = document.view;
    if (Array.isArray(view?.position) && view.position.length === 3 && Array.isArray(view.target) && view.target.length === 3) {
      camera.position.fromArray(view.position as number[]);
      controls.current?.target.fromArray(view.target as number[]);
      controls.current?.update(); invalidate();
    }
    // Initial context only; subsequent controls own the live camera.
  }, [camera, document.id, invalidate]);
  return <OrbitControls ref={controls} makeDefault onEnd={() => {
    if (controls.current) useDocumentDock.getState().updateView(document.id, { position: camera.position.toArray(), target: controls.current.target.toArray() });
  }} />;
}
export default function ModelDocument({ document, asset }: { document: DocumentRef; asset: ResolvedDocument }) {
  const [scene, setScene] = useState<Object3D | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false, owned: Object3D | null = null;
    const url = asset.blob ? URL.createObjectURL(asset.blob) : asset.url!;
    const loader = new GLTFLoader();
    setScene(null); setError('');
    loader.load(url, gltf => {
      if (disposed) { disposeScene(gltf.scene); return; }
      owned = gltf.scene; setScene(owned);
    }, undefined, () => { if (!disposed) setError('This model is missing or cannot be previewed.'); });
    return () => {
      disposed = true;
      if (owned) disposeScene(owned);
      if (asset.blob) URL.revokeObjectURL(url);
    };
  }, [asset.blob, asset.url]);
  if (error) return <p className="document-message" role="alert">{error}</p>;
  if (!scene) return <p className="document-message" role="status">Loading model preview…</p>;
  return <div className="document-model" aria-label={`${document.label} read-only 3D preview`}>
    <Canvas frameloop="demand" dpr={[1, 1.5]} camera={{ position: [3, 2, 3], fov: 40 }}>
      <ambientLight intensity={1.2} /><directionalLight position={[3, 5, 4]} intensity={2} />
      <Bounds fit={!document.view} clip observe margin={1.3} maxDuration={0}><primitive object={scene} dispose={null} /></Bounds>
      <CameraContext document={document} />
    </Canvas>
    <p>Read-only preview · drag to orbit · scroll to zoom</p>
  </div>;
}
