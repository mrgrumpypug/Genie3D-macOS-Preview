import * as THREE from 'three';
import { phaseAt, smooth } from './liquidField';

const ramps = [
  ['#19008B', '#2456FF', '#93EAFF', '#E6D6FF'],
  ['#95051B', '#FF3B15', '#FF8C45', '#FFF0BE'],
  ['#321180', '#9432FC', '#FF68C9', '#FFBBC1'],
  ['#06262B', '#008B76', '#52FFB3', '#DAFF5F'],
].map(ramp => ramp.map(hex => new THREE.Color(hex)));

export function liquidMetal() {
  const material = new THREE.MeshPhysicalMaterial({
    metalness: .94, roughness: .155, clearcoat: .44, clearcoatRoughness: .09,
  });
  const colors = ramps[0].map(color => color.clone());
  material.onBeforeCompile = shader => {
    shader.uniforms.ramp = { value: colors };
    shader.fragmentShader = 'uniform vec3 ramp[4];\n' + shader.fragmentShader.replace(
      '#include <color_fragment>',
      `#include <color_fragment>
      float h = .50 - dot(vViewPosition.xy, vec2(.15, .41));
      vec3 lower = mix(ramp[0], ramp[1], smoothstep(.16, .42, h));
      vec3 upper = mix(ramp[2], ramp[3], smoothstep(.68, .96, h));
      diffuseColor.rgb *= mix(lower, upper, smoothstep(.42, .68, h));`,
    );
  };
  return {
    material,
    tint(time: number, morph: number) {
      const { form, next, mix } = phaseAt(time);
      colors.forEach((color, i) => color.copy(ramps[form][i]).lerp(ramps[next][i], mix)
        .lerp(ramps[0][i], smooth(morph)));
    },
  };
}

// A local HDR studio. Broad diffusers, narrow strip lights and dark flags
// give the clear coat long curved highlights even with no network access.
export function studioMap() {
  const width = 512, height = width / 2;
  const pixels = new Uint16Array(width * height * 4);
  const panels = [
    // azimuth, elevation, half width, half height, edge, radiance
    [1.65, .86, 1.14, .42, .19, 5.5],
    [-1.4, .57, 1.35, .39, .14, 3.3],
    [2.91, -.10, .23, .95, .09, 6],
    [.23, -.14, .31, .75, .16, 4],
    [1.35, -.48, .82, .15, .09, 2.8],
    [-1.05, -.68, 1.17, .18, .13, 5],
    [-2.46, -.2, .085, .7, .05, 7],
  ];
  for (let y = 0; y < height; y++) {
    const lat = ((y + .5) / height - .5) * Math.PI;
    for (let x = 0; x < width; x++) {
      const lon = ((x + .5) / width - .5) * Math.PI * 2;
      let light = .08 + (.32 + .24 * Math.sin(3 * lon + lat)) * (1 + Math.sin(lat));
      for (const [az, el, w, h, edge, power] of panels) {
        const dx = Math.abs(lon - az);
        const d = Math.max(Math.min(dx, 2 * Math.PI - dx) - w, Math.abs(lat - el) - h);
        light += .67 * power * smooth(.5 - .32 * d / edge);
      }
      const offset = (y * width + x) * 4;
      pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = THREE.DataUtils.toHalfFloat(light);
      pixels[offset + 3] = THREE.DataUtils.toHalfFloat(1);
    }
  }
  const map = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  map.mapping = THREE.EquirectangularReflectionMapping;
  map.needsUpdate = true;
  return map;
}
