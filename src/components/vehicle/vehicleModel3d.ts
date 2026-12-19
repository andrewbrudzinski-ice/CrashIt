import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { VehicleDef } from '../../game/vehicles/vehicleAssets';
import { buildProceduralVehicle } from './proceduralVehicle';

/** Procedural modern-car meshes (built from code) vs. the legacy GLB packs. */
const USE_PROCEDURAL = true;

/**
 * Vehicle asset loader — turns a {@link VehicleDef} GLB into a sim-ready object.
 *
 *   Visual model (GLB)  ──┐
 *   normalize + PBR       ├──▶ { group, deform, setPaint, dims }
 *   zone deformation    ──┘
 *
 * The physics/collision representation stays separate (a simple box + wheel
 * cylinders in `crashSim.ts`); the returned `group` is just driven by the baked
 * chassis transform each frame — a drop-in visual layer, no physics changes.
 *
 * Source models: CC0 Quaternius packs. Each part is its own flat-colour material
 * (Body / Windows / Black / lights…), which we upgrade to PBR and recolour by
 * repainting the body material only. Raw front faces +z, up is +y; we re-orient
 * to the app frame (+x front, +y up, +z left).
 */

export interface BodyDamage { front: number; rear: number; left: number; right: number; roof: number; }

export interface LoadedVehicle {
  group: THREE.Group;
  deform: (d: BodyDamage, t: number) => void;
  setPaint: (hex: string) => void;
  dims: { length: number; width: number; height: number };
}

const loader = new GLTFLoader();
const sceneCache = new Map<string, Promise<THREE.Group>>();

function loadScene(path: string): Promise<THREE.Group> {
  // Self-contained/offline builds can embed the GLB models as data URLs on a
  // global map (keyed by filename). No effect on the normal file-served app.
  const embedded = (globalThis as unknown as { __CRASHIT_MODELS?: Record<string, string> }).__CRASHIT_MODELS;
  if (embedded) {
    const name = path.split('/').pop() ?? path;
    if (embedded[name]) path = embedded[name];
  }
  let p = sceneCache.get(path);
  if (!p) {
    p = new Promise<THREE.Group>((resolve, reject) => loader.load(path, (g) => resolve(g.scene), undefined, reject));
    sceneCache.set(path, p);
  }
  return p;
}

function jitter(i: number): number {
  const x = Math.sin(i * 12.9898) * 43758.5453;
  return (x - Math.floor(x)) - 0.5;
}

function triAreaSum(geom: THREE.BufferGeometry): number {
  const pos = geom.attributes.position as THREE.BufferAttribute;
  const idx = geom.index;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), ab = new THREE.Vector3(), ac = new THREE.Vector3();
  let sum = 0;
  const n = idx ? idx.count : pos.count;
  for (let i = 0; i < n; i += 3) {
    const i0 = idx ? idx.getX(i) : i, i1 = idx ? idx.getX(i + 1) : i + 1, i2 = idx ? idx.getX(i + 2) : i + 2;
    a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); c.fromBufferAttribute(pos, i2);
    sum += ab.subVectors(b, a).cross(ac.subVectors(c, a)).length() * 0.5;
  }
  return sum;
}

export interface LoadOpts {
  paint?: string;
  /** Target overall length in metres (uniform scale, proportions preserved). */
  targetLength: number;
  /** World-y the wheels rest at, relative to the group origin (chassis centre). */
  groundY?: number;
}

const isWheelName = (s: string) => /wheel/i.test(s);
const isGlassMat = (m: THREE.Material) => /window|glass|windshield|windscreen/i.test(m.name);
const isLightMat = (m: THREE.Material) => /light|lamp|head|tail|indicator|blink/i.test(m.name);

export async function loadVehicleModel(def: VehicleDef, opts: LoadOpts): Promise<LoadedVehicle> {
  if (USE_PROCEDURAL) return buildProceduralVehicle(def, opts);
  return loadVehicleModelGLB(def, opts);
}

async function loadVehicleModelGLB(def: VehicleDef, opts: LoadOpts): Promise<LoadedVehicle> {
  const base = await loadScene(def.modelPath);
  const inner = base.clone(true);

  // Re-orient: raw front is +z; rotate +90° about Y so front → +x.
  inner.rotation.y = Math.PI / 2;
  inner.updateMatrixWorld(true);

  // Uniform scale to the requested length (preserve proportions).
  let bb = new THREE.Box3().setFromObject(inner);
  const size = bb.getSize(new THREE.Vector3());
  inner.scale.setScalar(opts.targetLength / Math.max(size.x, 0.001));
  inner.updateMatrixWorld(true);

  // Recentre on x/z; drop so the wheels rest at groundY.
  bb = new THREE.Box3().setFromObject(inner);
  const center = bb.getCenter(new THREE.Vector3());
  const groundY = opts.groundY ?? -opts.targetLength * 0.11;
  inner.position.x -= center.x;
  inner.position.z -= center.z;
  inner.position.y += groundY - bb.min.y;

  const group = new THREE.Group();
  group.add(inner);

  // ---- Materials: upgrade to automotive PBR. Body panels get a real
  //      clear-coat car-paint layer, glass gets a glossy dark tint, tyres stay
  //      matte rubber. Classify by colour/name (not by mesh) so it works for
  //      both flat-material and single-atlas source models. ----
  const matClones = new Map<string, THREE.MeshStandardMaterial>();
  const matKind = new Map<string, 'body' | 'glass' | 'light' | 'tire'>();
  const areaByMat = new Map<string, number>();
  const bodyMeshByMat = new Map<string, { mesh: THREE.Mesh; area: number }>();
  const bodyMeshes: THREE.Mesh[] = [];
  const wheelRoots = new Set<THREE.Object3D>();
  const wheelMatUuids = new Set<string>();

  inner.traverse((o) => { if (isWheelName(o.name)) wheelRoots.add(o); });
  const onWheel = (o: THREE.Object3D): boolean => {
    let p: THREE.Object3D | null = o;
    while (p) { if (wheelRoots.has(p)) return true; p = p.parent; }
    return false;
  };
  const isTireMat = (src: THREE.MeshStandardMaterial) =>
    Math.max(src.color.r, src.color.g, src.color.b) < 0.06 || /tyre|tire|rubber|black|wheel/i.test(src.name);

  const makeBody = (src: THREE.MeshStandardMaterial) => {
    const pm = new THREE.MeshPhysicalMaterial();
    pm.color.copy(src.color); if (src.map) pm.map = src.map; pm.name = src.name;
    pm.metalness = 0.25; pm.roughness = 0.4;
    pm.clearcoat = 1.0; pm.clearcoatRoughness = 0.07; pm.envMapIntensity = 1.3;
    return pm;
  };

  inner.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true; mesh.receiveShadow = true;
    const src = mesh.material as THREE.MeshStandardMaterial;
    let m = matClones.get(src.uuid);
    if (!m) {
      let kind: 'body' | 'glass' | 'light' | 'tire';
      if (isGlassMat(src)) {
        const pm = new THREE.MeshPhysicalMaterial();
        pm.color.setHex(0x090f14); if (src.map) pm.map = src.map; pm.name = src.name;
        pm.metalness = 0.0; pm.roughness = 0.05; pm.clearcoat = 1.0; pm.clearcoatRoughness = 0.04; pm.envMapIntensity = 1.6;
        m = pm; kind = 'glass';
      } else if (isLightMat(src)) {
        m = src.clone(); m.emissive = src.color.clone(); m.emissiveIntensity = 0.7; m.roughness = 0.3; m.metalness = 0.2; kind = 'light';
      } else if (isTireMat(src)) {
        m = src.clone(); m.roughness = 0.82; m.metalness = 0.05; m.envMapIntensity = 0.5; kind = 'tire';
      } else {
        m = makeBody(src); kind = 'body';
      }
      matClones.set(src.uuid, m);
      matKind.set(src.uuid, kind);
    }
    mesh.material = m;
    if (onWheel(mesh)) {
      // Wheel-borne materials (tyre rubber, and any rim/hub material even when it
      // is shared with a body trim piece) must never take paint.
      wheelMatUuids.add(src.uuid);
    } else {
      bodyMeshes.push(mesh);
      if (matKind.get(src.uuid) === 'body') {
        const area = triAreaSum(mesh.geometry as THREE.BufferGeometry);
        areaByMat.set(src.uuid, (areaByMat.get(src.uuid) ?? 0) + area);
        const prev = bodyMeshByMat.get(src.uuid);
        if (!prev || area > prev.area) bodyMeshByMat.set(src.uuid, { mesh, area });
      }
    }
  });

  // Body paint = the largest-area body material (+ the mesh that carries it).
  let bodyMat: THREE.MeshStandardMaterial | null = null;
  let bodyMesh: THREE.Mesh | null = null;
  let bestArea = -1;
  for (const [uuid, area] of areaByMat) if (area > bestArea) {
    bestArea = area; bodyMat = matClones.get(uuid) ?? null; bodyMesh = bodyMeshByMat.get(uuid)?.mesh ?? null;
  }
  // Every distinct body material that shows on the shell (there can be several:
  // main body, rocker sills, bumpers…). On a flat-colour model we paint them all
  // one colour so the car reads as a single production paint job rather than a
  // mismatched kit. Restricted to materials with off-wheel area so hub-cap/rim
  // materials (which only appear on the wheels) keep their metal finish.
  const bodyMats: THREE.MeshStandardMaterial[] = [];
  for (const [uuid, kind] of matKind) if (kind === 'body' && areaByMat.has(uuid) && !wheelMatUuids.has(uuid)) { const m = matClones.get(uuid); if (m) bodyMats.push(m); }
  // Two recolour strategies: flat per-material models set the body colour on all
  // body mats; atlas-textured models repaint just the body swatch so
  // glass/lights/tyres survive.
  const atlasRepaint = bodyMat && bodyMat.map ? buildAtlasRepainter(bodyMat, bodyMesh) : null;
  const applyPaint = (hex: string) => {
    if (atlasRepaint) atlasRepaint(hex);
    else for (const m of bodyMats) m.color.set(hex);
  };
  if (opts.paint) applyPaint(opts.paint);

  const dims = { length: size.x, width: size.z, height: size.y };

  // ---- Deformation: crush each body-panel mesh toward the impacted zone, in
  //      its own local frame (front +z, width x, up y). Splay the wheels. ----
  const panels = bodyMeshes.map((mesh) => {
    const g = mesh.geometry as THREE.BufferGeometry;
    g.computeBoundingBox();
    return { mesh, g, orig: new Float32Array(g.attributes.position.array as ArrayLike<number>), bbox: g.boundingBox!.clone() };
  });
  const wheelArr = [...wheelRoots];
  const wheelBase = wheelArr.map((w) => w.position.clone());

  const deform = (d: BodyDamage, t: number) => {
    const fr = d.front / 100, re = d.rear / 100, le = d.left / 100, ri = d.right / 100, ro = d.roof / 100;
    const any = Math.max(fr, re, le, ri, ro);
    for (const p of panels) {
      const arr = p.g.attributes.position.array as Float32Array;
      const zL = Math.max(0.05, p.bbox.max.z), zR = Math.min(-0.05, p.bbox.min.z);
      const xW = Math.max(0.05, Math.abs(p.bbox.max.x), Math.abs(p.bbox.min.x));
      const yH = Math.max(0.05, p.bbox.max.y);
      for (let i = 0; i < p.g.attributes.position.count; i++) {
        let x = p.orig[i * 3], y = p.orig[i * 3 + 1], z = p.orig[i * 3 + 2];
        const j = jitter(i);
        if (z > zL * 0.15 && fr > 0) { z -= (z / zL) * fr * zL * 0.42 * t; y += j * 0.05 * fr * t; }
        if (z < zR * 0.15 && re > 0) { z -= (z / zR) * re * zR * 0.3 * t; }
        if (x > xW * 0.4 && le > 0) x -= (x / xW) * le * xW * 0.4 * t;
        if (x < -xW * 0.4 && ri > 0) x -= (x / xW) * ri * xW * 0.4 * t;
        if (y > yH * 0.45 && ro > 0) y -= (y / yH) * ro * yH * 0.5 * t;
        x += j * 0.015 * any * t; z += jitter(i + 7) * 0.015 * any * t;
        arr[i * 3] = x; arr[i * 3 + 1] = y; arr[i * 3 + 2] = z;
      }
      p.g.attributes.position.needsUpdate = true;
      p.g.computeVertexNormals();
    }
    const shift = (d.front + d.left + d.right) / 300 * t;
    wheelArr.forEach((w, i) => {
      const b = wheelBase[i];
      w.position.set(b.x + jitter(i) * shift, b.y - shift * 0.3, b.z + jitter(i + 3) * shift);
      w.rotation.z = jitter(i + 9) * shift * 1.5;
    });
  };

  return { group, deform, setPaint: applyPaint, dims };
}

/**
 * Atlas-texture recolour: for models whose body colour lives in a shared texture
 * atlas, detect the body's paint swatch by surface area (glass/tyres are small or
 * near-black) and repaint just those pixels in a cloned atlas.
 */
function buildAtlasRepainter(bodyMat: THREE.MeshStandardMaterial, bodyMesh: THREE.Mesh | null): ((hex: string) => void) | null {
  if (!bodyMesh || !bodyMat.map || !bodyMat.map.image) return null;
  const img = bodyMat.map.image as HTMLImageElement | HTMLCanvasElement;
  const w = (img as HTMLImageElement).naturalWidth || img.width;
  const h = (img as HTMLImageElement).naturalHeight || img.height;
  if (!w || !h) return null;
  const scratch = document.createElement('canvas');
  scratch.width = w; scratch.height = h;
  const sctx = scratch.getContext('2d')!;
  sctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
  let base: ImageData;
  try { base = sctx.getImageData(0, 0, w, h); } catch { return null; }

  const map = bodyMat.map;
  const geom = bodyMesh.geometry;
  const pos = geom.attributes.position as THREE.BufferAttribute;
  const uv = geom.attributes.uv as THREE.BufferAttribute | undefined;
  if (!uv) return null;
  const idx = geom.index;
  const pixel = (u: number, v: number): number => {
    let x = u * map.repeat.x + map.offset.x, y = v * map.repeat.y + map.offset.y;
    x = ((x % 1) + 1) % 1; y = ((y % 1) + 1) % 1;
    const px = Math.min(w - 1, Math.max(0, Math.floor(x * w)));
    const yy = map.flipY ? (1 - y) : y;
    const py = Math.min(h - 1, Math.max(0, Math.floor(yy * h)));
    return (py * w + px) * 4;
  };
  type B = { area: number; r: number; g: number; b: number };
  const buckets = new Map<string, B>();
  let total = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), ab = new THREE.Vector3(), ac = new THREE.Vector3();
  const tris = (idx ? idx.count : pos.count) / 3;
  for (let f = 0; f < tris; f++) {
    const i0 = idx ? idx.getX(f * 3) : f * 3, i1 = idx ? idx.getX(f * 3 + 1) : f * 3 + 1, i2 = idx ? idx.getX(f * 3 + 2) : f * 3 + 2;
    a.fromBufferAttribute(pos, i0); b.fromBufferAttribute(pos, i1); c.fromBufferAttribute(pos, i2);
    const area = ab.subVectors(b, a).cross(ac.subVectors(c, a)).length() * 0.5;
    const i = pixel((uv.getX(i0) + uv.getX(i1) + uv.getX(i2)) / 3, (uv.getY(i0) + uv.getY(i1) + uv.getY(i2)) / 3);
    const r = base.data[i], g = base.data[i + 1], bl = base.data[i + 2];
    const key = `${r >> 4},${g >> 4},${bl >> 4}`;
    const bk = buckets.get(key) ?? { area: 0, r, g, b: bl };
    bk.area += area; buckets.set(key, bk);
    total += area;
  }
  const sat = (r: number, g: number, bl: number) => { const mx = Math.max(r, g, bl); return mx === 0 ? 0 : (mx - Math.min(r, g, bl)) / mx; };
  let bases: [number, number, number][] = [];
  for (const bk of buckets.values()) {
    if (bk.area / total < 0.05) continue;
    const lum = Math.max(bk.r, bk.g, bk.b) / 255;
    if (sat(bk.r, bk.g, bk.b) > 0.3 && lum > 0.2 && lum < 0.95) bases.push([bk.r, bk.g, bk.b]);
  }
  if (!bases.length) { const big = [...buckets.values()].sort((x, y) => y.area - x.area)[0]; if (big) bases = [[big.r, big.g, big.b]]; }
  if (!bases.length) return null;

  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  const target = new THREE.Color();
  return (hex: string) => {
    target.set(hex);
    const tr = Math.round(target.r * 255), tg = Math.round(target.g * 255), tb = Math.round(target.b * 255);
    const out = ctx.createImageData(w, h);
    const s = base.data, o = out.data;
    for (let i = 0; i < s.length; i += 4) {
      let hit = false;
      for (const [pr, pg, pb] of bases) { const dr = s[i] - pr, dg = s[i + 1] - pg, db = s[i + 2] - pb; if (dr * dr + dg * dg + db * db < 700) { hit = true; break; } }
      if (hit) { o[i] = tr; o[i + 1] = tg; o[i + 2] = tb; } else { o[i] = s[i]; o[i + 1] = s[i + 1]; o[i + 2] = s[i + 2]; }
      o[i + 3] = s[i + 3];
    }
    ctx.putImageData(out, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.flipY = map.flipY; tex.colorSpace = map.colorSpace; tex.wrapS = map.wrapS; tex.wrapT = map.wrapT;
    tex.offset.copy(map.offset); tex.repeat.copy(map.repeat); tex.center.copy(map.center); tex.rotation = map.rotation;
    bodyMat.map = tex;
    bodyMat.needsUpdate = true;
  };
}
