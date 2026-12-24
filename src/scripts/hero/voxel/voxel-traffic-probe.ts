/** Reusable live traffic audio snapshot filled with zero allocations by `buildVoxelCarsSteps().update`. */
export interface TrafficAudioProbe {
  /** Weighted moving-car flow density near audio anchor (0..1) */
  flowDensity: number;
  /** True if a moving car (velocity > 1.5 m/s) is within 180 m of audio anchor */
  hasNearest: boolean;
  /** Squared distance from audio anchor to nearest moving car (`Infinity` when none) */
  nearestDistSq: number;
  carX: number;
  carY: number;
  carZ: number;
  carVx: number;
  carVz: number;
  carSpeed: number;
  carIsBus: boolean;
}

export function createTrafficAudioProbe(): TrafficAudioProbe {
  return {
    flowDensity: 0,
    hasNearest: false,
    nearestDistSq: Infinity,
    carX: 0,
    carY: 0,
    carZ: 0,
    carVx: 0,
    carVz: 0,
    carSpeed: 0,
    carIsBus: false,
  };
}

export function resetTrafficAudioProbe(probe: TrafficAudioProbe): void {
  probe.flowDensity = 0;
  probe.hasNearest = false;
  probe.nearestDistSq = Infinity;
  probe.carX = 0;
  probe.carY = 0;
  probe.carZ = 0;
  probe.carVx = 0;
  probe.carVz = 0;
  probe.carSpeed = 0;
  probe.carIsBus = false;
}
