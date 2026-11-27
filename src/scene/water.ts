import * as THREE from 'three';

/*
 * Surface de l'eau : transparente vue d'en haut (on voit le fond et la partie immergée des modules),
 * de plus en plus réfléchissante en vue rasante (effet de Fresnel), vaguelettes animées sur deux
 * échelles (normales procédurales) qui reflètent le ciel et accrochent le soleil.
 */

/** Carte de normales tuilable : somme de vagues à fréquences entières (raccord parfait) + bruit fin. */
function normalTexture(size: number, seed: number): THREE.DataTexture {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const waves = Array.from({ length: 14 }, () => {
    const a = rnd() * Math.PI * 2;
    const f = 1 + Math.floor(rnd() * 9);
    return { kx: Math.round(Math.cos(a) * f), ky: Math.round(Math.sin(a) * f), amp: 1 / (1 + f * 0.6), ph: rnd() * Math.PI * 2 };
  }).filter((w) => w.kx || w.ky);
  const h = new Float32Array(size * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      let v = 0;
      for (const w of waves) v += w.amp * Math.sin(((w.kx * x + w.ky * y) / size) * Math.PI * 2 + w.ph);
      h[y * size + x] = v;
    }
  const data = new Uint8Array(size * size * 4);
  const at = (x: number, y: number) => h[((y + size) % size) * size + ((x + size) % size)];
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * 1.6,
        dy = (at(x, y + 1) - at(x, y - 1)) * 1.6;
      const n = new THREE.Vector3(-dx, -dy, 1).normalize();
      const i = (y * size + x) * 4;
      data[i] = (n.x * 0.5 + 0.5) * 255;
      data[i + 1] = (n.y * 0.5 + 0.5) * 255;
      data[i + 2] = (n.z * 0.5 + 0.5) * 255;
      data[i + 3] = 255;
    }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

export interface Water {
  mesh: THREE.Mesh;
  /** Lac (eau naturelle) ou piscine (eau claire, plus transparente). */
  setKind(kind: 'lake' | 'pool'): void;
  update(dt: number): void;
}

export function createWater(size = 3000): Water {
  const near = normalTexture(256, 11);
  const far = normalTexture(256, 97);
  // tuiles de 9 m et 27 m : deux échelles de vaguelettes qui se croisent (pas de répétition visible)
  near.repeat.set(size / 9, size / 9);
  far.repeat.set(size / 27, size / 27);
  const uniforms = { uMinA: { value: 0.32 }, uMaxA: { value: 0.94 } };
  const mat = new THREE.MeshPhysicalMaterial({
    color: 0x1b6f8a,
    roughness: 0.12,
    metalness: 0,
    transparent: true,
    normalMap: near,
    normalScale: new THREE.Vector2(0.16, 0.16),
    clearcoat: 1,
    clearcoatRoughness: 0.08,
    clearcoatNormalMap: far,
    clearcoatNormalScale: new THREE.Vector2(0.3, 0.3),
    envMapIntensity: 1.1,
  });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', 'uniform float uMinA;\nuniform float uMaxA;\nvoid main() {')
      .replace(
        '#include <opaque_fragment>',
        `#include <opaque_fragment>
        // Fresnel : transparente vue d'en haut, opaque et réfléchissante en vue rasante
        float fres = pow(1.0 - saturate(dot(geometryNormal, geometryViewDir)), 4.0);
        gl_FragColor.a = mix(uMinA, uMaxA, fres);`,
      );
  };
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(size, size, 1, 1), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = -0.02;
  mesh.receiveShadow = true;
  mesh.renderOrder = 1;
  return {
    mesh,
    setKind(kind) {
      mat.color.set(kind === 'pool' ? 0x2ab3d8 : 0x1b6f8a);
      uniforms.uMinA.value = kind === 'pool' ? 0.18 : 0.32;
      uniforms.uMaxA.value = kind === 'pool' ? 0.85 : 0.94;
      mat.normalScale.setScalar(kind === 'pool' ? 0.08 : 0.16);
      mat.clearcoatNormalScale.setScalar(kind === 'pool' ? 0.12 : 0.3);
    },
    update(dt) {
      // les deux couches de vaguelettes dérivent dans des directions différentes
      near.offset.x += dt * 0.006 * near.repeat.x * 0.02;
      near.offset.y += dt * 0.004 * near.repeat.y * 0.02;
      far.offset.x -= dt * 0.003 * far.repeat.x * 0.02;
      far.offset.y += dt * 0.005 * far.repeat.y * 0.02;
    },
  };
}
