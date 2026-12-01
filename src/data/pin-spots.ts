import { SPOTS } from './spots.ts';
import { MAP_PLACES } from './kansai-outings.ts';

/** Extra regional landmarks defined in views.ts, mirrored here so Node tests avoid WebGL/map imports. */
export const EXTRA_LANDMARK_IDS = [
  'hikone',
  'yogo',
  'hiei',
  'todaiji',
  'kasuga',
  'heijoPalace',
  'kix',
  'itami',
  'kobeAirport',
  'osakaStation',
  'usj',
  'abenoHarukas',
  'umedaSky',
  'tsutenkaku',
] as const;

const ALL_IDS = Array.from(
  new Set([
    ...SPOTS.map((s) => s.id),
    ...MAP_PLACES.map((p) => p.id),
    ...EXTRA_LANDMARK_IDS,
  ]),
);

export type PinSpotId =
  | (typeof SPOTS)[number]['id']
  | (typeof MAP_PLACES)[number]['id']
  | (typeof EXTRA_LANDMARK_IDS)[number];

/** Every 3D map pin ID accepted in trip frontmatter (`spot`) and per-photo overrides (`photos[].spot`). */
export const PIN_SPOT_IDS = ALL_IDS as [PinSpotId, ...PinSpotId[]];
