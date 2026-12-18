import * as THREE from 'three';

/**
 * A procedural photo-studio environment for PMREM: a neutral mid-grey room lit
 * by a big overhead softbox and side strips, so car paint picks up clean, sharp
 * highlight streaks and believable reflections — the look of a product render.
 *
 * Returns the prefiltered environment texture (dispose it on teardown).
 */
export function makeStudioEnv(renderer: THREE.WebGLRenderer): THREE.Texture {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x3a4149);

  const panel = (w: number, h: number, x: number, y: number, z: number, intensity: number, color = 0xffffff) => {
    const c = new THREE.Color(color).multiplyScalar(intensity);
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: c }));
    m.position.set(x, y, z);
    m.lookAt(0, y * 0.4, 0);
    scene.add(m);
  };

  // Big overhead softbox — the main top highlight on hood & roof.
  panel(26, 22, 0, 16, 0, 5.0);
  // Two bright vertical side strips — the signature streaks down the flanks.
  panel(3.5, 20, -15, 7, 3, 8.0);
  panel(3.5, 20, 15, 7, -3, 8.0);
  // Soft front & rear fill so the whole body reads.
  panel(20, 10, 0, 5, 18, 2.2);
  panel(20, 10, 0, 5, -18, 1.6);
  // Faint floor bounce.
  panel(30, 30, 0, -4, 0, 0.8, 0x6a7078);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const rt = pmrem.fromScene(scene, 0.03);
  pmrem.dispose();
  scene.traverse((o) => { const m = o as THREE.Mesh; if (m.geometry) m.geometry.dispose(); if (m.material) (m.material as THREE.Material).dispose(); });
  return rt.texture;
}
