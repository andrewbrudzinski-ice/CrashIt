import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';

/**
 * Procedural city intersection for Crash Mode — a lived-in downtown junction:
 * asphalt with lane lines, zebra crosswalks and turn arrows; raised concrete
 * sidewalks; brick low-rises with lit windows, storefronts and awnings plus a
 * glass tower; and street dressing (trees, lamps, traffic lights, bus shelters,
 * benches, hydrants, bins, bike racks, pedestrians).
 *
 * Everything here is visual except the building blocks, which keep collision
 * boxes so wrecks are contained at the corners. Props sit on the sidewalks,
 * clear of the road corridors where the crash actually happens.
 */

const ROAD_HALF = 8; // road corridors span ±8 in x and z (matches traffic lanes)

/** A physics-driven street object the crash can knock over and scatter. */
export interface Destructible {
  body: RAPIER.RigidBody;
  mesh: THREE.Object3D;
  kind: 'cone' | 'hydrant' | 'bin';
  sx: number; sy: number; sz: number; srot: { x: number; y: number; z: number; w: number };
  /** Hydrant water jet: a Points fountain (hidden until the hydrant is knocked)
   *  plus its per-particle velocity buffer. Animated by CrashMode's loop. */
  spray?: THREE.Points;
  sprayVel?: Float32Array;
  sprayed?: boolean;
}

function rng(seed: number) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

/** Soft round droplet sprite for the hydrant water jet (so points aren't squares). */
function makeDropletTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.4, 'rgba(216,240,255,0.9)');
  grad.addColorStop(1, 'rgba(176,216,255,0)');
  g.fillStyle = grad; g.beginPath(); g.arc(32, 32, 30, 0, Math.PI * 2); g.fill();
  const t = new THREE.CanvasTexture(c); t.needsUpdate = true; return t;
}

/**
 * Canvas facade: tiled brick-with-windows, or a modern glass curtain wall.
 * Returns the colour map plus a matching EMISSIVE map where only the lit windows
 * glow on black — used as an emissiveMap at dusk so windows light up.
 */
function facadeTex(kind: 'brick' | 'glass', tint: string, seed: number): { map: THREE.CanvasTexture; emissive: THREE.CanvasTexture } {
  const c = document.createElement('canvas'); c.width = 256; c.height = 256;
  const x = c.getContext('2d')!; const r = rng(seed);
  const ec = document.createElement('canvas'); ec.width = 256; ec.height = 256;
  const ex = ec.getContext('2d')!; ex.fillStyle = '#000'; ex.fillRect(0, 0, 256, 256);
  if (kind === 'brick') {
    x.fillStyle = tint; x.fillRect(0, 0, 256, 256);
    x.strokeStyle = 'rgba(0,0,0,0.10)'; x.lineWidth = 1;
    for (let yy = 0; yy < 256; yy += 8) { x.beginPath(); x.moveTo(0, yy + 0.5); x.lineTo(256, yy + 0.5); x.stroke(); }
    const cols = 4, rows = 4, cw = 256 / cols, ch = 256 / rows;
    for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
      const wx = i * cw + cw * 0.22, wy = j * ch + ch * 0.18, ww = cw * 0.56, wh = ch * 0.6;
      x.fillStyle = '#d9d2c4'; x.fillRect(wx - 3, wy - 3, ww + 6, wh + 6); // light sill/frame
      const lit = r() < 0.45;
      x.fillStyle = lit ? '#f3dca0' : '#27303b';                           // lit vs dark glass
      x.fillRect(wx, wy, ww, wh);
      if (lit) { ex.fillStyle = '#ffd98c'; ex.fillRect(wx, wy, ww, wh); }   // warm window glow
      x.strokeStyle = 'rgba(0,0,0,0.3)'; x.lineWidth = 1.5;
      x.beginPath(); x.moveTo(wx + ww / 2, wy); x.lineTo(wx + ww / 2, wy + wh);
      x.moveTo(wx, wy + wh / 2); x.lineTo(wx + ww, wy + wh / 2); x.stroke();
    }
  } else {
    const g = x.createLinearGradient(0, 0, 0, 256); g.addColorStop(0, '#6986a0'); g.addColorStop(1, '#3d5666');
    x.fillStyle = g; x.fillRect(0, 0, 256, 256);
    const cols = 6, rows = 10, cw = 256 / cols, ch = 256 / rows;
    for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
      const lit = r() < 0.5;
      x.fillStyle = lit ? 'rgba(190,212,228,0.30)' : 'rgba(38,58,72,0.35)';
      x.fillRect(i * cw + 1, j * ch + 1, cw - 2, ch - 2);
      if (lit) { ex.fillStyle = r() < 0.5 ? '#bfe0ff' : '#ffe6b0'; ex.fillRect(i * cw + 1, j * ch + 1, cw - 2, ch - 2); }
    }
    x.strokeStyle = 'rgba(18,28,38,0.5)'; x.lineWidth = 1;
    for (let j = 0; j <= rows; j++) { x.beginPath(); x.moveTo(0, j * ch + 0.5); x.lineTo(256, j * ch + 0.5); x.stroke(); }
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  const et = new THREE.CanvasTexture(ec);
  et.wrapS = et.wrapT = THREE.RepeatWrapping; et.colorSpace = THREE.SRGBColorSpace;
  return { map: t, emissive: et };
}

/** Classic striped shop-awning texture (colour alternating with off-white). */
function awningTex(hex: string): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = 48; c.height = 16;
  const x = c.getContext('2d')!; const w = 8;
  for (let i = 0; i < 48 / w; i++) { x.fillStyle = i % 2 ? hex : '#f3f1ea'; x.fillRect(i * w, 0, w, 16); }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function buildCity(scene: THREE.Scene, world: RAPIER.World, dusk = false): Destructible[] {
  const add = (m: THREE.Object3D) => scene.add(m);

  // ---------- Ground (asphalt base covering everything) ----------
  const asphalt = new THREE.MeshStandardMaterial({ color: 0x565b63, roughness: 0.95, metalness: 0 });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(500, 500), asphalt);
  ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; add(ground);
  world.createCollider(RAPIER.ColliderDesc.cuboid(250, 0.5, 250).setTranslation(0, -0.5, 0).setFriction(0.9));

  // Slightly darker road corridors (so the cross reads as the street)
  const roadMat = new THREE.MeshStandardMaterial({ color: 0x4c5159, roughness: 0.9 });
  const rx = new THREE.Mesh(new THREE.PlaneGeometry(500, ROAD_HALF * 2), roadMat); rx.rotation.x = -Math.PI / 2; rx.position.y = 0.005; rx.receiveShadow = true; add(rx);
  const rz = new THREE.Mesh(new THREE.PlaneGeometry(ROAD_HALF * 2, 500), roadMat); rz.rotation.x = -Math.PI / 2; rz.position.y = 0.006; rz.receiveShadow = true; add(rz);

  // ---------- Sidewalks: raised concrete slabs on the four corner blocks ----------
  const curbMat = new THREE.MeshStandardMaterial({ color: 0x7c828b, roughness: 0.9 });
  const walkMat = new THREE.MeshStandardMaterial({ color: 0xaab0b8, roughness: 0.92 });
  const SW_IN = ROAD_HALF + 0.4, SW_OUT = 60;
  const signs: [number, number][] = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (const [sx, sz] of signs) {
    const cx = sx * (SW_IN + (SW_OUT - SW_IN) / 2), cz = sz * (SW_IN + (SW_OUT - SW_IN) / 2);
    const w = SW_OUT - SW_IN;
    const curb = new THREE.Mesh(new THREE.BoxGeometry(w + 0.8, 0.22, w + 0.8), curbMat);
    curb.position.set(cx, 0.11, cz); curb.receiveShadow = true; add(curb);
    const walk = new THREE.Mesh(new THREE.BoxGeometry(w, 0.26, w), walkMat);
    walk.position.set(cx, 0.13, cz); walk.receiveShadow = true; add(walk);
  }

  // ---------- Road markings ----------
  const white = new THREE.MeshStandardMaterial({ color: 0xe8ebee, roughness: 0.6 });
  const yellow = new THREE.MeshStandardMaterial({ color: 0xe6c34a, roughness: 0.6 });
  const paint = (geo: THREE.PlaneGeometry, mat: THREE.Material, px: number, pz: number, y = 0.02) => {
    const m = new THREE.Mesh(geo, mat); m.rotation.x = -Math.PI / 2; m.position.set(px, y, pz); add(m);
  };
  // double-yellow centre lines (broken through the junction)
  for (const off of [-0.45, 0.45]) {
    for (const seg of [[-240, -ROAD_HALF - 2], [ROAD_HALF + 2, 240]] as [number, number][]) {
      const len = seg[1] - seg[0];
      paint(new THREE.PlaneGeometry(len, 0.22), yellow, (seg[0] + seg[1]) / 2, off);
      paint(new THREE.PlaneGeometry(0.22, len), yellow, off, (seg[0] + seg[1]) / 2);
    }
  }
  // white dashed lane dividers
  for (let i = -240; i <= 240; i += 7) {
    if (Math.abs(i) < ROAD_HALF + 3) continue;
    for (const lane of [-4, 4]) {
      paint(new THREE.PlaneGeometry(3.4, 0.18), white, i, lane);
      paint(new THREE.PlaneGeometry(0.18, 3.4), white, lane, i);
    }
  }
  // zebra crosswalks on all four approaches (ladder bars)
  const crossW = ROAD_HALF * 2 - 1;
  for (let k = 0; k < 4; k++) {
    const b = ROAD_HALF + 1.4 + k * 1.25;
    paint(new THREE.PlaneGeometry(0.62, crossW), white, b, 0, 0.025);   // east
    paint(new THREE.PlaneGeometry(0.62, crossW), white, -b, 0, 0.025);  // west
    paint(new THREE.PlaneGeometry(crossW, 0.62), white, 0, b, 0.025);   // north
    paint(new THREE.PlaneGeometry(crossW, 0.62), white, 0, -b, 0.025);  // south
  }
  // painted turn arrows pointing into the junction, one per inbound lane
  const arrow = (px: number, pz: number, rot: number) => {
    const g = new THREE.Group();
    const shaft = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 2.4), white); shaft.rotation.x = -Math.PI / 2; shaft.position.y = 0.028; g.add(shaft);
    const head = new THREE.Mesh(new THREE.ShapeGeometry((() => { const s = new THREE.Shape(); s.moveTo(-0.7, 0); s.lineTo(0.7, 0); s.lineTo(0, 1.1); s.lineTo(-0.7, 0); return s; })()), white);
    head.rotation.x = -Math.PI / 2; head.position.set(0, 0.028, 1.4); g.add(head);
    g.position.set(px, 0, pz); g.rotation.y = rot; add(g);
  };
  arrow(-14, -4, 0); arrow(-20, -4, 0);          // westbound approach → +x into junction
  arrow(14, 4, Math.PI);                          // eastbound approach → -x
  arrow(4, -14, -Math.PI / 2);                    // south approach → +z
  arrow(-4, 14, Math.PI / 2);                     // north approach → -z

  // ---------- Buildings (brick low-rises + one glass tower), with colliders ----------
  const roofMat = new THREE.MeshStandardMaterial({ color: 0x3a3e45, roughness: 0.92 });
  const acMat = new THREE.MeshStandardMaterial({ color: 0x9aa0a6, roughness: 0.7, metalness: 0.2 });
  const awningCols = ['#b44a3a', '#2f7d57', '#345b8a', '#c58a2a'];
  const makeBuilding = (bx: number, bz: number, w: number, d: number, h: number, kind: 'brick' | 'glass', tint: string, seed: number, inner: [number, number]) => {
    const g = new THREE.Group();
    const { map: tex, emissive: etex } = facadeTex(kind, tint, seed);
    const floors = Math.max(2, Math.round(h / 3.3));
    const walls: { len: number; px: number; pz: number; rot: number }[] = [
      { len: w, px: 0, pz: d / 2, rot: 0 },
      { len: w, px: 0, pz: -d / 2, rot: Math.PI },
      { len: d, px: w / 2, pz: 0, rot: Math.PI / 2 },
      { len: d, px: -w / 2, pz: 0, rot: -Math.PI / 2 },
    ];
    for (const s of walls) {
      const rx = Math.max(1, Math.round(s.len / 12)), ry = Math.max(1, Math.round(floors / 4));
      const tt = tex.clone(); tt.needsUpdate = true; tt.repeat.set(rx, ry);
      const matOpts: THREE.MeshStandardMaterialParameters = { map: tt, roughness: kind === 'glass' ? 0.4 : 0.85, metalness: kind === 'glass' ? 0.35 : 0.05, side: THREE.DoubleSide, envMapIntensity: 0.5 };
      if (dusk) {
        const et = etex.clone(); et.needsUpdate = true; et.repeat.set(rx, ry);
        matOpts.emissiveMap = et; matOpts.emissive = new THREE.Color(0xffffff); matOpts.emissiveIntensity = 1.8;
      }
      const mat = new THREE.MeshStandardMaterial(matOpts);
      const wall = new THREE.Mesh(new THREE.PlaneGeometry(s.len, h), mat);
      wall.position.set(bx + s.px, h / 2, bz + s.pz); wall.rotation.y = s.rot;
      wall.castShadow = true; wall.receiveShadow = true; g.add(wall);
    }
    // roof slab + parapet + a couple of AC units
    const roof = new THREE.Mesh(new THREE.BoxGeometry(w, 0.5, d), roofMat); roof.position.set(bx, h, bz); roof.castShadow = true; roof.receiveShadow = true; g.add(roof);
    const par = new THREE.Mesh(new THREE.BoxGeometry(w + 0.3, 0.7, 0.3), roofMat); par.position.set(bx, h + 0.3, bz + d / 2); g.add(par);
    const r = rng(seed + 9);
    for (let i = 0; i < 2 + Math.floor(r() * 2); i++) {
      const ac = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.9, 1.3), acMat);
      ac.position.set(bx + (r() - 0.5) * (w - 3), h + 0.65, bz + (r() - 0.5) * (d - 3)); ac.castShadow = true; g.add(ac);
    }
    // storefront band + awning on the two junction-facing sides (brick blocks only)
    if (kind === 'brick') {
      const glassMat = dusk
        ? new THREE.MeshStandardMaterial({ color: 0x2a2416, emissive: 0xffcf7a, emissiveIntensity: 1.1, roughness: 0.3 })
        : new THREE.MeshStandardMaterial({ color: 0x1b2730, roughness: 0.25, metalness: 0.3 });
      const faces: { px: number; pz: number; rot: number; len: number }[] = [
        { px: inner[0] * w / 2, pz: 0, rot: inner[0] * Math.PI / 2, len: d },
        { px: 0, pz: inner[1] * d / 2, rot: inner[1] < 0 ? Math.PI : 0, len: w },
      ];
      for (const f of faces) {
        const store = new THREE.Mesh(new THREE.PlaneGeometry(f.len * 0.92, 3.0), glassMat);
        store.position.set(bx + f.px * 1.001, 1.6, bz + f.pz * 1.001); store.rotation.y = f.rot; g.add(store);
        const atex = awningTex(awningCols[seed % awningCols.length]);
        atex.repeat.set(Math.max(2, Math.round(f.len * 0.8 / 0.7)), 1);
        const aw = new THREE.Mesh(new THREE.BoxGeometry(f.len * 0.8, 0.18, 1.4), new THREE.MeshStandardMaterial({ map: atex, roughness: 0.8 }));
        // awning juts out over the sidewalk from the storefront
        const outX = f.px !== 0 ? inner[0] * 0.9 : 0, outZ = f.pz !== 0 ? inner[1] * 0.9 : 0;
        aw.position.set(bx + f.px + outX, 3.3, bz + f.pz + outZ); aw.rotation.y = f.rot; aw.castShadow = true; g.add(aw);
      }
    }
    add(g);
    world.createCollider(RAPIER.ColliderDesc.cuboid(w / 2, h / 2, d / 2).setTranslation(bx, h / 2, bz));
  };

  // Four corner blocks; NE corner is the glass tower, others are brick low-rises.
  const brickTints = ['#8f5744', '#9a6b53', '#7c4b40', '#a9784f'];
  makeBuilding(30, 30, 30, 30, 46, 'glass', '#000', 11, [-1, -1]);          // NE glass tower
  makeBuilding(-30, 30, 30, 34, 20, 'brick', brickTints[0], 3, [1, -1]);    // NW
  makeBuilding(30, -30, 34, 30, 24, 'brick', brickTints[1], 7, [-1, 1]);    // SE
  makeBuilding(-36, -36, 28, 28, 17, 'brick', brickTints[2], 5, [1, 1]);    // SW (set back for the corner park)
  // a couple of mid-block neighbours for depth down the streets
  makeBuilding(30, 64, 30, 26, 30, 'brick', brickTints[3], 13, [-1, -1]);
  makeBuilding(-30, 64, 30, 26, 22, 'glass', '#000', 17, [1, -1]);
  makeBuilding(64, 30, 26, 30, 28, 'brick', brickTints[1], 19, [-1, -1]);
  makeBuilding(-64, -30, 26, 30, 20, 'brick', brickTints[0], 23, [1, 1]);

  // ---------- Street dressing ----------
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x6b4a32, roughness: 0.9 });
  const leafMats = [0x3f7d3a, 0x4f8c45, 0x356b34].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.85, flatShading: true }));
  const poleMat = new THREE.MeshStandardMaterial({ color: 0x2f333a, roughness: 0.6, metalness: 0.4 });
  const glassLight = new THREE.MeshStandardMaterial({ color: 0xbfe9ff, transparent: true, opacity: 0.28, roughness: 0.1, metalness: 0, side: THREE.DoubleSide });
  const metalMat = new THREE.MeshStandardMaterial({ color: 0x5a6068, roughness: 0.5, metalness: 0.6 });

  const tree = (px: number, pz: number, s = 1) => {
    const g = new THREE.Group();
    const tr = new THREE.Mesh(new THREE.CylinderGeometry(0.16 * s, 0.22 * s, 1.6 * s, 6), trunkMat); tr.position.y = 0.8 * s; tr.castShadow = true; g.add(tr);
    const lm = leafMats[(Math.floor(px + pz) % leafMats.length + leafMats.length) % leafMats.length];
    for (const [oy, rr] of [[1.9, 1.3], [2.6, 1.05], [3.2, 0.7]] as [number, number][]) {
      const bl = new THREE.Mesh(new THREE.IcosahedronGeometry(rr * s, 0), lm); bl.position.y = oy * s; bl.castShadow = true; g.add(bl);
    }
    g.position.set(px, 0.26, pz); add(g);
  };
  const lamp = (px: number, pz: number, dir: number) => {
    const g = new THREE.Group();
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.13, 5.4, 6), poleMat); pole.position.y = 2.7; pole.castShadow = true; g.add(pole);
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 1.6, 5), poleMat); arm.rotation.z = Math.PI / 2; arm.position.set(dir * 0.8, 5.3, 0); g.add(arm);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.22, 0.4), new THREE.MeshStandardMaterial({ color: 0xfff2cc, emissive: 0xffe8a8, emissiveIntensity: dusk ? 2.2 : 0.5, roughness: 0.4 }));
    head.position.set(dir * 1.5, 5.2, 0); g.add(head);
    if (dusk) { // warm pool of light cast down onto the sidewalk
      const glow = new THREE.Mesh(new THREE.ConeGeometry(1.7, 4.8, 12, 1, true), new THREE.MeshBasicMaterial({ color: 0xffe3a0, transparent: true, opacity: 0.09, side: THREE.DoubleSide, depthWrite: false }));
      glow.position.set(dir * 1.5, 2.9, 0); g.add(glow);
    }
    g.position.set(px, 0.26, pz); add(g);
  };
  const trafficLight = (px: number, pz: number, rot: number) => {
    const g = new THREE.Group();
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.15, 5.6, 6), poleMat); pole.position.y = 2.8; pole.castShadow = true; g.add(pole);
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 3.2, 5), poleMat); arm.rotation.z = Math.PI / 2; arm.position.set(1.6, 5.4, 0); g.add(arm);
    const box = new THREE.Mesh(new THREE.BoxGeometry(0.4, 1.1, 0.4), new THREE.MeshStandardMaterial({ color: 0x15181c, roughness: 0.6 })); box.position.set(3.1, 5.0, 0); g.add(box);
    const lights: [number, number][] = [[0.36, 0xff3b30], [0, 0xffcc00], [-0.36, 0x34c759]];
    for (const [oy, col] of lights) {
      const b = new THREE.Mesh(new THREE.CircleGeometry(0.12, 10), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: oy > 0.2 ? 0.9 : 0.12, roughness: 0.4 }));
      b.position.set(3.31, 5.0 + oy, 0); b.rotation.y = Math.PI / 2; g.add(b);
    }
    g.position.set(px, 0.26, pz); g.rotation.y = rot; add(g);
  };
  const shelter = (px: number, pz: number, rot: number) => {
    const g = new THREE.Group();
    const roof = new THREE.Mesh(new THREE.BoxGeometry(5, 0.18, 2.2), metalMat); roof.position.y = 2.5; roof.castShadow = true; g.add(roof);
    const back = new THREE.Mesh(new THREE.PlaneGeometry(5, 2.3), glassLight); back.position.set(0, 1.35, -1.0); g.add(back);
    for (const ex of [-2.4, 2.4]) { const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 2.5, 5), metalMat); post.position.set(ex, 1.25, -1.0); g.add(post); }
    const seat = new THREE.Mesh(new THREE.BoxGeometry(4, 0.12, 0.5), metalMat); seat.position.set(0, 0.6, -0.7); g.add(seat);
    g.position.set(px, 0.26, pz); g.rotation.y = rot; add(g);
  };
  const bench = (px: number, pz: number, rot: number) => {
    const g = new THREE.Group();
    const woodMat = new THREE.MeshStandardMaterial({ color: 0x8a6a46, roughness: 0.85 });
    const seat = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.12, 0.6), woodMat); seat.position.y = 0.55; seat.castShadow = true; g.add(seat);
    const backr = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.5, 0.1), woodMat); backr.position.set(0, 0.85, -0.28); g.add(backr);
    for (const ex of [-0.85, 0.85]) { const leg = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.55, 0.55), metalMat); leg.position.set(ex, 0.27, 0); g.add(leg); }
    g.position.set(px, 0.26, pz); g.rotation.y = rot; add(g);
  };
  const hydrant = (px: number, pz: number) => {
    const g = new THREE.Group(); const m = new THREE.MeshStandardMaterial({ color: 0xcf3a2e, roughness: 0.6 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.26, 0.8, 8), m); body.position.y = 0.4; body.castShadow = true; g.add(body);
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.22, 8, 6), m); cap.position.y = 0.82; g.add(cap);
    for (const a of [0, Math.PI]) { const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.5, 6), m); arm.rotation.z = Math.PI / 2; arm.position.set(Math.cos(a) * 0.28, 0.55, 0); g.add(arm); }
    g.position.set(px, 0.26, pz); add(g);
  };
  const bin = (px: number, pz: number) => {
    const m = new THREE.MeshStandardMaterial({ color: 0x2c3138, roughness: 0.7, metalness: 0.3 });
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.33, 0.28, 0.95, 10), m); b.position.set(px, 0.26 + 0.48, pz); b.castShadow = true; add(b);
  };
  const bikeRack = (px: number, pz: number, rot: number) => {
    const g = new THREE.Group();
    for (const ox of [-1, 0, 1]) {
      const u = new THREE.Mesh(new THREE.TorusGeometry(0.4, 0.05, 6, 12, Math.PI), metalMat);
      u.position.set(ox * 0.9, 0.4, 0); g.add(u);
    }
    g.position.set(px, 0.26, pz); g.rotation.y = rot; add(g);
  };
  const skin = [0xe8b088, 0xc98a5e, 0x9c6b40, 0xf0c9a0];
  const shirt = [0x3b6fb0, 0xc0392b, 0x2e8b57, 0xe6a817, 0x8e44ad, 0x34495e, 0xd8dde3];
  const ped = (px: number, pz: number, seed: number) => {
    const r = rng(seed); const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.22, 0.7, 3, 7), new THREE.MeshStandardMaterial({ color: shirt[Math.floor(r() * shirt.length)], roughness: 0.8 }));
    body.position.y = 0.82; body.castShadow = true; g.add(body);
    const legs = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.14, 0.7, 6), new THREE.MeshStandardMaterial({ color: 0x2b303a, roughness: 0.85 })); legs.position.y = 0.35; g.add(legs);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.17, 8, 7), new THREE.MeshStandardMaterial({ color: skin[Math.floor(r() * skin.length)], roughness: 0.7 })); head.position.y = 1.4; head.castShadow = true; g.add(head);
    g.position.set(px, 0.26, pz); g.rotation.y = r() * Math.PI * 2; add(g);
  };

  // Place dressing on the four corner sidewalks, just back from the road edge.
  const EDGE = ROAD_HALF + 2.2; // ~10.2, on the sidewalk near the curb
  // Traffic lights + a tree + a hydrant/bin at each junction corner
  trafficLight(EDGE, EDGE, Math.PI); trafficLight(-EDGE, EDGE, -Math.PI / 2);
  trafficLight(EDGE, -EDGE, Math.PI / 2); trafficLight(-EDGE, -EDGE, 0);
  hydrant(EDGE + 1, -EDGE - 1); hydrant(-EDGE - 1.5, EDGE + 1.5);
  bin(EDGE + 1.6, EDGE + 1); bin(-EDGE - 1, -EDGE - 1.6);
  shelter(16, EDGE + 2.6, 0); shelter(-16, -EDGE - 2.6, Math.PI);
  bench(-EDGE - 2.4, 14, Math.PI / 2); bench(EDGE + 2.4, -14, -Math.PI / 2);
  bikeRack(EDGE + 3, 20, 0); bikeRack(-20, EDGE + 3, Math.PI / 2);

  // Tree rows on all four sidewalk strips for even coverage (kept modest for
  // draw-call budget on mobile).
  let pseed = 101;
  for (let t = 15; t <= 51; t += 12) {
    tree(EDGE + 3.2, t, 1.1); tree(EDGE + 3.2, -t, 1.0);
    tree(-EDGE - 3.2, t, 1.0); tree(-EDGE - 3.2, -t, 1.1);
    tree(t, EDGE + 3.2, 1.0); tree(-t, EDGE + 3.2, 1.1);
    tree(t, -EDGE - 3.2, 1.1); tree(-t, -EDGE - 3.2, 1.0);
  }
  // Pedestrians scattered on the sidewalks (clear of the road)
  const pedSpots: [number, number][] = [
    [EDGE + 2, 15], [EDGE + 4, 26], [-EDGE - 2, 18], [-EDGE - 3, 32],
    [15, EDGE + 2.5], [27, EDGE + 4], [-18, -EDGE - 2.5], [-29, -EDGE - 3],
    [EDGE + 3, -22], [-EDGE - 2.5, -16], [22, -EDGE - 3], [-24, EDGE + 2.5],
  ];
  for (const [px, pz] of pedSpots) ped(px, pz, pseed++);

  // Street lamps down the four sidewalks
  for (let d3 = 18; d3 <= 50; d3 += 16) {
    lamp(EDGE + 1.5, d3, -1); lamp(-EDGE - 1.5, -d3, 1);
    lamp(d3, EDGE + 1.5, -1); lamp(-d3, -EDGE - 1.5, 1);
  }

  // A small fenced pocket park on one near corner (left of the approach).
  const park = (cx: number, cz: number, s: number) => {
    const g = new THREE.Group();
    const grass = new THREE.Mesh(new THREE.BoxGeometry(s, 0.08, s), new THREE.MeshStandardMaterial({ color: 0x5a8f3f, roughness: 0.95 }));
    grass.position.y = 0.3; grass.receiveShadow = true; g.add(grass);
    const path = new THREE.Mesh(new THREE.BoxGeometry(s * 0.26, 0.1, s), new THREE.MeshStandardMaterial({ color: 0xc8c3b4, roughness: 0.9 }));
    path.position.y = 0.31; g.add(path);
    const hedgeMat = new THREE.MeshStandardMaterial({ color: 0x3c6b34, roughness: 0.9, flatShading: true });
    const h = s / 2;
    for (const [hx, hz, hw, hd] of [[0, h, s, 0.5], [0, -h, s, 0.5], [h, 0, 0.5, s], [-h, 0, 0.5, s]] as number[][]) {
      const hedge = new THREE.Mesh(new THREE.BoxGeometry(hw, 0.7, hd), hedgeMat);
      hedge.position.set(hx, 0.65, hz); hedge.castShadow = true; g.add(hedge);
    }
    g.position.set(cx, 0.26, cz); add(g);
    // a couple of trees + a bench inside
    tree(cx - s * 0.28, cz - s * 0.2, 1.2); tree(cx + s * 0.28, cz + s * 0.22, 1.1);
    bench(cx + s * 0.25, cz - s * 0.25, Math.PI);
    ped(cx - s * 0.2, cz + s * 0.25, 777);
  };
  park(-15, -15, 8);

  // ---------- Destructible street props (dynamic — scattered by the crash) ----------
  // Light physics bodies at road level in the plow path & junction. They knock and
  // tumble when the pile hits them; hydrants burst into a water jet when toppled.
  const destructibles: Destructible[] = [];
  const dquat = (a: number) => { const h = a / 2; return { x: 0, y: Math.sin(h), z: 0, w: Math.cos(h) }; };

  // Meshes are built CENTERED on their collider origin, so CrashMode can copy the
  // rigid body's translation+rotation straight onto the group each frame.
  const coneGeo = () => {
    const g = new THREE.Group();
    const orange = new THREE.MeshStandardMaterial({ color: 0xff6a1a, roughness: 0.55 });
    const wh = new THREE.MeshStandardMaterial({ color: 0xf2f2f2, roughness: 0.6 });
    const body = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.56, 12), orange); body.position.y = 0.02; g.add(body);
    const band = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.17, 0.1, 12), wh); band.position.y = -0.02; g.add(band);
    const base = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.06, 0.44), orange); base.position.y = -0.27; g.add(base);
    return g;
  };
  const hydrantGeo = () => {
    const g = new THREE.Group(); const m = new THREE.MeshStandardMaterial({ color: 0xcf3a2e, roughness: 0.55 });
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.24, 0.72, 10), m); body.position.y = -0.04; g.add(body);
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.2, 10, 7), m); cap.position.y = 0.36; g.add(cap);
    const nozzle = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.16, 8), m); nozzle.rotation.x = Math.PI / 2; nozzle.position.set(0, 0.1, 0.22); g.add(nozzle);
    for (const a of [0, Math.PI]) { const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.44, 8), m); arm.rotation.z = Math.PI / 2; arm.position.set(Math.cos(a) * 0.24, 0.02, 0); g.add(arm); }
    return g;
  };
  const binGeo = () => {
    const g = new THREE.Group();
    const m = new THREE.MeshStandardMaterial({ color: 0x2c3138, roughness: 0.7, metalness: 0.3 });
    const b = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.26, 0.9, 12), m); g.add(b);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.3, 0.035, 6, 14), m); rim.rotation.x = Math.PI / 2; rim.position.y = 0.45; g.add(rim);
    const lip = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.3, 0.08, 12), new THREE.MeshStandardMaterial({ color: 0x3a4149, roughness: 0.6 })); lip.position.y = -0.3; g.add(lip);
    return g;
  };
  const dropTex = makeDropletTexture();
  const makeSpray = () => {
    const N = 90;
    const pos = new Float32Array(N * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const pts = new THREE.Points(geo, new THREE.PointsMaterial({
      color: 0xd6efff, size: 0.3, map: dropTex, alphaTest: 0.2,
      transparent: true, opacity: 0.95, depthWrite: false,
    }));
    pts.frustumCulled = false; pts.visible = false; add(pts);
    return { pts, vel: new Float32Array(N * 3) };
  };

  const spawnProp = (
    kind: Destructible['kind'], px: number, pz: number, rot: number,
    half: { x: number; y: number; z: number }, mass: number, factory: () => THREE.Group,
  ) => {
    const g = factory();
    g.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    const sy = half.y + 0.05; // rest on the road surface (y≈0), slight drop to settle
    const srot = dquat(rot);
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(px, sy, pz).setRotation(srot)
        .setLinearDamping(0.3).setAngularDamping(0.6).setCcdEnabled(true),
    );
    const vol = 8 * half.x * half.y * half.z;
    world.createCollider(RAPIER.ColliderDesc.cuboid(half.x, half.y, half.z).setDensity(mass / vol).setFriction(0.6).setRestitution(0.3), body);
    g.position.set(px, sy, pz); g.quaternion.set(srot.x, srot.y, srot.z, srot.w); add(g);
    const d: Destructible = { body, mesh: g, kind, sx: px, sy, sz: pz, srot };
    if (kind === 'hydrant') { const s = makeSpray(); d.spray = s.pts; d.sprayVel = s.vel; }
    destructibles.push(d);
  };

  // The crash lives around x≈-9..0 (player impacts ~x=-8 down the z=0 lane), so the
  // props sit in that corridor to actually get swept up in the pile-up.
  // Traffic-cone work zone across the impact approach (the player plows through)
  const conePts: [number, number, number][] = [
    [-9, 0, 0], [-7, 2, 0.4], [-6, -3, 0.8], [-8, -1, 0.2], [-4, 1, 0.1],
    [-5, 4, 0.5], [-2, -2, 0], [-3, 3, 0.3], [-6, 1, 0.6], [-1, 0, 0.2],
  ];
  for (const [x, z, r] of conePts) spawnProp('cone', x, z, r, { x: 0.22, y: 0.3, z: 0.22 }, 7, coneGeo);
  // Trash bins at the edges of the impact zone where the pile scatters sideways
  for (const [x, z, r] of [[-6, 6, 0.3], [-4, -6, -0.2], [-1, 5, 0.1]] as [number, number, number][])
    spawnProp('bin', x, z, r, { x: 0.33, y: 0.48, z: 0.33 }, 16, binGeo);
  // Fire hydrants in the plow path: one struck at full speed just ahead of impact,
  // one inside the pile — both burst into a water jet the moment they're hit.
  for (const [x, z] of [[-11, 0], [-5, 2]] as [number, number][])
    spawnProp('hydrant', x, z, 0, { x: 0.26, y: 0.42, z: 0.26 }, 22, hydrantGeo);

  return destructibles;
}
