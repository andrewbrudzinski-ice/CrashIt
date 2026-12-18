import { useEffect, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { initRapier } from '../../game/sim/crashSim';
import { buildCity } from './cityScene';
import { loadVehicleModel, type LoadedVehicle } from '../vehicle/vehicleModel3d';
import { vehicleById } from '../../game/vehicles/vehicleAssets';
import { CRASH_CARS, UPGRADES, crashCarById, crashCarStats, normalizeUpgrades, nextUpgradeCost } from '../../game/crash/crashGarage';
import { audio } from '../../game/audio/audio';
import { useGame } from '../../state/store';
import './crashMode.css';

/**
 * Crash Mode — a Burnout 2: Point of Impact "Crash" homage.
 *
 * Launch your built car into a packed junction, cause the biggest pile-up you
 * can, steer the wreck with AFTERTOUCH to catch more traffic and pickups, and
 * trigger a CRASHBREAKER detonation to blow the whole intersection apart. Damage
 * is scored in dollars; the total converts to credits.
 *
 * Unlike the engineering crash-test (pre-baked & deterministic), this is a LIVE
 * interactive Rapier sim stepped on the render thread with player input.
 */

type Phase = 'loading' | 'ready' | 'launch' | 'crashing' | 'tally';

const TRAFFIC_COLORS = ['#c0392b', '#2980b9', '#27ae60', '#e6a817', '#8e44ad', '#c8ccd2', '#e67e22', '#16a085', '#7f8c8d', '#d35400'];
const TRAFFIC_MODELS = ['aria', 'metro', 'vortex', 'interceptor', 'titan', 'transit'];
// Heavy jackpot vehicles — full-size, massive, worth a fortune to wreck. Spawned
// explicitly (not in the car rotation) as the big obstacles the pile smashes into.
// `def` picks which GLB to load (defaults to the key); `paint`/`deco` turn a
// stock model into a liveried service vehicle (yellow school bus, ambulance).
type HeavySpec = {
  len: number; hx: number; hy: number; hz: number; mass: number; value: number;
  def?: string; paint?: string; deco?: 'ambulance' | 'schoolbus';
};
const HEAVY: Record<string, HeavySpec> = {
  hauler: { len: 2.52, hx: 1.26, hy: 0.5, hz: 0.51, mass: 2000, value: 4000 },
  transit: { len: 2.26, hx: 1.13, hy: 0.45, hz: 0.47, mass: 1400, value: 1800 },
  schoolbus: { len: 2.63, hx: 1.31, hy: 0.56, hz: 0.53, mass: 2200, value: 6000, def: 'hauler', paint: '#f6c21c', deco: 'schoolbus' },
  ambulance: { len: 2.42, hx: 1.21, hy: 0.52, hz: 0.5, mass: 1800, value: 7000, def: 'transit', paint: '#f1f4f7', deco: 'ambulance' },
};
// Bolt service-vehicle livery onto a painted stock model: an ambulance gets a
// roof light bar + red belt stripe and cross; a school bus gets black rub rails
// and a stop sign. Children are placed in the body's local frame (front +x,
// width ±hz, roof +hy) so they ride along with the physics body.
function decorateHeavy(group: THREE.Group, deco: 'ambulance' | 'schoolbus', hx: number, hy: number, hz: number) {
  const add = (m: THREE.Object3D) => { m.castShadow = true; group.add(m); };
  if (deco === 'ambulance') {
    const red = new THREE.MeshStandardMaterial({ color: 0xd1302a, roughness: 0.5 });
    for (const sz of [1, -1]) {
      const z = sz * (hz + 0.012);
      const stripe = new THREE.Mesh(new THREE.BoxGeometry(hx * 1.9, 0.2, 0.03), red);
      stripe.position.set(0, -hy * 0.05, z); add(stripe);
      // bold red cross toward the front of each side, on a white patch for contrast
      const patch = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.72, 0.02), new THREE.MeshStandardMaterial({ color: 0xf6f8fb, roughness: 0.5 }));
      patch.position.set(hx * 0.46, hy * 0.5, z + sz * 0.008); add(patch);
      const cv = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.6, 0.03), red); cv.position.set(hx * 0.46, hy * 0.5, z + sz * 0.02); add(cv);
      const ch = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.18, 0.03), red); ch.position.set(hx * 0.46, hy * 0.5, z + sz * 0.02); add(ch);
    }
    // roof light bar: dark base with red + blue emissive lamps across the width
    const base = new THREE.Mesh(new THREE.BoxGeometry(hx * 0.46, 0.1, hz * 1.7), new THREE.MeshStandardMaterial({ color: 0x1b1d22, roughness: 0.5 }));
    base.position.set(0, hy + 0.06, 0); add(base);
    const mkLamp = (col: number, zoff: number) => {
      const l = new THREE.Mesh(new THREE.BoxGeometry(hx * 0.32, 0.13, hz * 0.72), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 1.4, roughness: 0.3 }));
      l.position.set(0, hy + 0.13, zoff); add(l);
    };
    mkLamp(0xff2a2a, hz * 0.45); mkLamp(0x2a6bff, -hz * 0.45);
  } else {
    const black = new THREE.MeshStandardMaterial({ color: 0x191919, roughness: 0.6 });
    for (const sz of [1, -1]) {
      const z = sz * (hz + 0.012);
      for (const yy of [-hy * 0.12, hy * 0.42]) {
        const rail = new THREE.Mesh(new THREE.BoxGeometry(hx * 1.94, 0.08, 0.03), black);
        rail.position.set(0, yy, z); add(rail);
      }
    }
    // red stop sign on the driver side
    const stop = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 0.04, 8), new THREE.MeshStandardMaterial({ color: 0xc62828, roughness: 0.5 }));
    stop.rotation.x = Math.PI / 2; stop.position.set(-hx * 0.35, hy * 0.15, hz + 0.04); add(stop);
  }
}

const MEDALS = [
  { name: 'GOLD', min: 150000, color: '#ffce3a' },
  { name: 'SILVER', min: 80000, color: '#cdd6e0' },
  { name: 'BRONZE', min: 35000, color: '#d08a4e' },
];
const CREDIT_DIV = 100;
function medalFor(total: number) { return MEDALS.find((m) => total >= m.min) ?? null; }

interface Quat { x: number; y: number; z: number; w: number; }
interface TrafficCar { body: RAPIER.RigidBody; mesh: THREE.Group; value: number; peak: number; hit: boolean; sx: number; sy: number; sz: number; svz: number; srot: Quat; }
/** Quaternion for a rotation of `a` radians about the +Y axis. */
const quatY = (a: number): Quat => ({ x: 0, y: Math.sin(a / 2), z: 0, w: Math.cos(a / 2) });
interface Pickup { mesh: THREE.Group; pos: THREE.Vector3; kind: 'mult' | 'cash'; taken: boolean; }

export function CrashMode() {
  const close = useGame((s) => s.setCrashModeOpen);
  const earnCredits = useGame((s) => s.earnCredits);
  const credits = useGame((s) => s.credits);
  const activeCrashCar = useGame((s) => s.activeCrashCar);
  const ownedCars = useGame((s) => s.crashCars);
  const crashUpgradesMap = useGame((s) => s.crashUpgrades);
  const buyCrashCar = useGame((s) => s.buyCrashCar);
  const selectCrashCar = useGame((s) => s.selectCrashCar);
  const buyCrashUpgrade = useGame((s) => s.buyCrashUpgrade);

  // Active crash car + its resolved, upgrade-adjusted stats. The live sim reads
  // `statsRef` so buying upgrades on the ready screen takes effect on the next
  // launch/reset WITHOUT reloading the 3D model; only switching the car itself
  // (which changes the GLB) re-inits the scene (effect keyed on `car.id`).
  const car = crashCarById(activeCrashCar) ?? CRASH_CARS[0];
  const ups = normalizeUpgrades(crashUpgradesMap[car.id]);
  const ccStats = crashCarStats(car, ups);
  const statsRef = useRef(ccStats);
  statsRef.current = ccStats;
  const [garageTab, setGarageTab] = useState<'upgrade' | 'shop'>('upgrade');

  const mountRef = useRef<HTMLDivElement>(null);
  const flashRef = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [hud, setHud] = useState({ damage: 0, cars: 0, mult: 1, cb: 0, cbReady: false });
  const [tally, setTally] = useState<{ base: number; mult: number; cbBonus: number; total: number; cars: number; credits: number } | null>(null);

  // input refs read by the physics loop
  const inp = useRef({ launch: false, steer: 0, detonate: false, restart: 0 });
  const restart = useCallback(() => { inp.current.restart++; }, []);
  const launch = useCallback(() => { inp.current.launch = true; }, []);

  useEffect(() => {
    if (!car) return;
    let disposed = false;
    const mount = mountRef.current!;
    const cleanup: (() => void)[] = [];

    (async () => {
      await initRapier();
      if (disposed) return;
      audio.unlock();

      // ---------- Three scene (downtown, day or dusk) ----------
      // Roll the time of day each time Crash Mode opens: dusk warms the sky, drops
      // the sun low and orange, and lets the building windows / lamps glow.
      const dusk = Math.random() < 0.5;
      const scene = new THREE.Scene();
      const skyCol = dusk ? '#e9a46a' : '#c4ccd4';
      scene.background = new THREE.Color(skyCol);
      scene.fog = new THREE.Fog(skyCol, dusk ? 100 : 120, dusk ? 300 : 320);
      const camera = new THREE.PerspectiveCamera(50, mount.clientWidth / mount.clientHeight, 0.1, 600);
      const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
      renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
      renderer.setSize(mount.clientWidth, mount.clientHeight);
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = dusk ? 0.92 : 1.05;
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      mount.appendChild(renderer.domElement);
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
      scene.environment = envRT.texture;
      scene.environmentIntensity = dusk ? 0.3 : 1.0; // dim the studio fill at dusk so emissives read

      scene.add(new THREE.HemisphereLight(dusk ? 0xffca94 : 0xeaf1fb, dusk ? 0x241f36 : 0x9aa0a8, dusk ? 0.42 : 1.1));
      const sun = new THREE.DirectionalLight(dusk ? 0xff8a3a : 0xfff6e8, dusk ? 1.5 : 2.1);
      sun.position.set(dusk ? -64 : -26, dusk ? 14 : 46, 20);
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      sun.shadow.camera.near = 1; sun.shadow.camera.far = 170;
      sun.shadow.camera.left = -55; sun.shadow.camera.right = 55; sun.shadow.camera.top = 55; sun.shadow.camera.bottom = -55;
      sun.shadow.bias = -0.0004; sun.shadow.normalBias = 0.04;
      scene.add(sun);

      // ---------- Rapier world ----------
      const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
      const eq = new RAPIER.EventQueue(true);

      // ---------- City: ground, roads/markings, sidewalks, buildings, dressing ----------
      const destructibles = buildCity(scene, world, dusk);

      // ---------- Vehicles ----------
      // Player car + collider come from the active Crash Garage car; the collider
      // half-extents scale with the car's length so a long bus reads as a long
      // box in the sim (not a sedan-sized hitbox). Mass is applied from statsRef
      // (upgrade-adjusted) at init and re-applied on each launch/reset.
      const playerLen = Math.max(3.4, Math.min(6.8, car.length));
      const CAR = { hx: playerLen / 2, hy: 0.6, hz: Math.min(1.35, 0.95 * (playerLen / 4.3)) };

      // player body: starts well back on the -x approach, aimed +x, for a long run-up
      const START_X = -70;
      const pDesc = RAPIER.RigidBodyDesc.dynamic().setTranslation(START_X, CAR.hy + 0.15, 0)
        .setLinearDamping(0.12).setAngularDamping(0.4).setCcdEnabled(true);
      const player = world.createRigidBody(pDesc);
      const pvol = 8 * CAR.hx * CAR.hy * CAR.hz;
      const pCollider = world.createCollider(RAPIER.ColliderDesc.cuboid(CAR.hx, CAR.hy, CAR.hz)
        .setDensity(statsRef.current.mass / pvol).setFriction(0.7).setRestitution(0.2)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS), player);
      // Re-apply the (possibly just-upgraded) ram weight to the collider.
      const applyPlayerMass = () => {
        pCollider.setDensity(Math.max(400, statsRef.current.mass) / pvol);
        player.recomputeMassPropertiesFromColliders();
      };
      applyPlayerMass();

      const pDef = vehicleById(car.model);
      const playerVeh = await loadVehicleModel(pDef, { paint: car.paint, targetLength: playerLen, groundY: -CAR.hy });
      if (disposed) { renderer.dispose(); return; }
      playerVeh.group.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
      scene.add(playerVeh.group);

      // traffic: dense cross-junction jam
      const traffic: TrafficCar[] = [];
      const heavyHandles = new Set<number>();
      const trafficDefs = TRAFFIC_MODELS.map((id) => vehicleById(id));
      let seed = 1337;
      const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
      // grid of cars across the intersection, drifting along ±z (cross traffic)
      type Spot = { x: number; z: number; vz: number; model?: string; rot?: number };
      const spots: Spot[] = [];
      for (let lane = 0; lane < 5; lane++) {
        const x = -5 + lane * 2.6;
        const dir = lane % 2 === 0 ? 1 : -1;
        for (let k = 0; k < 4; k++) spots.push({ x, z: -12 + k * 8 + dir * 2, vz: dir * (3 + rnd() * 3) });
      }
      // a few parked near the far side for the pile to build into
      for (let k = 0; k < 4; k++) spots.push({ x: 7 + (k % 2) * 2.4, z: -4 + k * 2.6, vz: 0 });
      // Heavy jackpot targets: a yellow school bus, an ambulance, a city bus and a
      // van parked ALONG the plow path (rot 0, long axis down the road) so the player
      // rear-ends them and shoves them forward instead of flipping them broadside up
      // into the camera. Each is worth a fortune — the service vehicles most of all.
      spots.push({ x: 12, z: -1, vz: 0, model: 'schoolbus', rot: 0 });
      spots.push({ x: 18, z: 2, vz: 0, model: 'hauler', rot: 0 });
      spots.push({ x: 15, z: -5, vz: 0, model: 'ambulance', rot: 0 });
      spots.push({ x: 20, z: -2, vz: 0, model: 'transit', rot: 0 });

      await Promise.all(spots.map(async (s, i) => {
        const heavy = s.model ? HEAVY[s.model] : undefined;
        const def = s.model ? vehicleById(heavy?.def ?? s.model) : trafficDefs[i % trafficDefs.length];
        const color = heavy?.paint ?? TRAFFIC_COLORS[i % TRAFFIC_COLORS.length];
        const hx = heavy ? heavy.hx : CAR.hx, hy = heavy ? heavy.hy : CAR.hy, hz = heavy ? heavy.hz : CAR.hz;
        const sy = hy + 0.15;
        const srot = quatY(s.rot ?? 0);
        const d = RAPIER.RigidBodyDesc.dynamic().setTranslation(s.x, sy, s.z).setRotation(srot)
          .setLinvel(0, 0, s.vz).setLinearDamping(heavy ? 0.35 : 0.2)
          .setAngularDamping(heavy ? 1.6 : 0.5).setCcdEnabled(true);
        const rb = world.createRigidBody(d);
        if (heavy) heavyHandles.add(rb.handle);
        const mass = heavy ? heavy.mass : 1000 + rnd() * 700;
        const vol = 8 * hx * hy * hz;
        world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setDensity(mass / vol).setFriction(0.7).setRestitution(0.25), rb);
        const veh = await loadVehicleModel(def, { paint: color, targetLength: heavy ? heavy.len : 4.3, groundY: -hy });
        if (disposed) return;
        veh.group.traverse((o) => { if ((o as THREE.Mesh).isMesh) { o.castShadow = true; o.receiveShadow = true; } });
        if (heavy?.deco) decorateHeavy(veh.group, heavy.deco, hx, hy, hz);
        scene.add(veh.group);
        const value = heavy ? heavy.value : Math.round(500 + mass * 0.6);
        traffic.push({ body: rb, mesh: veh.group, value, peak: 0, hit: false, sx: s.x, sy, sz: s.z, svz: s.vz, srot });
      }));
      if (disposed) return;

      // pickups (aftertouch targets): multiplier + cash, floating over the far road
      const pickups: Pickup[] = [];
      const addPickup = (x: number, z: number, kind: 'mult' | 'cash') => {
        const g = new THREE.Group();
        const col = kind === 'mult' ? 0x2ee6c6 : 0xffce3a;
        const core = new THREE.Mesh(new THREE.IcosahedronGeometry(0.9, 0), new THREE.MeshStandardMaterial({ color: col, emissive: col, emissiveIntensity: 0.8, roughness: 0.3 }));
        g.add(core); g.position.set(x, 1.6, z); scene.add(g);
        pickups.push({ mesh: g, pos: new THREE.Vector3(x, 1.6, z), kind, taken: false });
      };
      // In the plow path & where the pile scatters, so they're actually reachable.
      addPickup(2, 0, 'mult'); addPickup(5, 2.4, 'cash'); addPickup(6, -2.4, 'mult'); addPickup(9, 0, 'cash');

      const allVeh: LoadedVehicle[] = [playerVeh];

      // ---------- Effects: crashbreaker shock sphere ----------
      const shock = new THREE.Mesh(
        new THREE.SphereGeometry(1, 24, 16),
        new THREE.MeshBasicMaterial({ color: 0xffa23a, transparent: true, opacity: 0, depthWrite: false }),
      );
      shock.visible = false; scene.add(shock);
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.9, 1.1, 56),
        new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }),
      );
      ring.rotation.x = -Math.PI / 2; ring.position.y = 0.06; ring.visible = false; scene.add(ring);
      const flash = new THREE.PointLight(0xffb060, 0, 80); scene.add(flash);

      // ---------- Run state ----------
      let runPhase: Phase = 'ready';
      setPhase('ready');
      let launchPeak = 0;
      let impacted = false;
      let sinceImpact = 0;
      let impactClock = 0; // performance.now() at first impact — real-time tally backstop
      let cbMeter = 0;         // 0..1
      let cbUsed = false;
      let timeScale = 1;
      let shake = 0;
      let settleTimer = 0;
      let shockT = -1;         // >=0 while shock animating
      let screenFlash = 0;     // 0..1 crashbreaker flash overlay
      let cbBonus = 0;
      let multFromPickups = 1;
      let cashBonus = 0;
      let flashT = 0;
      const centroid = new THREE.Vector3();

      const applyToMeshes = () => {
        const pt = player.translation(), pq = player.rotation();
        playerVeh.group.position.set(pt.x, pt.y, pt.z);
        playerVeh.group.quaternion.set(pq.x, pq.y, pq.z, pq.w);
        for (const t of traffic) {
          const tt = t.body.translation(), tq = t.body.rotation();
          t.mesh.position.set(tt.x, tt.y, tt.z);
          t.mesh.quaternion.set(tq.x, tq.y, tq.z, tq.w);
        }
        for (const d of destructibles) {
          const dt = d.body.translation(), dq = d.body.rotation();
          d.mesh.position.set(dt.x, dt.y, dt.z);
          d.mesh.quaternion.set(dq.x, dq.y, dq.z, dq.w);
        }
      };
      applyToMeshes();

      // Hydrant water jets: start when a hydrant is knocked from its spot (shoved or
      // toppled), then run a simple gravity fountain from the nozzle each frame.
      const UP = new THREE.Vector3();
      // One droplet's launch velocity: a strong upward jet with a little outward spray.
      const seedJet = (v: Float32Array, i: number) => {
        const a = Math.random() * Math.PI * 2, s = 0.5 + Math.random() * 1.4;
        v[i] = Math.cos(a) * s; v[i + 1] = 5.2 + Math.random() * 3.0; v[i + 2] = Math.sin(a) * s;
      };
      const stepSprays = (dt: number) => {
        for (const d of destructibles) {
          if (d.kind !== 'hydrant' || !d.spray || !d.sprayVel) continue;
          const tr = d.body.translation(), rot = d.body.rotation();
          if (!d.sprayed) {
            const moved = Math.hypot(tr.x - d.sx, tr.z - d.sz) > 0.25;
            UP.set(0, 1, 0).applyQuaternion(new THREE.Quaternion(rot.x, rot.y, rot.z, rot.w));
            const toppled = UP.y < 0.7;
            const lv = d.body.linvel();
            const struck = (lv.x * lv.x + lv.y * lv.y + lv.z * lv.z) > 6; // a solid hit (|v|>~2.4)
            if (moved || toppled || struck) {
              d.sprayed = true; d.spray.visible = true;
              const pos = d.spray.geometry.attributes.position.array as Float32Array;
              for (let i = 0; i < d.sprayVel.length; i += 3) { pos[i] = tr.x; pos[i + 1] = tr.y + 0.5; pos[i + 2] = tr.z; seedJet(d.sprayVel, i); }
            }
          }
          if (!d.sprayed) continue;
          const pos = d.spray.geometry.attributes.position.array as Float32Array;
          const v = d.sprayVel;
          const ox = tr.x, oy = tr.y + 0.5, oz = tr.z; // nozzle follows the (toppled) hydrant
          for (let i = 0; i < v.length; i += 3) {
            v[i + 1] -= 9.0 * dt;
            pos[i] += v[i] * dt; pos[i + 1] += v[i + 1] * dt; pos[i + 2] += v[i + 2] * dt;
            if (pos[i + 1] < 0.05) { pos[i] = ox; pos[i + 1] = oy; pos[i + 2] = oz; seedJet(v, i); } // recycle droplet
          }
          d.spray.geometry.attributes.position.needsUpdate = true;
        }
      };

      // initial camera: behind the player looking down the approach
      camera.position.set(START_X - 11, 6, 9);
      camera.lookAt(START_X + 6, 1, 0);

      const resetRun = () => {
        player.setTranslation({ x: START_X, y: CAR.hy + 0.15, z: 0 }, true);
        player.setLinvel({ x: 0, y: 0, z: 0 }, true); player.setAngvel({ x: 0, y: 0, z: 0 }, true);
        player.setRotation({ x: 0, y: 0, z: 0, w: 1 }, true);
        traffic.forEach((t) => {
          t.body.setTranslation({ x: t.sx, y: t.sy, z: t.sz }, true);
          t.body.setLinvel({ x: 0, y: 0, z: t.svz }, true); t.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
          t.body.setRotation(t.srot, true);
          t.peak = 0; t.hit = false;
        });
        destructibles.forEach((d) => {
          d.body.setTranslation({ x: d.sx, y: d.sy, z: d.sz }, true);
          d.body.setLinvel({ x: 0, y: 0, z: 0 }, true); d.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
          d.body.setRotation(d.srot, true);
          if (d.spray) { d.spray.visible = false; d.sprayed = false; }
        });
        pickups.forEach((p) => { p.taken = false; p.mesh.visible = true; });
        playerVeh.setPaint(car.paint);
        applyPlayerMass(); // pick up any Ram Weight upgrade bought between runs
        launchPeak = 0; impacted = false; sinceImpact = 0; cbMeter = 0; cbUsed = false; timeScale = 1; shake = 0; settleTimer = 0;
        shockT = -1; cbBonus = 0; multFromPickups = 1; cashBonus = 0;
        runPhase = 'ready'; setPhase('ready'); setTally(null);
        inp.current.launch = false; inp.current.steer = 0; inp.current.detonate = false;
        applyToMeshes();
      };

      // ---------- Loop ----------
      const FIXED = 1 / 120;
      let acc = 0, last = performance.now(), raf = 0, hudThrottle = 0, lastRestart = inp.current.restart;

      const score = () => {
        let base = 0, cars = 0;
        for (const t of traffic) { if (t.hit) { cars++; base += Math.min(t.value, t.value * Math.min(1, t.peak / 7)); } }
        const pileMult = Math.min(4, 1 + cars * 0.12) * multFromPickups;
        return { base: Math.round(base), cars, mult: +pileMult.toFixed(2), cbBonus: Math.round(cbBonus), cash: Math.round(cashBonus) };
      };

      const stepPhysics = (dt: number) => {
        // player control
        const lv = player.linvel();
        const speed = Math.hypot(lv.x, lv.y, lv.z);
        if (runPhase === 'launch' && !impacted) {
          const target = statsRef.current.launchSpeed; // m/s launch speed (car + Launch upgrade)
          // Slightly gentler pull so the car visibly builds speed over the long run-up.
          if (speed < target) player.applyImpulse({ x: (target - speed) * player.mass() * 0.05, y: 0, z: 0 }, true);
          player.applyImpulse({ x: 0, y: 0, z: -inp.current.steer * player.mass() * 0.03 }, true);
          launchPeak = Math.max(launchPeak, speed);
          const pt = player.translation();
          if (pt.x > -8 && (speed < launchPeak * 0.82 || Math.abs(lv.z) > 4)) {
            impacted = true; sinceImpact = 0; impactClock = performance.now(); runPhase = 'crashing'; setPhase('crashing');
            timeScale = 0.16; shake = 1.0;
            audio.impact(0.9, { glass: true, metal: true });
          }
        } else if (runPhase === 'crashing') {
          sinceImpact += dt;
          cbMeter = Math.min(1, cbMeter + dt * 0.18); // also fills over time so CB is always reachable
          // aftertouch: nudge the wreck while it still has momentum, and keep it
          // drifting forward a touch so you can steer into more traffic/pickups
          if (speed > 1.5) {
            player.applyImpulse({ x: 0, y: 0, z: -inp.current.steer * player.mass() * 0.05 }, true);
            if (inp.current.steer !== 0) player.applyImpulse({ x: player.mass() * 0.012, y: 0, z: 0 }, true);
          }
          // Armor plows the wreck deeper into the pile — a sustained forward shove
          // scaled by the Armor upgrade keeps momentum through the carnage.
          const armor = statsRef.current.armor;
          if (armor > 0 && speed > 1.2) player.applyImpulse({ x: player.mass() * 0.035 * armor, y: 0, z: 0 }, true);
        }

        world.step(eq);

        // collision-driven slow-mo + audio for fresh hits
        eq.drainCollisionEvents((_h1, _h2, started) => {
          if (started && impacted) { /* keep it cheap; big hits handled by speed below */ }
        });

        // scoring: a traffic car that gains speed has been hit
        let freshBig = false;
        for (const t of traffic) {
          const v = t.body.linvel();
          const s = Math.hypot(v.x, v.y, v.z);
          if (s > t.peak) t.peak = s;
          if (!t.hit && s > 2.2) {
            t.hit = true; cbMeter = Math.min(1, cbMeter + 0.12);
            if (impacted) freshBig = true;
          }
        }
        if (freshBig && timeScale > 0.9) { timeScale = 0.4; shake = Math.max(shake, 0.4); audio.impact(0.5, { metal: true }); }

        // pickups: grab by proximity of the player wreck
        if (impacted) {
          const pt = player.translation();
          for (const p of pickups) {
            if (p.taken) continue;
            if (Math.hypot(pt.x - p.pos.x, pt.z - p.pos.z) < 3.2) {
              p.taken = true; p.mesh.visible = false;
              if (p.kind === 'mult') { multFromPickups += 0.5; } else { cashBonus += 5000; }
              audio.blip(880, 0.1);
            }
          }
        }

        // crashbreaker detonation
        if (inp.current.detonate && cbMeter >= 1 && !cbUsed && impacted) {
          cbUsed = true; inp.current.detonate = false;
          const pt = player.translation();
          const cbPower = statsRef.current.cbPower; // Crashbreaker upgrade: 1.0 .. 2.0
          const R = 22 * cbPower;
          const push = 5 * cbPower;
          const hit = (rb: RAPIER.RigidBody) => {
            const p = rb.translation();
            const dx = p.x - pt.x, dz = p.z - pt.z; const d = Math.hypot(dx, dz);
            if (d > R) return;
            const f = (1 - d / R);
            const m = rb.mass();
            // Heavy vehicles get shoved but barely lofted — keeps the big box trucks
            // grounded and tumbling in place instead of rocketing up into the camera.
            const heavy = heavyHandles.has(rb.handle);
            // Loft scales gently with the upgrade (so a maxed blast spreads wider
            // instead of rocketing cars into orbit); radius + horizontal push scale fully.
            const up = (heavy ? 1.3 : 4.2) * (1 + (cbPower - 1) * 0.4);
            const spin = heavy ? 0.5 : 1.2;
            rb.applyImpulse({ x: (dx / (d || 1)) * f * m * push, y: f * m * up, z: (dz / (d || 1)) * f * m * push }, true);
            rb.applyTorqueImpulse({ x: (Math.random() - 0.5) * m * spin, y: (Math.random() - 0.5) * m * spin, z: (Math.random() - 0.5) * m * spin }, true);
            // Bump damping so the blast settles instead of bouncing forever.
            rb.setLinearDamping(0.7); rb.setAngularDamping(1.1);
          };
          for (const t of traffic) hit(t.body);
          hit(player);
          cbBonus += 12000;
          shockT = 0; shock.position.set(pt.x, pt.y + 0.5, pt.z); shock.visible = true;
          ring.position.set(pt.x, 0.06, pt.z); ring.visible = true;
          flash.position.set(pt.x, pt.y + 2, pt.z); flashT = 0.001;
          screenFlash = 1;
          timeScale = 0.3; shake = 1.1;
          audio.impact(1.0, { glass: true, metal: true });
        }

        // settle detection → tally. Use the FASTEST still-moving body (not the sum
        // of speeds) so a dense pile — or a couple of heavy buses creeping to a
        // halt — still reads as "settled" instead of hanging on residual motion.
        if (impacted) {
          let maxSpd = Math.hypot(lv.x, lv.y, lv.z);
          for (const t of traffic) { const v = t.body.linvel(); const s = Math.hypot(v.x, v.y, v.z); if (s > maxSpd) maxSpd = s; }
          if (maxSpd < 2.2) settleTimer += dt; else settleTimer = 0;
          // Give the player a real window to aftertouch & crashbreaker before the
          // tally: wait until things are calm AND enough time has passed (or the
          // crashbreaker has already gone off and settled).
          const ready = sinceImpact > 3.0 || (cbUsed && settleTimer > 0.6);
          // Backstop in BOTH sim-time and wall-clock: slow-mo stretches sim-time,
          // so cap real elapsed since impact too, or the tally can feel like it hangs.
          const realElapsed = (performance.now() - impactClock) / 1000;
          const forceEnd = sinceImpact > 5 || realElapsed > (cbUsed ? 12 : 9);
          if (((ready && settleTimer > 1.0) || forceEnd) && runPhase === 'crashing') {
            const sc = score();
            const total = Math.round(sc.base * sc.mult + sc.cbBonus + sc.cash);
            const creditsEarned = Math.max(0, Math.floor((total / CREDIT_DIV) * statsRef.current.valueMult));
            runPhase = 'tally'; setPhase('tally');
            setTally({ base: sc.base, mult: sc.mult, cbBonus: sc.cbBonus + sc.cash, total, cars: sc.cars, credits: creditsEarned });
            earnCredits(creditsEarned);
            audio.stopAmbient();
          }
        }
      };

      const loop = () => {
        raf = requestAnimationFrame(loop);
        const now = performance.now();
        let frameDt = Math.min(0.05, (now - last) / 1000); last = now;

        if (inp.current.restart !== lastRestart) { lastRestart = inp.current.restart; resetRun(); }
        if (runPhase === 'ready' && inp.current.launch) {
          applyPlayerMass(); // apply upgrades bought on the garage screen
          runPhase = 'launch'; setPhase('launch'); audio.startAmbient(false);
        }

        // ease slow-mo back toward 1 — punchy bullet-time, not a lingering crawl,
        // so the sim advances in roughly real time and settles promptly.
        timeScale += (1 - timeScale) * Math.min(1, frameDt * 1.4);
        if (timeScale > 0.99) timeScale = 1;

        if (runPhase === 'launch' || runPhase === 'crashing') {
          acc += frameDt * timeScale;
          let steps = 0;
          while (acc >= FIXED && steps < 8) { stepPhysics(FIXED); acc -= FIXED; steps++; }
        }
        applyToMeshes();
        stepSprays(frameDt);

        // spin pickups
        for (const p of pickups) if (!p.taken) p.mesh.rotation.y += frameDt * 1.5;

        // shock sphere + ground ring animation
        if (shockT >= 0) {
          shockT += frameDt;
          const o = Math.max(0, 0.55 - shockT * 1.3);
          shock.scale.setScalar(2 + shockT * 55); (shock.material as THREE.MeshBasicMaterial).opacity = o;
          const ro = Math.max(0, 0.9 - shockT * 1.1);
          ring.scale.setScalar(3 + shockT * 90); (ring.material as THREE.MeshBasicMaterial).opacity = ro;
          if (o <= 0 && ro <= 0) { shock.visible = false; ring.visible = false; shockT = -1; }
        }
        if (flashT > 0) { flashT += frameDt; flash.intensity = Math.max(0, 70 * (1 - flashT * 3)); if (flash.intensity <= 0) flashT = 0; }
        if (screenFlash > 0) { screenFlash = Math.max(0, screenFlash - frameDt * 2.6); if (flashRef.current) flashRef.current.style.opacity = String(screenFlash * 0.75); }

        // ---------- camera ----------
        const pt = player.translation();
        if (!impacted) {
          const want = new THREE.Vector3(pt.x - 11, 6.5, 9);
          camera.position.lerp(want, Math.min(1, frameDt * 3));
          camera.lookAt(pt.x + 8, 1.2, 0);
        } else {
          // frame the carnage centroid — but keep the camera trailing on the -x
          // approach inside the road corridor (|z| small) so it never clips into a
          // corner building when the pile drifts toward one.
          centroid.set(pt.x, 1, pt.z); let n = 1;
          for (const t of traffic) { if (t.hit) { const p = t.body.translation(); centroid.x += p.x; centroid.z += p.z; n++; } }
          centroid.multiplyScalar(1 / n); centroid.y = 1.5;
          const camZ = Math.max(-12, Math.min(12, centroid.z * 0.35 + 11));
          const want = new THREE.Vector3(centroid.x - 29, 18, camZ);
          camera.position.lerp(want, Math.min(1, frameDt * 1.6));
          const look = centroid.clone();
          if (shake > 0.001) { look.x += (Math.random() - 0.5) * shake; look.y += (Math.random() - 0.5) * shake; shake *= Math.pow(0.02, frameDt); }
          camera.lookAt(look);
        }

        // engine audio while launching
        if (runPhase === 'launch' && !impacted) {
          const lv = player.linvel(); audio.updateAmbient(Math.hypot(lv.x, lv.y, lv.z) * 3.6, timeScale, 0);
        }

        // throttled HUD update
        hudThrottle += frameDt;
        if (hudThrottle > 0.08) {
          hudThrottle = 0;
          const sc = score();
          setHud({ damage: Math.round(sc.base * sc.mult + sc.cbBonus + sc.cash), cars: sc.cars, mult: sc.mult, cb: cbMeter, cbReady: cbMeter >= 1 && !cbUsed && impacted });
        }

        renderer.render(scene, camera);
      };
      loop();

      const onResize = () => { camera.aspect = mount.clientWidth / mount.clientHeight; camera.updateProjectionMatrix(); renderer.setSize(mount.clientWidth, mount.clientHeight); };
      window.addEventListener('resize', onResize);
      cleanup.push(() => {
        cancelAnimationFrame(raf);
        window.removeEventListener('resize', onResize);
        audio.stopAmbient();
        envRT.dispose(); pmrem.dispose(); renderer.dispose(); world.free(); eq.free();
        for (const v of allVeh) v.group.traverse((o) => { const m = o as THREE.Mesh; if (m.geometry) m.geometry.dispose(); });
        if (renderer.domElement.parentNode) renderer.domElement.parentNode.removeChild(renderer.domElement);
      });
    })();

    return () => { disposed = true; cleanup.forEach((f) => f()); };
    // Re-init only when the CAR changes (new GLB/length); upgrades are read live
    // from statsRef and need no scene rebuild.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [car.id]);

  return (
    <div className="cm-root">
      <div className="cm-stage" ref={mountRef} />
      <div className="cm-flash" ref={flashRef} />

      <div className="cm-top">
        <button className="cm-x" onClick={() => close(false)} aria-label="Exit">✕</button>
        <div className="cm-score">
          <span className="cm-dmg">${hud.damage.toLocaleString('en-US')}</span>
          {hud.cars > 0 && <span className="cm-sub">{hud.cars} cars · ×{hud.mult.toFixed(1)}</span>}
        </div>
      </div>

      {(phase === 'launch' || phase === 'crashing') && (
        <div className="cm-cb">
          <div className="cm-cb-bar"><div className="cm-cb-fill" style={{ width: `${Math.round(hud.cb * 100)}%` }} /></div>
          <span className="cm-cb-lab">CRASHBREAKER</span>
        </div>
      )}

      {phase === 'ready' && (
        <div className="cm-garage">
          <div className="cm-garage-head">
            <div className="cm-garage-car-name">{car.name}</div>
            <div className="cm-garage-credits">◈ {credits.toLocaleString('en-US')}</div>
          </div>
          <div className="cm-garage-car">
            <div className="cm-garage-car-blurb">{car.blurb}</div>
            <div className="cm-stat-chips">
              <div className="cm-chip"><span className="cm-chip-k">LAUNCH</span><span className="cm-chip-v">{Math.round(ccStats.launchSpeed)} m/s</span></div>
              <div className="cm-chip"><span className="cm-chip-k">WEIGHT</span><span className="cm-chip-v">{Math.round(ccStats.mass).toLocaleString('en-US')} kg</span></div>
              <div className="cm-chip"><span className="cm-chip-k">ARMOR</span><span className="cm-chip-v">+{Math.round(ccStats.armor * 100)}%</span></div>
              <div className="cm-chip"><span className="cm-chip-k">BLAST</span><span className="cm-chip-v">×{ccStats.cbPower.toFixed(1)}</span></div>
              <div className="cm-chip"><span className="cm-chip-k">PAYOUT</span><span className="cm-chip-v">×{ccStats.valueMult.toFixed(2)}</span></div>
            </div>
          </div>

          <div className="cm-garage-tabs">
            <button className={`cm-tab${garageTab === 'upgrade' ? ' active' : ''}`} onClick={() => setGarageTab('upgrade')}>Upgrade</button>
            <button className={`cm-tab${garageTab === 'shop' ? ' active' : ''}`} onClick={() => setGarageTab('shop')}>Shop</button>
          </div>

          <div className="cm-garage-scroll">
            {garageTab === 'upgrade' ? (
              <div className="cm-upgrades">
                {UPGRADES.map((u) => {
                  const lvl = ups[u.key];
                  const cost = nextUpgradeCost(u.key, lvl);
                  const maxed = cost == null;
                  const afford = cost != null && credits >= cost;
                  return (
                    <div className="cm-upg-row" key={u.key}>
                      <div className="cm-upg-info">
                        <div className="cm-upg-name">{u.name}</div>
                        <div className="cm-upg-desc">{u.desc}</div>
                        <div className="cm-upg-pips">
                          {Array.from({ length: u.max }).map((_, i) => <span key={i} className={`cm-pip${i < lvl ? ' filled' : ''}`} />)}
                        </div>
                      </div>
                      <button className={`cm-upg-buy${maxed ? ' maxed' : ''}`} disabled={maxed || !afford} onClick={() => buyCrashUpgrade(car.id, u.key)}>
                        {maxed ? 'MAX' : `◈ ${cost!.toLocaleString('en-US')}`}
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="cm-shop">
                {CRASH_CARS.map((c) => {
                  const owned = ownedCars.includes(c.id);
                  const active = c.id === car.id;
                  const afford = credits >= c.price;
                  return (
                    <div className={`cm-shop-row${active ? ' active' : owned ? ' owned' : ' locked'}`} key={c.id}>
                      <div className="cm-shop-info">
                        <div className="cm-shop-name">{c.name}</div>
                        <div className="cm-shop-blurb">{c.blurb}</div>
                        <div className="cm-shop-stats">{c.baseLaunch} m/s · {c.baseMass.toLocaleString('en-US')} kg · ×{c.baseValueMult.toFixed(1)} payout</div>
                      </div>
                      <div className="cm-shop-action">
                        {!owned && <div className="cm-shop-price">◈ {c.price.toLocaleString('en-US')}</div>}
                        {active
                          ? <button className="cm-shop-buy active" disabled>ACTIVE</button>
                          : owned
                            ? <button className="cm-shop-buy select" onClick={() => selectCrashCar(c.id)}>SELECT</button>
                            : <button className="cm-shop-buy" disabled={!afford} onClick={() => buyCrashCar(c.id)}>BUY</button>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <button className="cm-garage-launch" onClick={launch}>LAUNCH ▶</button>
        </div>
      )}

      {phase === 'launch' && (
        <div className="cm-controls cm-steer-only">
          <button className="cm-after" onPointerDown={() => (inp.current.steer = 1)} onPointerUp={() => (inp.current.steer = 0)} onPointerLeave={() => (inp.current.steer = 0)}>◀</button>
          <span className="cm-aim">AIM</span>
          <button className="cm-after" onPointerDown={() => (inp.current.steer = -1)} onPointerUp={() => (inp.current.steer = 0)} onPointerLeave={() => (inp.current.steer = 0)}>▶</button>
        </div>
      )}

      {phase === 'crashing' && (
        <div className="cm-controls">
          <button className="cm-after" onPointerDown={() => (inp.current.steer = 1)} onPointerUp={() => (inp.current.steer = 0)} onPointerLeave={() => (inp.current.steer = 0)}>◀</button>
          <button className={`cm-detonate${hud.cbReady ? ' ready' : ''}`} disabled={!hud.cbReady} onPointerDown={() => (inp.current.detonate = true)}>CRASHBREAKER</button>
          <button className="cm-after" onPointerDown={() => (inp.current.steer = -1)} onPointerUp={() => (inp.current.steer = 0)} onPointerLeave={() => (inp.current.steer = 0)}>▶</button>
        </div>
      )}

      {phase === 'tally' && tally && (() => {
        const medal = medalFor(tally.total);
        return (
          <div className="cm-tally">
            <div className="cm-tally-card">
              {medal && <div className="cm-medal" style={{ color: medal.color }}>{medal.name}</div>}
              <div className="cm-tally-total">${tally.total.toLocaleString('en-US')}</div>
              <div className="cm-tally-rows">
                <div><span>Impact damage</span><span>${tally.base.toLocaleString('en-US')}</span></div>
                <div><span>Pile-up multiplier</span><span>×{tally.mult.toFixed(2)}</span></div>
                <div><span>Crashbreaker & pickups</span><span>+${tally.cbBonus.toLocaleString('en-US')}</span></div>
                <div className="cm-tally-cars"><span>Vehicles wrecked</span><span>{tally.cars}</span></div>
                <div className="cm-tally-credits"><span>Credits earned</span><span>◈ {tally.credits.toLocaleString('en-US')}</span></div>
              </div>
              <div className="cm-tally-actions">
                <button className="btn btn-ghost" onClick={() => close(false)}>Done</button>
                <button className="btn btn-primary" onClick={restart}>Crash Again</button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
