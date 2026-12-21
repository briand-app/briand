export type FleetTierId = 'free' | 'starter' | 'builder' | 'pro';

export interface FleetTierSpec {
  id: FleetTierId;
  label: string;
  monthlyPriceUsd: number;
  cpuKind: 'shared' | 'performance';
  cpus: number;
  memoryMb: number;
  volumeGb: number;
  maxLots: number;
  maxConcurrentLots: number;
  maxActiveHoursPerMonth: number;
  idleSuspendSeconds: number;
  includedInferenceUsd: number;
  hourlyComputeUsd: number;
  fixedStorageFloorUsd: number;
  description: string;
}

/** Worker volume storage rates: $0.15/GB/mo for volume storage + ~$0.08/mo base floor. */
export const WORKER_VOLUME_USD_PER_GB_MONTH = 0.15;
export const WORKER_ROOTFS_FLOOR_USD_MONTH = 0.08;

/** Upgradable tier schedule modeled on pooled VM worker lots. */
export const FLEET_TIERS: Readonly<Record<FleetTierId, FleetTierSpec>> = {
  free: {
    id: 'free',
    label: 'Free Sandbox',
    monthlyPriceUsd: 0,
    cpuKind: 'shared',
    cpus: 1,
    memoryMb: 512,
    volumeGb: 1,
    maxLots: 3,
    maxConcurrentLots: 1,
    maxActiveHoursPerMonth: 15,
    idleSuspendSeconds: 60,
    includedInferenceUsd: 0.25,
    hourlyComputeUsd: 0.0051,
    fixedStorageFloorUsd: 0.23,
    description: '3 worker lots on an auto-suspending sandbox machine.',
  },
  starter: {
    id: 'starter',
    label: 'Starter Fleet ($5/mo)',
    monthlyPriceUsd: 5,
    cpuKind: 'shared',
    cpus: 2,
    memoryMb: 2048,
    volumeGb: 2,
    maxLots: 20,
    maxConcurrentLots: 4,
    maxActiveHoursPerMonth: 300,
    idleSuspendSeconds: 60,
    includedInferenceUsd: 1.25,
    hourlyComputeUsd: 0.0183,
    fixedStorageFloorUsd: 0.38,
    description: '1 dedicated 2 vCPU / 2 GB RAM machine with 20 worker lots, 2 GB NVMe, and 60s auto-suspend.',
  },
  builder: {
    id: 'builder',
    label: 'Builder Fleet ($15/mo)',
    monthlyPriceUsd: 15,
    cpuKind: 'shared',
    cpus: 2,
    memoryMb: 2048,
    volumeGb: 10,
    maxLots: 50,
    maxConcurrentLots: 10,
    maxActiveHoursPerMonth: 730,
    idleSuspendSeconds: 60,
    includedInferenceUsd: 4.0,
    hourlyComputeUsd: 0.0183,
    fixedStorageFloorUsd: 1.58,
    description: '50 worker lots, up to 10 running concurrently, 10 GB NVMe volume, and 24/7 active compute allowance.',
  },
  pro: {
    id: 'pro',
    label: 'Pro Fleet ($35/mo)',
    monthlyPriceUsd: 35,
    cpuKind: 'shared',
    cpus: 4,
    memoryMb: 4096,
    volumeGb: 30,
    maxLots: 100,
    maxConcurrentLots: 25,
    maxActiveHoursPerMonth: 730,
    idleSuspendSeconds: 60,
    includedInferenceUsd: 10.0,
    hourlyComputeUsd: 0.0366,
    fixedStorageFloorUsd: 4.58,
    description: '100 worker lots on a 4 vCPU / 4 GB RAM machine with 30 GB NVMe and $10/mo included inference.',
  },
} as const;

export function isFleetTierId(value: unknown): value is FleetTierId {
  return typeof value === 'string' && value in FLEET_TIERS;
}

export interface MonthlyCostEstimate {
  tier: FleetTierId;
  activeHours: number;
  storageCostUsd: number;
  computeCostUsd: number;
  totalInfraCostUsd: number;
  breakEvenActiveHours: number;
}

export function estimateMonthlyInfraCost(tierId: FleetTierId, activeHours: number): MonthlyCostEstimate {
  const tier = FLEET_TIERS[tierId];
  const clampedHours = Math.max(0, Math.min(730, activeHours));
  const storageCostUsd = Number(
    (tier.volumeGb * WORKER_VOLUME_USD_PER_GB_MONTH + WORKER_ROOTFS_FLOOR_USD_MONTH).toFixed(2),
  );
  const computeCostUsd = Number((clampedHours * tier.hourlyComputeUsd).toFixed(2));
  const totalInfraCostUsd = Number((storageCostUsd + computeCostUsd).toFixed(2));
  const breakEvenActiveHours =
    tier.monthlyPriceUsd <= storageCostUsd
      ? 0
      : Math.floor((tier.monthlyPriceUsd - storageCostUsd) / tier.hourlyComputeUsd);
  return {
    tier: tierId,
    activeHours: clampedHours,
    storageCostUsd,
    computeCostUsd,
    totalInfraCostUsd,
    breakEvenActiveHours,
  };
}
