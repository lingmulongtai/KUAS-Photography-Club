import type { FlightVehicle } from './scene.ts';

export type QuickExploreMode = 'walk' | FlightVehicle;

const DIGIT_TO_MODE: Readonly<Record<string, QuickExploreMode>> = {
  Digit1: 'walk',
  Digit2: 'eagle',
  Digit3: 'car',
  Digit4: 'cat',
  Digit5: 'airliner',
};

/**
 * Resolve unified 1-key mode switching (`1` Walk / Explore, `2` Eagle Flight, `3` Street Car,
 * `4` Rooftop Cat, `5` Airliner 787).
 *
 * Inside Airliner flight, plain `Digit1..5` stay reserved for the 5 airliner camera angles
 * (`scene.ts`), while `Shift+Digit1..5` still switches modes immediately with zero conflict.
 */
export function resolveQuickModeKey(
  code: string,
  opts: { shiftKey: boolean; inAirliner: boolean },
): QuickExploreMode | null {
  const mapped = DIGIT_TO_MODE[code];
  if (!mapped) return null;
  if (opts.inAirliner && !opts.shiftKey) return null;
  return mapped;
}
