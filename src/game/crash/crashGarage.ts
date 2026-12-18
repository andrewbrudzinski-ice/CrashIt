/**
 * Crash Garage — the arcade "crash for cash" progression for Crash Mode.
 *
 * This is deliberately separate from the deep engineering builder (`builds` +
 * `deriveStats`). Crash Mode is a Burnout/Earn-to-Die style loop: launch a car
 * into the junction, earn credits from the carnage, then spend them to (a) buy
 * progressively better cars and (b) level up the active car's upgrade tracks.
 *
 * Genre references: Earn to Die (garage between runs — one big engine vs. many
 * small upgrades), Hill Climb Racing (per-vehicle leveled upgrade tracks with
 * escalating cost), CSR/Car Crash! (price-ordered car shop, each faster/heavier/
 * worth more). The numbers below are tuned to that loop.
 */

export interface CrashCar {
  id: string;
  name: string;
  /** VehicleDef id (the GLB to load for the player car). */
  model: string;
  paint: string;
  /** Credit price. The first car is free (price 0, owned by default). */
  price: number;
  /** Target visual length in metres (also scales the player collider). */
  length: number;
  /** Base launch speed (m/s) before the Launch upgrade. */
  baseLaunch: number;
  /** Base mass (kg) before the Ram Weight upgrade. */
  baseMass: number;
  /** Base credit multiplier before the Payout upgrade. */
  baseValueMult: number;
  blurb: string;
}

/**
 * Ordered by price — each car is gradually better (heavier / faster / worth
 * more). The value multiplier spread is deliberately gentle (1.0 -> 1.9): credits
 * already scale linearly with the damage a heavier/faster car causes, so a big
 * multiplier on top would flood the economy. The multiplier is a modest bonus,
 * not the main driver — the main driver is "cause more damage, earn more".
 */
export const CRASH_CARS: CrashCar[] = [
  { id: 'beater',  name: 'Street Beater',   model: 'metro',       paint: '#9aa2ad', price: 0,     length: 3.9, baseLaunch: 46, baseMass: 1150, baseValueMult: 1.0,  blurb: 'A clapped-out hatchback. Free, slow, and gutless — but it still rolls.' },
  { id: 'cruiser', name: 'City Cruiser',    model: 'aria',        paint: '#2f6fb0', price: 4000,  length: 4.3, baseLaunch: 50, baseMass: 1350, baseValueMult: 1.1,  blurb: 'A solid sedan with a bit more weight behind the nose.' },
  { id: 'muscle',  name: 'Muscle Bruiser',  model: 'vortex',      paint: '#b5341f', price: 9000,  length: 4.6, baseLaunch: 56, baseMass: 1600, baseValueMult: 1.2,  blurb: 'Big V8 up front. Launches hard and shrugs off the first few hits.' },
  { id: 'pursuit', name: 'Pursuit Special', model: 'interceptor', paint: '#1c1f24', price: 16000, length: 4.8, baseLaunch: 60, baseMass: 1700, baseValueMult: 1.3,  blurb: 'Interceptor-spec. Fast off the line and built to carry speed.' },
  { id: 'hauler',  name: 'Heavy Hauler',    model: 'titan',       paint: '#c57a1e', price: 26000, length: 5.2, baseLaunch: 56, baseMass: 2100, baseValueMult: 1.45, blurb: 'A brick on wheels. Momentum you can feel in the pile-up.' },
  { id: 'jugg',    name: 'Juggernaut',      model: 'atlas',       paint: '#3a4b63', price: 40000, length: 5.0, baseLaunch: 58, baseMass: 2400, baseValueMult: 1.55, blurb: 'Full-size SUV mass. Plows through traffic like it isn\'t there.' },
  { id: 'velocity',name: 'Velocity GT',     model: 'falcon',      paint: '#e0b100', price: 60000, length: 4.4, baseLaunch: 72, baseMass: 1500, baseValueMult: 1.7,  blurb: 'A missile. Hits the junction before the drivers even look up.' },
  { id: 'rig',     name: 'Demolition Rig',  model: 'hauler',      paint: '#d23b2a', price: 90000, length: 6.5, baseLaunch: 54, baseMass: 3200, baseValueMult: 1.9,  blurb: 'A repurposed city bus. The ultimate wrecking ball.' },
];

export type UpgradeKey = 'launch' | 'weight' | 'armor' | 'crashbreaker' | 'payout';

export interface UpgradeDef {
  key: UpgradeKey;
  name: string;
  desc: string;
  max: number;
  /** Cost to buy level i+1 (index 0 = first level). length === max. */
  costs: number[];
}

export const UPGRADES: UpgradeDef[] = [
  { key: 'launch',       name: 'Launch Power',  desc: '+4 m/s launch speed — more momentum into the junction.', max: 5, costs: [600, 1200, 2200, 3800, 6000] },
  { key: 'weight',       name: 'Ram Weight',    desc: '+160 kg — throws more force through the pile-up.',        max: 5, costs: [500, 1000, 1900, 3200, 5200] },
  { key: 'armor',        name: 'Armor',         desc: 'Keeps your momentum through impacts — plow deeper.',      max: 5, costs: [700, 1400, 2500, 4200, 6800] },
  { key: 'crashbreaker', name: 'Crashbreaker',  desc: 'Bigger detonation blast radius and force.',               max: 5, costs: [800, 1600, 3000, 5000, 8000] },
  { key: 'payout',       name: 'Payout',        desc: '+8% credits earned from every crash.',                    max: 5, costs: [900, 1800, 3400, 5600, 9000] },
];

export type CarUpgrades = Record<UpgradeKey, number>;

export const EMPTY_UPGRADES: CarUpgrades = { launch: 0, weight: 0, armor: 0, crashbreaker: 0, payout: 0 };

/** Fully resolved, sim-ready stats for the active crash car at its current levels. */
export interface CrashCarStats {
  model: string;
  paint: string;
  length: number;
  /** Launch target speed (m/s). */
  launchSpeed: number;
  mass: number; // kg
  /** 0..~0.65 — momentum retention / forward shove through the pile. */
  armor: number;
  /** Crashbreaker power multiplier (radius & impulse). */
  cbPower: number;
  /** Credit multiplier applied to the run's payout. */
  valueMult: number;
}

export function crashCarById(id: string): CrashCar | undefined {
  return CRASH_CARS.find((c) => c.id === id);
}

export function upgradeDef(key: UpgradeKey): UpgradeDef {
  return UPGRADES.find((u) => u.key === key)!;
}

/** Cost to buy the next level, or null if already maxed. */
export function nextUpgradeCost(key: UpgradeKey, currentLevel: number): number | null {
  const def = upgradeDef(key);
  if (currentLevel >= def.max) return null;
  return def.costs[currentLevel];
}

/** Normalize a (possibly partial / legacy) upgrade record. */
export function normalizeUpgrades(u: Partial<CarUpgrades> | undefined): CarUpgrades {
  return {
    launch: u?.launch ?? 0,
    weight: u?.weight ?? 0,
    armor: u?.armor ?? 0,
    crashbreaker: u?.crashbreaker ?? 0,
    payout: u?.payout ?? 0,
  };
}

export function crashCarStats(car: CrashCar, upgrades: Partial<CarUpgrades> | undefined): CrashCarStats {
  const u = normalizeUpgrades(upgrades);
  return {
    model: car.model,
    paint: car.paint,
    length: car.length,
    launchSpeed: car.baseLaunch + u.launch * 4,
    mass: car.baseMass + u.weight * 160,
    armor: Math.min(0.65, u.armor * 0.13),
    cbPower: 1 + u.crashbreaker * 0.2,
    valueMult: car.baseValueMult + u.payout * 0.08,
  };
}
