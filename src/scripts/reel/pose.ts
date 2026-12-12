/**
 * Poses for the photo reel: a convex drum of portrait photo cards seen from outside, turning
 * continuously as a carousel. Everything is a pure function of the layout and spin angle, so the
 * motion can be tested without a browser.
 *
 * Drum space: x to the right, y down (as in CSS), z toward the viewer. Relative to the drum centre
 * at (0, 0, -R), a card at angle a sits at (R sin a, 0, R cos a) and faces outward, so a = 0 sits
 * on the z = 0 screen plane (nearest and largest) and a = ±π is at the back.
 */

export const TAU = Math.PI * 2;
export const AUTO_SPIN = 0.16;
export const DRAG_CARDS_TOUCH = 0.45;
export const DRAG_CARDS_MOUSE = 0.75;

/** Convert horizontal pointer travel (px) to drum rotation (rad). */
export const pxToSpin = (dx: number, layout: ReelLayout, touch: boolean) =>
  (dx * (TAU / layout.count)) / (layout.width * (touch ? DRAG_CARDS_TOUCH : DRAG_CARDS_MOUSE));

/** Ease current angular velocity continuously toward the target idle spin without stopping or jerking. */
export const stepSpinVelocity = (vel: number, dt: number, targetVel = -AUTO_SPIN, rate = 2.6) =>
  vel + (targetVel - vel) * (1 - Math.exp(-Math.max(0, dt) * rate));

export interface ReelLayout {
  /** cards around the drum */
  count: number;
  /** card width in px (3:4 portrait) */
  width: number;
  /** drum radius in px */
  radius: number;
  /** camera distance in front of the front-most card (z = 0), px */
  perspective: number;
}

export interface CardPose {
  /** where on the drum, radians, wrapped to (-π, π] */
  angle: number;
  opacity: number;
  /** false once the card has faded out toward the side or back of the drum */
  visible: boolean;
  /** z of the card's centre relative to the drum centre (+R at front, -R at back), px */
  depth: number;
  /** perspective scale factor at the card's centre (1 at a = 0, smaller toward the sides) */
  scale: number;
  /** whole turns made so far: photos change only while the card is out of sight */
  cycle: number;
  /** CSS transform for the card inside the drum */
  transform: string;
}

export const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
/** Wrap an angle to (-π, π]. */
export const wrapAngle = (a: number) => {
  const w = a - TAU * Math.floor((a + Math.PI) / TAU);
  return w === -Math.PI ? Math.PI : w;
};

/** Card size, count and convex drum geometry for a stage of this width. */
export function layoutFor(stageWidth: number): ReelLayout {
  const narrow = stageWidth < 700;
  const count = narrow ? 12 : 16;
  const width = narrow
    ? Math.round(Math.min(230, Math.max(180, stageWidth * 0.56)))
    : Math.round(Math.min(336, Math.max(220, stageWidth * 0.225)));
  const radius = (count * width * 1.1) / TAU;
  return { count, width, radius, perspective: radius * (narrow ? 1.5 : 1.75) };
}

/** Perspective horizon angle (rad) where a tangent card on the drum turns edge-on to the viewer. */
export const horizonAngle = (layout: ReelLayout) =>
  Math.acos(layout.radius / (layout.perspective + layout.radius));

/** Where card slot i is and how it looks on the convex drum. */
export function cardPose(i: number, layout: ReelLayout, spin: number): CardPose {
  const n = layout.count;
  const raw = (i / n) * TAU + spin;
  const angle = wrapAngle(raw);

  const r = layout.radius;
  const p = layout.perspective;
  const depth = r * Math.cos(angle);
  const scale = p / (p + (r - depth));

  // Fade out smoothly before the drum's perspective horizon so cards never appear edge-on or mirrored.
  const fadeEnd = horizonAngle(layout) - 0.05;
  const fadeStart = fadeEnd - 0.36;
  const absAngle = Math.abs(angle);
  const opacity = absAngle >= fadeEnd ? 0 : 1 - clamp01((absAngle - fadeStart) / (fadeEnd - fadeStart));
  const visible = opacity > 0.01;
  const cycle = Math.floor((raw + Math.PI) / TAU);
  return {
    angle,
    opacity,
    visible,
    depth,
    scale,
    cycle,
    transform: `translateZ(${(-r).toFixed(1)}px) rotateY(${angle.toFixed(4)}rad) translateZ(${r.toFixed(1)}px)`,
  };
}

/** Which photo slot i shows: slots pick up the next photos each time they pass behind the drum. */
export const photoFor = (i: number, cycle: number, count: number, photos: number) =>
  photos > 0 ? (((i - cycle * count) % photos) + photos) % photos : -1;
