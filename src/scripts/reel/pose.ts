/**
 * Poses for the photo reel: a ring of portrait photo cards that turns continuously as a carousel.
 * Everything is a pure function of the layout and spin angle, so the motion can be tested without
 * a browser.
 *
 * Ring space: x to the right, y down (as in CSS), z toward the viewer. A card at angle a sits at
 * (R sin a, 0, -R cos a) and faces the centre, so a = 0 is straight ahead and a = ±π is behind.
 */

export const TAU = Math.PI * 2;
export const AUTO_SPIN = 0.16;
export const DRAG_CARDS_TOUCH = 0.52;
export const DRAG_CARDS_MOUSE = 0.75;

/** Convert horizontal pointer travel (px) to ring rotation (rad). */
export const pxToSpin = (dx: number, layout: ReelLayout, touch: boolean) =>
  (dx * (TAU / layout.count)) / (layout.width * (touch ? DRAG_CARDS_TOUCH : DRAG_CARDS_MOUSE));

/** Ease current angular velocity continuously toward the target idle spin without stopping or jerking. */
export const stepSpinVelocity = (vel: number, dt: number, targetVel = -AUTO_SPIN, rate = 2.6) =>
  vel + (targetVel - vel) * (1 - Math.exp(-Math.max(0, dt) * rate));

export interface ReelLayout {
  /** cards on the ring */
  count: number;
  /** card width in px */
  width: number;
  /** ring radius in px */
  radius: number;
  /** perspective distance in px */
  perspective: number;
}

export interface CardPose {
  /** where on the ring, radians, wrapped to (-π, π] */
  angle: number;
  opacity: number;
  /** false once the card is behind or right on top of the viewer */
  visible: boolean;
  /** depth of the card's centre toward the viewer, px */
  depth: number;
  /** whole turns made so far: photos change only while the card is out of sight */
  cycle: number;
  /** CSS transform for the card inside the ring */
  transform: string;
}

export const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** Wrap an angle to (-π, π]. */
export const wrapAngle = (a: number) => {
  const w = a - TAU * Math.floor((a + Math.PI) / TAU);
  return w === -Math.PI ? Math.PI : w;
};

/** Card size, count and ring geometry for a stage of this width. */
export function layoutFor(stageWidth: number): ReelLayout {
  const narrow = stageWidth < 700;
  const count = narrow ? 12 : 16;
  const width = Math.round(Math.min(340, Math.max(150, stageWidth * (narrow ? 0.5 : 0.26))));
  // cards almost touch round the ring
  const radius = (count * width * 1.06) / TAU;
  return { count, width, radius, perspective: radius * (narrow ? 1.4 : 0.9) };
}

/** Where card slot i is and how it looks. */
export function cardPose(i: number, layout: ReelLayout, spin: number): CardPose {
  const n = layout.count;
  const raw = (i / n) * TAU + spin;
  const angle = wrapAngle(raw);

  const r = layout.radius;
  const depth = -r * Math.cos(angle);

  // anything at or behind the viewer is hidden, and cards about to pass right by fade out
  const opacity = 1 - clamp01((depth - layout.perspective * 0.15) / (layout.perspective * 0.25));
  const visible = opacity > 0.01 && depth < layout.perspective * 0.8;
  const cycle = Math.floor((raw + Math.PI) / TAU);
  return {
    angle,
    opacity,
    visible,
    depth,
    cycle,
    transform: `rotateY(${(-angle).toFixed(4)}rad) translateZ(${(-r).toFixed(1)}px)`,
  };
}

/** Which photo slot i shows: slots pick up the next photos each time they pass behind the viewer. */
export const photoFor = (i: number, cycle: number, count: number, photos: number) =>
  photos > 0 ? (((i - cycle * count) % photos) + photos) % photos : -1;
