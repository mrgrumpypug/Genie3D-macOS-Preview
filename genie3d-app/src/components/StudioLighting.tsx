import { Environment } from '@react-three/drei';

/** Shared by the editing viewport and geometry comparisons. */
export function StudioLighting({ floorY = -1 }: { floorY?: number }) {
  return <>
    <ambientLight intensity={0.2} />
    <directionalLight position={[5, 8, 5]} intensity={0.8} castShadow />
    <directionalLight position={[-4, 3, -4]} intensity={0.25} color="#A78BFA" />
    <pointLight position={[0, floorY - 0.95, 0]} intensity={0.15} color="#3B82F6" />
    <Environment preset="city" environmentIntensity={0.35} />
  </>;
}
