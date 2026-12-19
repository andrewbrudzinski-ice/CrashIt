import * as THREE from 'three';
import type { VehicleDef, VehicleCategory } from '../../game/vehicles/vehicleAssets';
import type { LoadedVehicle, LoadOpts, BodyDamage } from './vehicleModel3d';

/**
 * Procedural modern-car generator.
 *
 * The body is one mesh: a car side-profile (hood → raked windshield → roof →
 * raked backlight → trunk) extruded across the width with bevelled edges. That
 * single silhouette is what makes it read as a real modern car instead of a
 * stack of boxes. Glass (windshield, backlight, side windows), wheels with rims,
 * bumpers and slim lights are added on top; everything is parameterised per
 * {@link VehicleCategory}.
 *
 * Built in the app frame (front +x, up +y, +z left) then uniformly scaled to
 * `opts.targetLength`, so it's a drop-in for the GLB loader: same
 * { group, deform, setPaint, dims } contract.
 */

interface Spec {
  width: number;     // body width (z)
  ground: number;    // wheel-contact clearance (underbody above y=0 contact)
  deckH: number;     // hood/trunk deck height above ground
  roofH: number;     // roof height above the deck
  hoodFrac: number;  // length fraction taken by the hood (front)
  cabFrac: number;   // length fraction taken by the cabin (trunk = rest)
  wsRake: number;    // windshield rake: roof-front setback as a fraction of cabin len
  blRake: number;    // backlight rake: roof-rear setback as a fraction of cabin len
  noseDrop: number;  // how far the nose dips below the deck
  tailDrop: number;  // how far the tail dips below the deck
  wheelR: number;
  wheelW: number;
  axleFront: number; // x fraction (0 nose .. 1 tail)
  axleRear: number;
  bed?: boolean;     // open pickup bed behind the cabin
  boxy?: boolean;    // van: near-vertical pillars, full-height box
}

const SPECS: Record<VehicleCategory, Spec> = {
  compact: { width: 0.42, ground: 0.07, deckH: 0.19, roofH: 0.22, hoodFrac: 0.20, cabFrac: 0.52, wsRake: 0.30, blRake: 0.26, noseDrop: 0.03, tailDrop: 0.03, wheelR: 0.125, wheelW: 0.10, axleFront: 0.20, axleRear: 0.82 },
  sedan:   { width: 0.43, ground: 0.07, deckH: 0.19, roofH: 0.21, hoodFrac: 0.26, cabFrac: 0.44, wsRake: 0.34, blRake: 0.30, noseDrop: 0.035, tailDrop: 0.03, wheelR: 0.125, wheelW: 0.105, axleFront: 0.19, axleRear: 0.83 },
  muscle:  { width: 0.45, ground: 0.065, deckH: 0.20, roofH: 0.19, hoodFrac: 0.34, cabFrac: 0.40, wsRake: 0.32, blRake: 0.34, noseDrop: 0.03, tailDrop: 0.02, wheelR: 0.135, wheelW: 0.12, axleFront: 0.20, axleRear: 0.84 },
  sports:  { width: 0.46, ground: 0.05, deckH: 0.17, roofH: 0.16, hoodFrac: 0.34, cabFrac: 0.40, wsRake: 0.40, blRake: 0.40, noseDrop: 0.05, tailDrop: 0.03, wheelR: 0.13, wheelW: 0.125, axleFront: 0.21, axleRear: 0.84 },
  suv:     { width: 0.45, ground: 0.10, deckH: 0.24, roofH: 0.27, hoodFrac: 0.17, cabFrac: 0.60, wsRake: 0.22, blRake: 0.12, noseDrop: 0.03, tailDrop: 0.01, wheelR: 0.15, wheelW: 0.12, axleFront: 0.19, axleRear: 0.84 },
  pickup:  { width: 0.45, ground: 0.11, deckH: 0.24, roofH: 0.25, hoodFrac: 0.22, cabFrac: 0.34, wsRake: 0.24, blRake: 0.10, noseDrop: 0.03, tailDrop: 0.0, wheelR: 0.15, wheelW: 0.12, axleFront: 0.20, axleRear: 0.85, bed: true },
  van:     { width: 0.44, ground: 0.08, deckH: 0.22, roofH: 0.40, hoodFrac: 0.14, cabFrac: 0.84, wsRake: 0.14, blRake: 0.02, noseDrop: 0.02, tailDrop: 0.0, wheelR: 0.14, wheelW: 0.12, axleFront: 0.20, axleRear: 0.86, boxy: true },
};

function bodyMaterial(hex: string): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(hex) });
  m.metalness = 0.3; m.roughness = 0.42;
  m.clearcoat = 1.0; m.clearcoatRoughness = 0.08; m.envMapIntensity = 1.3;
  return m;
}
function glassMaterial(): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({ color: new THREE.Color(0x0b1218) });
  m.metalness = 0.0; m.roughness = 0.08; m.clearcoat = 1.0; m.clearcoatRoughness = 0.05; m.envMapIntensity = 1.7;
  return m;
}
const TRIM_MAT = () => new THREE.MeshStandardMaterial({ color: 0x15171b, roughness: 0.6, metalness: 0.2 });
const TIRE_MAT = () => new THREE.MeshStandardMaterial({ color: 0x0c0d0f, roughness: 0.85, metalness: 0.05 });
const RIM_MAT = () => new THREE.MeshStandardMaterial({ color: 0xc2c8d0, roughness: 0.32, metalness: 0.95 });

/** A wheel (tyre + alloy rim) lying with its axis along z. */
function makeWheel(R: number, W: number): THREE.Group {
  const g = new THREE.Group();
  const tire = new THREE.Mesh(new THREE.CylinderGeometry(R, R, W, 22), TIRE_MAT());
  tire.rotation.x = Math.PI / 2; tire.castShadow = true; g.add(tire);
  const rim = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.62, R * 0.62, W * 1.02, 18), RIM_MAT());
  rim.rotation.x = Math.PI / 2; g.add(rim);
  const hub = new THREE.Mesh(new THREE.CylinderGeometry(R * 0.16, R * 0.16, W * 1.08, 12), new THREE.MeshStandardMaterial({ color: 0x2a2d33, roughness: 0.5, metalness: 0.7 }));
  hub.rotation.x = Math.PI / 2; g.add(hub);
  for (let i = 0; i < 5; i++) {
    const sp = new THREE.Mesh(new THREE.BoxGeometry(R * 1.0, W * 0.5, R * 0.1), RIM_MAT());
    sp.rotation.z = (i / 5) * Math.PI * 2; sp.rotation.x = Math.PI / 2; g.add(sp);
  }
  return g;
}

/** Build the car's side profile as a 2D polygon in the x–y plane (length × height). */
function profileShape(s: Spec): { shape: THREE.Shape; pts: Record<string, [number, number]> } {
  const g = s.ground, deck = s.ground + s.deckH, roof = s.ground + s.deckH + s.roofH;
  const noseX = 0.5, tailX = -0.5;
  const cowlX = 0.5 - s.hoodFrac;                 // windshield base (A-pillar foot)
  const cpillarX = cowlX - s.cabFrac;             // backlight base (C-pillar foot)
  const roofFrontX = cowlX - s.cabFrac * s.wsRake;
  const roofRearX = cpillarX + s.cabFrac * s.blRake;
  const bedTop = s.bed ? g + s.deckH * 0.5 : deck;

  const p: Record<string, [number, number]> = {
    noseBottom: [noseX, g],
    noseTop: [noseX, deck - s.noseDrop],
    cowl: [cowlX, deck],
    roofFront: [roofFrontX, roof],
    roofRear: [roofRearX, roof],
    cpillar: [cpillarX, deck],
    tailTop: [tailX, (s.bed ? bedTop : deck - s.tailDrop)],
    tailBottom: [tailX, g],
  };

  const shape = new THREE.Shape();
  shape.moveTo(...p.noseBottom);
  shape.lineTo(...p.noseTop);
  shape.lineTo(...p.cowl);
  shape.lineTo(...p.roofFront);
  shape.lineTo(...p.roofRear);
  shape.lineTo(...p.cpillar);
  if (s.bed) {
    // drop into an open bed behind the cabin, then a short tailgate
    shape.lineTo(cpillarX, bedTop);
    shape.lineTo(tailX, bedTop);
    shape.lineTo(...p.tailBottom);
  } else {
    shape.lineTo(...p.tailTop);
    shape.lineTo(...p.tailBottom);
  }
  shape.closePath();
  return { shape, pts: p };
}

export function buildProceduralVehicle(def: VehicleDef, opts: LoadOpts): LoadedVehicle {
  const s = SPECS[def.category] ?? SPECS.sedan;
  const paint = opts.paint ?? def.paint;

  const inner = new THREE.Group();
  const bodyMats: THREE.MeshPhysicalMaterial[] = [];
  const bodyMeshes: THREE.Mesh[] = [];
  const addBody = (mesh: THREE.Mesh) => { mesh.castShadow = true; mesh.receiveShadow = true; bodyMeshes.push(mesh); inner.add(mesh); };

  // ---- Body: extruded side profile ----
  const { shape, pts } = profileShape(s);
  const bevel = 0.03;
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: s.width - bevel * 2, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 2, steps: 1,
  });
  geo.translate(0, 0, -(s.width - bevel * 2) / 2); // centre on z
  geo.computeVertexNormals();
  const bmat = bodyMaterial(paint); bodyMats.push(bmat);
  const body = new THREE.Mesh(geo, bmat);
  addBody(body);

  // ---- Glass: one greenhouse prism whose 2D outline follows the raked cabin,
  //      extruded a touch WIDER than the body so its faces read as windshield,
  //      side windows and backlight. The trapezoid outline (not a box) means no
  //      corner can ever poke past the A/C-pillar slopes. polygonOffset lets the
  //      windshield/backlight faces sit on the body slopes without z-fighting. ----
  const gmat = glassMaterial();
  gmat.polygonOffset = true; gmat.polygonOffsetFactor = -2; gmat.polygonOffsetUnits = -2;
  const deck = s.ground + s.deckH, roof = s.ground + s.deckH + s.roofH;
  const flatHalf = s.width / 2 - bevel;   // z of the body's flat side face
  const belt = s.roofH * 0.05, roofLip = s.roofH * 0.035; // glass stops just below roof / above beltline
  // greenhouse outline (profile order), inset only in Y so slopes stay true:
  const gq: [number, number][] = [
    [pts.cowl[0], pts.cowl[1] + belt],          // beltline, front
    [pts.roofFront[0], pts.roofFront[1] - roofLip], // windshield top
    [pts.roofRear[0], pts.roofRear[1] - roofLip],   // backlight top
    [pts.cpillar[0], pts.cpillar[1] + belt],    // beltline, rear
  ];
  const gcx = gq.reduce((a, c) => a + c[0], 0) / 4;
  const ghShape = new THREE.Shape();
  ghShape.moveTo(gq[0][0], gq[0][1]);
  for (let i = 1; i < gq.length; i++) ghShape.lineTo(gq[i][0], gq[i][1]);
  ghShape.closePath();
  const ghHalf = s.width / 2 + 0.003;     // pokes a hair past the body so side windows show
  const ghGeo = new THREE.ExtrudeGeometry(ghShape, { depth: ghHalf * 2, bevelEnabled: false });
  ghGeo.translate(0, 0, -ghHalf);
  inner.add(new THREE.Mesh(ghGeo, gmat));
  // Pillars: body-colour strips just proud of the glass on each side — A (windshield
  // edge), B (middle, splits the door glass), C (backlight edge) — framing the band.
  const pz = ghHalf + 0.002, pillarCy = (deck + belt + roof - roofLip) / 2;
  const pillarH = (roof - roofLip) - (deck + belt);
  const slopePillar = (a: [number, number], b: [number, number]) => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    return { cx: (a[0] + b[0]) / 2, cy: (a[1] + b[1]) / 2, len: Math.hypot(dx, dy), ang: Math.atan2(dy, dx) };
  };
  const aP = slopePillar(gq[0], gq[1]), cP = slopePillar(gq[3], gq[2]);
  const bSplits = s.boxy ? [gcx + 0.06, gcx - 0.12] : [gcx - 0.01];
  for (const sz of [1, -1]) {
    const a = new THREE.Mesh(new THREE.BoxGeometry(aP.len * 0.98, 0.026, 0.02), bmat);
    a.position.set(aP.cx, aP.cy, sz * pz); a.rotation.z = aP.ang; inner.add(a);
    const c = new THREE.Mesh(new THREE.BoxGeometry(cP.len * 0.98, 0.026, 0.02), bmat);
    c.position.set(cP.cx, cP.cy, sz * pz); c.rotation.z = cP.ang; inner.add(c);
    for (const px of bSplits) {
      const bp = new THREE.Mesh(new THREE.BoxGeometry(0.03, pillarH, 0.02), bmat);
      bp.position.set(px, pillarCy, sz * pz); inner.add(bp);
    }
  }

  // ---- Bumpers, grille, lights ----
  const trim = TRIM_MAT();
  const fb = new THREE.Mesh(new THREE.BoxGeometry(0.05, s.deckH * 0.42, s.width * 0.98), trim);
  fb.position.set(0.49, s.ground + s.deckH * 0.26, 0); inner.add(fb);
  const rb = new THREE.Mesh(new THREE.BoxGeometry(0.045, s.deckH * 0.42, s.width * 0.98), trim);
  rb.position.set(-0.49, s.ground + s.deckH * 0.26, 0); inner.add(rb);
  const grille = new THREE.Mesh(new THREE.BoxGeometry(0.02, s.deckH * 0.3, s.width * 0.6), trim);
  grille.position.set(0.5, s.ground + s.deckH * 0.62, 0); inner.add(grille);
  const headMat = new THREE.MeshStandardMaterial({ color: 0xfff4d8, emissive: 0xfff0c8, emissiveIntensity: 0.85, roughness: 0.3 });
  const tailMat = new THREE.MeshStandardMaterial({ color: 0xff3b30, emissive: 0xff2a20, emissiveIntensity: 0.95, roughness: 0.3 });
  for (const sz of [1, -1]) {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.025, s.deckH * 0.16, s.width * 0.16), headMat);
    hl.position.set(0.5, deck - s.deckH * 0.26, sz * s.width * 0.3); inner.add(hl);
    const rearTop = s.bed ? s.ground + s.deckH * 0.5 : deck; // tailgate top for pickups
    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.025, s.deckH * 0.16, s.width * 0.14), tailMat);
    tl.position.set(-0.5, rearTop - s.deckH * 0.22, sz * s.width * 0.31); inner.add(tl);
  }

  // ---- Wheels ----
  const wheelRoots: THREE.Group[] = [];
  const axFront = 0.5 - s.axleFront, axRear = 0.5 - s.axleRear;
  const wz = s.width / 2 - s.wheelW * 0.3;
  for (const ax of [axFront, axRear]) for (const sz of [1, -1]) {
    const w = makeWheel(s.wheelR, s.wheelW);
    w.position.set(ax, s.wheelR, sz * wz); inner.add(w); wheelRoots.push(w);
  }

  // ---- Normalise: scale to targetLength, drop so wheels sit at groundY ----
  const group = new THREE.Group();
  group.add(inner);
  let bb = new THREE.Box3().setFromObject(inner);
  const size = bb.getSize(new THREE.Vector3());
  const scale = opts.targetLength / Math.max(size.x, 0.001);
  inner.scale.setScalar(scale);
  inner.updateMatrixWorld(true);
  bb = new THREE.Box3().setFromObject(inner);
  const groundY = opts.groundY ?? -opts.targetLength * 0.11;
  inner.position.y += groundY - bb.min.y;
  const dims = { length: size.x * scale, width: size.z * scale, height: size.y * scale };

  // ---- Paint / deform ----
  const applyPaint = (hex: string) => { for (const m of bodyMats) m.color.set(hex); };

  const panels = bodyMeshes.map((mesh) => {
    const g = mesh.geometry as THREE.BufferGeometry;
    g.computeBoundingBox();
    return { mesh, g, orig: new Float32Array(g.attributes.position.array as ArrayLike<number>), bbox: g.boundingBox!.clone() };
  });
  const wheelBase = wheelRoots.map((w) => w.position.clone());
  const jit = (i: number) => { const x = Math.sin(i * 12.9898) * 43758.5453; return (x - Math.floor(x)) - 0.5; };

  const deform = (d: BodyDamage, t: number) => {
    const fr = d.front / 100, re = d.rear / 100, le = d.left / 100, ri = d.right / 100, ro = d.roof / 100;
    const any = Math.max(fr, re, le, ri, ro);
    for (const p of panels) {
      const arr = p.g.attributes.position.array as Float32Array;
      const xF = Math.max(0.05, p.bbox.max.x), xR = Math.min(-0.05, p.bbox.min.x);
      const zW = Math.max(0.05, Math.abs(p.bbox.max.z), Math.abs(p.bbox.min.z));
      const yH = Math.max(0.05, p.bbox.max.y);
      for (let i = 0; i < p.g.attributes.position.count; i++) {
        let x = p.orig[i * 3], y = p.orig[i * 3 + 1], z = p.orig[i * 3 + 2];
        const j = jit(i);
        if (x > xF * 0.15 && fr > 0) { x -= (x / xF) * fr * xF * 0.42 * t; y += j * 0.05 * fr * t; }
        if (x < xR * 0.15 && re > 0) { x -= (x / xR) * re * xR * 0.3 * t; }
        if (z > zW * 0.4 && le > 0) z -= (z / zW) * le * zW * 0.4 * t;
        if (z < -zW * 0.4 && ri > 0) z -= (z / zW) * ri * zW * 0.4 * t;
        if (y > yH * 0.6 && ro > 0) y -= (y / yH) * ro * yH * 0.5 * t;
        x += j * 0.015 * any * t; z += jit(i + 7) * 0.015 * any * t;
        arr[i * 3] = x; arr[i * 3 + 1] = y; arr[i * 3 + 2] = z;
      }
      p.g.attributes.position.needsUpdate = true;
      p.g.computeVertexNormals();
    }
    const shift = (d.front + d.left + d.right) / 300 * t;
    wheelRoots.forEach((w, i) => {
      const b = wheelBase[i];
      w.position.set(b.x + jit(i) * shift, b.y - shift * 0.3, b.z + jit(i + 3) * shift);
      w.rotation.y = jit(i + 9) * shift * 1.5;
    });
  };

  if (opts.paint) applyPaint(opts.paint);
  return { group, deform, setPaint: applyPaint, dims };
}
