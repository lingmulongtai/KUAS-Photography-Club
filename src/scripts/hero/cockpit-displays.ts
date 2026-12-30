import type { AirlinerFlightState } from './airliner-flight';

const clamp = (v: number, lo: number, hi: number, fallback = lo): number =>
  Number.isFinite(v) ? (v < lo ? lo : v > hi ? hi : v) : fallback;

const wrap360 = (deg: number): number => ((((deg % 360) + 360) % 360) || 0);

export interface CockpitDisplaySnapshot {
  speedKt: number;
  mach: number;
  altitudeFt: number;
  altitudeAglM: number;
  verticalSpeedFpm: number;
  headingDeg: number;
  pitchDeg: number;
  bankDeg: number;
  engineN1: number;
  throttle: number;
  flaps: 0 | 15 | 30;
  gearDeploy: number;
  gearDown: boolean;
  spoilers: number;
  reverser: number;
  stallWarning: boolean;
  gearWarning: boolean;
  assistEnabled: boolean;
  phase: AirlinerFlightState['phase'];
  runwayLabel: string;
  distKm: number | null;
  locDots: number | null;
  gsDots: number | null;
  navDestCode: string | null;
  navBearingDeg: number | null;
  navRelBearingDeg: number | null;
  navDistKm: number | null;
  navEtaSec: number | null;
  navTodKm: number | null;
  navTodActive: boolean;
  runwayHeadingDeg: number | null;
  glideSlopeAngleDeg: number | null;
  windDirDeg: number;
  windKt: number;
  gLoad: number;
  nightMode: boolean;
}

export interface CockpitDisplayExtraInput {
  runwayLabel?: string;
  distKm?: number | null;
  locDots?: number | null;
  gsDots?: number | null;
  navDestCode?: string | null;
  navBearingDeg?: number | null;
  navRelBearingDeg?: number | null;
  navDistKm?: number | null;
  navEtaSec?: number | null;
  navTodKm?: number | null;
  navTodActive?: boolean;
  runwayHeadingDeg?: number | null;
  glideSlopeAngleDeg?: number | null;
  windDirDeg?: number;
  windKt?: number;
  nightMode?: boolean;
}

const wrapSigned180 = (deg: number): number => {
  if (!Number.isFinite(deg)) return 0;
  const d = ((((deg + 180) % 360) + 360) % 360) - 180;
  return d === -180 ? 180 : d;
};

/** Select an authentic Boeing 787 ND range ring scale (km) to frame the active route/approach target cleanly. */
export function selectNdRangeKm(distKm: number | null): number {
  if (distKm === null || !Number.isFinite(distKm) || distKm <= 0) return 20;
  if (distKm <= 10) return 10;
  if (distKm <= 20) return 20;
  if (distKm <= 40) return 40;
  if (distKm <= 80) return 80;
  if (distKm <= 160) return 160;
  if (distKm <= 320) return 320;
  return 640;
}

/** Project a target at `(relBearingDeg, distKm)` onto the ND compass arc (`ndR` px = `rangeKm`). */
export function projectNdTarget(
  cx: number,
  cy: number,
  ndR: number,
  relBearingDeg: number,
  distKm: number,
  rangeKm: number,
): { x: number; y: number; clamped: boolean; frac: number } {
  const safeRange = Math.max(1, Number.isFinite(rangeKm) ? rangeKm : 20);
  const safeDist = Math.max(0, Number.isFinite(distKm) ? distKm : 0);
  const rawFrac = safeDist / safeRange;
  const clamped = rawFrac > 0.96;
  const frac = Math.min(0.96, rawFrac);
  const rad = (wrapSigned180(relBearingDeg) * Math.PI) / 180;
  return {
    x: cx + Math.sin(rad) * ndR * frac,
    y: cy - Math.cos(rad) * ndR * frac,
    clamped,
    frac,
  };
}

/** Compute Boeing 787 magenta Flight Director pitch & roll command bars (degrees relative to current attitude). */
export function computeFlightDirectorCmd(s: CockpitDisplaySnapshot): {
  active: boolean;
  pitchCmdDeg: number;
  rollCmdDeg: number;
} {
  if (s.phase === 'stopped' || s.phase === 'rollout') {
    return { active: false, pitchCmdDeg: 0, rollCmdDeg: 0 };
  }
  const hasIls = s.locDots !== null && s.gsDots !== null;
  const hasNav = s.navRelBearingDeg !== null && Number.isFinite(s.navRelBearingDeg);
  if (!hasIls && !hasNav && !s.assistEnabled) {
    return { active: false, pitchCmdDeg: 0, rollCmdDeg: 0 };
  }
  let rollTargetDeg = 0;
  if (s.locDots !== null) {
    // Positive locDots = aircraft right of centerline -> bank left (-roll) to intercept
    const hdgErr =
      s.runwayHeadingDeg !== null ? wrapSigned180(s.runwayHeadingDeg - s.headingDeg) : 0;
    rollTargetDeg = clamp(hdgErr * 0.75 - s.locDots * 9.5, -25, 25, 0);
  } else if (hasNav) {
    rollTargetDeg = clamp(wrapSigned180(s.navRelBearingDeg as number) * 0.65, -25, 25, 0);
  }
  let pitchTargetDeg = 2.0;
  if (s.phase === 'takeoff') {
    pitchTargetDeg = 12.0;
  } else if (s.gsDots !== null) {
    // Positive gsDots = aircraft above glideslope -> command pitch down relative to -3 deg approach attitude
    pitchTargetDeg = clamp(0.8 - s.gsDots * 2.8, -8, 10, 0);
  } else if (s.navTodActive) {
    pitchTargetDeg = -2.2;
  } else {
    pitchTargetDeg = clamp(1.5 - s.verticalSpeedFpm * 0.0012, -5, 10, 1.5);
  }
  return {
    active: true,
    pitchCmdDeg: clamp(pitchTargetDeg - s.pitchDeg, -14, 14, 0),
    rollCmdDeg: clamp(rollTargetDeg - s.bankDeg, -26, 26, 0),
  };
}

export function extractCockpitDisplaySnapshot(
  state: AirlinerFlightState,
  extra?: CockpitDisplayExtraInput,
): CockpitDisplaySnapshot {
  const speedKt = clamp(state.speed * 1.943844, 0, 620);
  const altM = Math.max(0, Number.isFinite(state.y) ? state.y : 0);
  const tempK = Math.max(216.65, 288.15 - 0.0065 * altM);
  const soundMps = 340.294 * Math.sqrt(tempK / 288.15);
  const mach = clamp(state.speed / Math.max(soundMps, 1), 0, 1.2);
  const altitudeFt = Math.max(0, Math.round((altM * 3.280839895) / 10) * 10);
  const altitudeAglM = Math.max(0, Number.isFinite(state.wheelAgl) ? state.wheelAgl : altM);
  const verticalSpeedFpm = clamp(state.vy * 196.8504, -6000, 6000, 0);
  const gLoad = typeof state.gLoad === 'number' && Number.isFinite(state.gLoad)
    ? clamp(state.gLoad, -1.5, 4.0, 1.0)
    : 1.0;
  const flaps: 0 | 15 | 30 = state.flaps === 30 ? 30 : state.flaps === 15 ? 15 : 0;

  return {
    speedKt,
    mach,
    altitudeFt,
    altitudeAglM,
    verticalSpeedFpm,
    headingDeg: wrap360(Number.isFinite(state.yawDeg) ? state.yawDeg : 0),
    pitchDeg: clamp(state.pitchDeg, -45, 45, 0),
    bankDeg: clamp(state.bankDeg, -90, 90, 0),
    engineN1: clamp(Number.isFinite(state.engineN1) ? state.engineN1 : state.throttle, 0, 1.08, 0.25),
    throttle: clamp(state.throttle, 0, 1, 0),
    flaps,
    gearDeploy: clamp(state.gearDeploy, 0, 1, 0),
    gearDown: Boolean(state.gearDown),
    spoilers: clamp(state.spoilers, 0, 1, 0),
    reverser: clamp(state.reverser, 0, 1, 0),
    stallWarning: Boolean(state.stallWarning),
    gearWarning: Boolean(state.gearWarning),
    assistEnabled: Boolean(state.assistEnabled),
    phase: state.phase,
    runwayLabel: extra?.runwayLabel || 'ITM 32L',
    distKm: typeof extra?.distKm === 'number' && Number.isFinite(extra.distKm) ? Math.max(0, extra.distKm) : null,
    locDots: typeof extra?.locDots === 'number' && Number.isFinite(extra.locDots) ? clamp(extra.locDots, -2.5, 2.5, 0) : null,
    gsDots: typeof extra?.gsDots === 'number' && Number.isFinite(extra.gsDots) ? clamp(extra.gsDots, -2.5, 2.5, 0) : null,
    navDestCode: typeof extra?.navDestCode === 'string' && extra.navDestCode.trim() ? extra.navDestCode.trim() : null,
    navBearingDeg:
      typeof extra?.navBearingDeg === 'number' && Number.isFinite(extra.navBearingDeg)
        ? wrap360(extra.navBearingDeg)
        : null,
    navRelBearingDeg:
      typeof extra?.navRelBearingDeg === 'number' && Number.isFinite(extra.navRelBearingDeg)
        ? wrapSigned180(extra.navRelBearingDeg)
        : null,
    navDistKm:
      typeof extra?.navDistKm === 'number' && Number.isFinite(extra.navDistKm)
        ? Math.max(0, extra.navDistKm)
        : null,
    navEtaSec:
      typeof extra?.navEtaSec === 'number' && Number.isFinite(extra.navEtaSec)
        ? Math.max(0, extra.navEtaSec)
        : null,
    navTodKm:
      typeof extra?.navTodKm === 'number' && Number.isFinite(extra.navTodKm)
        ? Math.max(0, extra.navTodKm)
        : null,
    navTodActive: Boolean(extra?.navTodActive),
    runwayHeadingDeg:
      typeof extra?.runwayHeadingDeg === 'number' && Number.isFinite(extra.runwayHeadingDeg)
        ? wrap360(extra.runwayHeadingDeg)
        : null,
    glideSlopeAngleDeg:
      typeof extra?.glideSlopeAngleDeg === 'number' && Number.isFinite(extra.glideSlopeAngleDeg)
        ? clamp(extra.glideSlopeAngleDeg, 0, 12, 3.0)
        : null,
    windDirDeg: wrap360(Number.isFinite(extra?.windDirDeg) ? (extra?.windDirDeg as number) : 295),
    windKt: clamp(extra?.windKt ?? 6, 0, 60, 6),
    gLoad,
    nightMode: Boolean(extra?.nightMode),
  };
}

/**
 * Draw all 4 Boeing 787-8 live glass-cockpit regions onto a single 1024x512 shared atlas:
 * - [0..512,   0..256]: Captain Wide PFD (horizon, pitch/bank, speed/alt tapes, V/S, ILS)
 * - [512..1024,0..256]: ND Compass Rose + Dual GEnx-1B EICAS N1% gauges + Flaps/Gear
 * - [0..512, 256..512]: Boeing 787 MCP Autopilot LED bar + Master Warn/Caution annunciators
 * - [512..1024,256..512]: Pilot-Side KPC 787-8 EFB Tablet (KUAS Photography Club JA802K)
 */
export function drawCockpitAtlas(ctx: CanvasRenderingContext2D, s: CockpitDisplaySnapshot): void {
  const W = 1024;
  const H = 512;
  ctx.fillStyle = '#070c12';
  ctx.fillRect(0, 0, W, H);

  // Exact 1:1 canvas-to-3D-quad pixel aspect parity matching COCKPIT_PANELS (zero horizontal stretch!):
  // PFD: 432x304 (1.421:1) | ND+EICAS: 564x304 (1.855:1) | MCP: 740x156 (4.744:1) | EFB: 256x188 (1.362:1)
  drawWidePfd(ctx, 8, 8, 432, 304, s);
  drawNdEicas(ctx, 452, 8, 564, 304, s);
  drawMcpBar(ctx, 8, 348, 740, 156, s);
  drawKpcEfb(ctx, 760, 316, 256, 188, s);
}

function drawWidePfd(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  s: CockpitDisplaySnapshot,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  // Dark bezel frame
  ctx.fillStyle = '#091019';
  ctx.fillRect(x, y, w, h);

  // Attitude indicator center area (true 1:1 Boeing 787 proportion inside 432x304 PFD)
  const cx = x + w * 0.49;
  const cy = y + h * 0.52;
  const attW = 194;
  const attH = 198;

  ctx.save();
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(cx - attW * 0.5, cy - attH * 0.5, attW, attH, 10);
  } else {
    ctx.rect(cx - attW * 0.5, cy - attH * 0.5, attW, attH);
  }
  ctx.clip();

  ctx.translate(cx, cy);
  ctx.rotate((-s.bankDeg * Math.PI) / 180);
  const pitchPx = clamp(s.pitchDeg, -30, 30) * 3.8;
  ctx.translate(0, pitchPx);

  // Boeing 787 crisp blue sky / warm umber earth artificial horizon
  const skyGrad = ctx.createLinearGradient(0, -180, 0, 0);
  skyGrad.addColorStop(0, '#0c4f8a');
  skyGrad.addColorStop(1, '#2689cc');
  ctx.fillStyle = skyGrad;
  ctx.fillRect(-220, -240, 440, 240);

  const gndGrad = ctx.createLinearGradient(0, 0, 0, 180);
  gndGrad.addColorStop(0, '#7c4c22');
  gndGrad.addColorStop(1, '#432711');
  ctx.fillStyle = gndGrad;
  ctx.fillRect(-220, 0, 440, 240);

  ctx.strokeStyle = '#f2f7fa';
  ctx.lineWidth = 2.2;
  ctx.beginPath();
  ctx.moveTo(-220, 0);
  ctx.lineTo(220, 0);
  ctx.stroke();

  // Pitch ladder ticks (+20, +10, +5, -5, -10)
  ctx.strokeStyle = 'rgba(240,248,255,0.9)';
  ctx.fillStyle = '#f0f8ff';
  ctx.font = '700 11px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const deg of [-20, -10, -5, 5, 10, 20]) {
    const py = -deg * 3.8;
    const hw = Math.abs(deg) === 5 ? 16 : 32;
    ctx.lineWidth = Math.abs(deg) === 5 ? 1.4 : 1.8;
    ctx.beginPath();
    ctx.moveTo(-hw, py);
    ctx.lineTo(hw, py);
    ctx.stroke();
    if (Math.abs(deg) >= 10) {
      ctx.fillText(String(Math.abs(deg)), -hw - 14, py);
      ctx.fillText(String(Math.abs(deg)), hw + 14, py);
    }
  }
  ctx.restore();

  // Boeing 787 sky-arc bank-angle roll scale along top rim of attitude sphere (±10°, ±20°, ±30°, ±45°)
  ctx.save();
  ctx.translate(cx, cy);
  const arcR = 82;
  ctx.strokeStyle = 'rgba(240, 248, 255, 0.85)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.arc(0, 0, arcR, (-135 * Math.PI) / 180, (-45 * Math.PI) / 180);
  ctx.stroke();
  for (const deg of [-45, -30, -20, -10, 0, 10, 20, 30, 45]) {
    const a = ((-90 + deg) * Math.PI) / 180;
    const tickLen = deg === 0 ? 7 : Math.abs(deg) === 30 || Math.abs(deg) === 45 ? 6 : 4;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * arcR, Math.sin(a) * arcR);
    ctx.lineTo(Math.cos(a) * (arcR + tickLen), Math.sin(a) * (arcR + tickLen));
    ctx.stroke();
  }
  // Live bank pointer triangle rotating around the sky arc
  const bankRad = (clamp(-s.bankDeg, -45, 45) * Math.PI) / 180;
  ctx.rotate(bankRad);
  ctx.fillStyle = Math.abs(s.bankDeg) > 35 ? '#fbbf24' : '#f8fafc';
  ctx.beginPath();
  ctx.moveTo(0, -arcR + 1);
  ctx.lineTo(-5, -arcR + 9);
  ctx.lineTo(5, -arcR + 9);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Live Boeing 787 magenta Flight Director (FD) crossbars inside attitude sphere
  const fd = computeFlightDirectorCmd(s);
  if (fd.active) {
    const fdX = cx + clamp(fd.rollCmdDeg * 1.9, -46, 46, 0);
    const fdY = cy - clamp(fd.pitchCmdDeg * 3.4, -46, 46, 0);
    ctx.strokeStyle = '#e879f9';
    ctx.lineWidth = 2.4;
    ctx.beginPath();
    ctx.moveTo(cx - 32, fdY);
    ctx.lineTo(cx + 32, fdY);
    ctx.moveTo(fdX, cy - 32);
    ctx.lineTo(fdX, cy + 32);
    ctx.stroke();
  }

  // Radio Altimeter (RA) digital readout below 2,500 ft AGL
  const aglFt = Math.round((s.altitudeAglM * 3.280839895) / 10) * 10;
  if (aglFt <= 2500) {
    ctx.fillStyle = 'rgba(6, 12, 18, 0.82)';
    ctx.fillRect(cx - 26, cy + attH * 0.5 - 22, 52, 17);
    ctx.fillStyle = aglFt <= 200 ? '#fbbf24' : '#f8fafc';
    ctx.font = '700 12px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(aglFt), cx, cy + attH * 0.5 - 13);
  }

  // Fixed yellow-bordered aircraft symbol in attitude center
  ctx.strokeStyle = '#081018';
  ctx.lineWidth = 4.5;
  ctx.beginPath();
  ctx.moveTo(cx - 38, cy); ctx.lineTo(cx - 12, cy); ctx.lineTo(cx - 12, cy + 8);
  ctx.moveTo(cx + 38, cy); ctx.lineTo(cx + 12, cy); ctx.lineTo(cx + 12, cy + 8);
  ctx.stroke();
  ctx.strokeStyle = '#ffd84d';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(cx - 38, cy); ctx.lineTo(cx - 12, cy); ctx.lineTo(cx - 12, cy + 8);
  ctx.moveTo(cx + 38, cy); ctx.lineTo(cx + 12, cy); ctx.lineTo(cx + 12, cy + 8);
  ctx.stroke();
  ctx.fillStyle = '#ffd84d';
  ctx.fillRect(cx - 3, cy - 3, 6, 6);

  // Top FMA mode strip (Boeing 787 green/white annunciator boxes)
  ctx.fillStyle = '#121d2a';
  ctx.fillRect(x + 8, y + 6, w - 16, 24);
  ctx.strokeStyle = '#2c4157';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(x + 8, y + 6, w - 16, 24);
  const locCaptured = s.locDots !== null && Math.abs(s.locDots) <= 0.55;
  const gsCaptured = s.gsDots !== null && Math.abs(s.gsDots) <= 0.55;
  const fmaMode =
    s.phase === 'stopped'
      ? 'PARKED'
      : s.phase === 'rollout'
        ? 'ROLLOUT'
        : s.phase === 'takeoff'
          ? 'TO/GA'
          : s.locDots !== null
            ? `${locCaptured ? 'LOC*' : 'LOC'} · ${gsCaptured ? 'G/S*' : 'G/S'}`
            : s.navDestCode
              ? s.navTodActive
                ? 'VNAV PTH'
                : 'LNAV · VNAV'
              : 'SPD · HDG';
  ctx.font = '700 13px Consolas, monospace';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#53f3a4';
  ctx.fillText(s.assistEnabled ? 'A/T · FD' : 'MAN THR', x + 18, y + 18);
  ctx.textAlign = 'center';
  ctx.fillStyle = '#67e8f9';
  ctx.fillText(fmaMode, x + w * 0.5, y + 18);
  ctx.textAlign = 'right';
  ctx.fillStyle = s.stallWarning ? '#ff4d5a' : '#e2edf5';
  ctx.fillText(s.stallWarning ? 'STALL' : `F${s.flaps}  ${s.gearDown ? 'DN' : 'UP'}`, x + w - 18, y + 18);

  // Left Airspeed Tape
  const spdX = x + 10;
  const tapeY = y + 38;
  const tapeH = h - 52;
  ctx.fillStyle = '#14202d';
  ctx.fillRect(spdX, tapeY, 74, tapeH);
  ctx.strokeStyle = '#334c66';
  ctx.strokeRect(spdX, tapeY, 74, tapeH);
  ctx.fillStyle = '#9db4c8';
  ctx.font = '600 11px Consolas, monospace';
  ctx.textAlign = 'right';
  const baseSpd = Math.floor(s.speedKt / 20) * 20;
  for (let d = -60; d <= 60; d += 20) {
    const val = baseSpd + d;
    if (val < 0) continue;
    const ty = cy - (val - s.speedKt) * 1.85;
    if (ty > tapeY + 10 && ty < tapeY + tapeH - 18) {
      ctx.fillText(String(val), spdX + 60, ty);
      ctx.fillRect(spdX + 65, ty - 0.8, 7, 1.6);
    }
  }
  ctx.fillStyle = '#060c12';
  ctx.strokeStyle = '#e6f1fa';
  ctx.lineWidth = 1.6;
  ctx.fillRect(spdX + 3, cy - 15, 66, 30);
  ctx.strokeRect(spdX + 3, cy - 15, 66, 30);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 20px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.fillText(String(Math.round(s.speedKt)), spdX + 36, cy + 1);
  ctx.fillStyle = '#67e8f9';
  ctx.font = '700 11px Consolas, monospace';
  ctx.fillText(`M ${s.mach.toFixed(2)}`, spdX + 37, tapeY + tapeH - 11);

  // Right Altitude Tape + V/S readout
  const altX = x + w - 98;
  ctx.fillStyle = '#14202d';
  ctx.fillRect(altX, tapeY, 88, tapeH);
  ctx.strokeStyle = '#334c66';
  ctx.strokeRect(altX, tapeY, 88, tapeH);
  ctx.fillStyle = '#9db4c8';
  ctx.font = '600 11px Consolas, monospace';
  ctx.textAlign = 'left';
  const baseAlt = Math.floor(s.altitudeFt / 500) * 500;
  for (let d = -1500; d <= 1500; d += 500) {
    const val = baseAlt + d;
    if (val < 0) continue;
    const ty = cy - ((val - s.altitudeFt) / 500) * 38;
    if (ty > tapeY + 10 && ty < tapeY + tapeH - 18) {
      ctx.fillRect(altX + 2, ty - 0.8, 7, 1.6);
      ctx.fillText(String(val), altX + 13, ty);
    }
  }
  ctx.fillStyle = '#060c12';
  ctx.strokeStyle = '#e6f1fa';
  ctx.lineWidth = 1.6;
  ctx.fillRect(altX + 5, cy - 15, 78, 30);
  ctx.strokeRect(altX + 5, cy - 15, 78, 30);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 18px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.fillText(String(s.altitudeFt), altX + 44, cy + 1);

  const fpm = Math.round(s.verticalSpeedFpm / 50) * 50;
  ctx.fillStyle = Math.abs(fpm) > 1600 ? '#fbbf24' : '#53f3a4';
  ctx.font = '700 11px Consolas, monospace';
  ctx.fillText(`${fpm >= 0 ? '+' : ''}${fpm} FPM`, altX + 44, tapeY + tapeH - 11);

  // Calibrated 5-dot ILS LOC & G/S scales + live glowing magenta diamonds when in approach cone
  if (s.locDots !== null) {
    const locY = cy + attH * 0.5 + 11;
    const step = 20;
    ctx.fillStyle = 'rgba(12, 20, 30, 0.85)';
    ctx.fillRect(cx - 56, locY - 7, 112, 14);
    ctx.strokeStyle = '#94b8d6';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx, locY - 6);
    ctx.lineTo(cx, locY + 6);
    ctx.stroke();
    for (const d of [-2, -1, 1, 2]) {
      ctx.beginPath();
      ctx.arc(cx + d * step, locY, 2.4, 0, Math.PI * 2);
      ctx.stroke();
    }
    const clampedLoc = clamp(s.locDots, -2.4, 2.4, 0);
    const lx = cx - clampedLoc * step;
    ctx.fillStyle = '#e879f9';
    ctx.strokeStyle = '#f5d0fe';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(lx, locY - 5.5); ctx.lineTo(lx + 5.5, locY); ctx.lineTo(lx, locY + 5.5); ctx.lineTo(lx - 5.5, locY);
    ctx.closePath();
    if (Math.abs(s.locDots) <= 2.3) ctx.fill();
    else ctx.stroke();
  }
  if (s.gsDots !== null) {
    const gsX = cx + attW * 0.5 + 11;
    const step = 20;
    ctx.fillStyle = 'rgba(12, 20, 30, 0.85)';
    ctx.fillRect(gsX - 7, cy - 52, 14, 104);
    ctx.strokeStyle = '#94b8d6';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(gsX - 6, cy);
    ctx.lineTo(gsX + 6, cy);
    ctx.stroke();
    for (const d of [-2, -1, 1, 2]) {
      ctx.beginPath();
      ctx.arc(gsX, cy + d * step, 2.4, 0, Math.PI * 2);
      ctx.stroke();
    }
    const clampedGs = clamp(s.gsDots, -2.4, 2.4, 0);
    const gy = cy + clampedGs * step;
    ctx.fillStyle = '#e879f9';
    ctx.strokeStyle = '#f5d0fe';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(gsX, gy - 5.5); ctx.lineTo(gsX + 5.5, gy); ctx.lineTo(gsX, gy + 5.5); ctx.lineTo(gsX - 5.5, gy);
    ctx.closePath();
    if (Math.abs(s.gsDots) <= 2.3) ctx.fill();
    else ctx.stroke();
  }

  // Bottom PFD heading readout & compass tick strip when ILS LOC bar isn't occupying that slot
  if (s.locDots === null) {
    const hdgY = cy + attH * 0.5 + 11;
    ctx.fillStyle = '#0d1722';
    ctx.fillRect(cx - 64, hdgY - 8, 128, 16);
    ctx.strokeStyle = '#334e68';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(cx - 64, hdgY - 8, 128, 16);
    ctx.strokeStyle = '#94b8d6';
    for (let t = -2; t <= 2; t++) {
      const tx = cx + t * 24;
      ctx.beginPath();
      ctx.moveTo(tx, hdgY - 7);
      ctx.lineTo(tx, hdgY - 2);
      ctx.stroke();
    }
    ctx.fillStyle = '#050a10';
    ctx.strokeStyle = '#67e8f9';
    ctx.lineWidth = 1.2;
    ctx.fillRect(cx - 21, hdgY - 8, 42, 16);
    ctx.strokeRect(cx - 21, hdgY - 8, 42, 16);
    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 11px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${String(Math.round(s.headingDeg) % 360).padStart(3, '0')}°`, cx, hdgY + 0.5);
  }

  ctx.restore();
}

function drawNdEicas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  s: CockpitDisplaySnapshot,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  ctx.fillStyle = '#091019';
  ctx.fillRect(x, y, w, h);

  // Left half: Boeing 787 Navigation Display (ND) Compass Arc (true 1:1 circles inside 564x304 panel)
  const ndCx = x + 150;
  const ndCy = y + 220;
  const ndR = 140;

  // Heading box top
  ctx.fillStyle = '#0d1824';
  ctx.strokeStyle = '#67e8f9';
  ctx.lineWidth = 1.4;
  ctx.fillRect(ndCx - 30, y + 10, 60, 22);
  ctx.strokeRect(ndCx - 30, y + 10, 60, 22);
  ctx.fillStyle = '#e6f5ff';
  ctx.font = '700 14px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${String(Math.round(s.headingDeg) % 360).padStart(3, '0')}°`, ndCx, y + 21);

  // Wind readout + live relative wind arrow vector top-left of ND
  ctx.textAlign = 'left';
  ctx.fillStyle = '#67e8f9';
  ctx.font = '700 11px Consolas, monospace';
  ctx.fillText(`GS ${Math.round(s.speedKt)}`, x + 12, y + 18);
  ctx.fillStyle = '#a5f3fc';
  ctx.fillText(
    `${String(Math.round(s.windDirDeg) % 360).padStart(3, '0')}°/${String(Math.round(s.windKt)).padStart(2, '0')}KT`,
    x + 12,
    y + 34,
  );
  if (s.windKt >= 1) {
    // Wind blows FROM windDirDeg -> vector points toward windDirDeg + 180 relative to aircraft heading
    const windRelRad = (wrapSigned180(s.windDirDeg + 180 - s.headingDeg) * Math.PI) / 180;
    const wx = x + 26;
    const wy = y + 52;
    const wdx = Math.sin(windRelRad) * 9;
    const wdy = -Math.cos(windRelRad) * 9;
    ctx.strokeStyle = '#67e8f9';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(wx - wdx, wy - wdy);
    ctx.lineTo(wx + wdx, wy + wdy);
    ctx.stroke();
    ctx.fillStyle = '#67e8f9';
    ctx.beginPath();
    ctx.arc(wx + wdx, wy + wdy, 2.2, 0, Math.PI * 2);
    ctx.fill();
  }

  // Compass arc + auto-scaled range rings (separate ILS approach distance from LNAV flight-plan distance)
  const hasApproach = s.locDots !== null && s.distKm !== null;
  const activeDistKm = hasApproach ? s.distKm : (s.navDistKm ?? s.distKm);
  const rangeKm = selectNdRangeKm(activeDistKm);
  ctx.strokeStyle = '#4f6d8a';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(ndCx, ndCy, ndR, Math.PI * 1.12, Math.PI * 1.88);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(79, 109, 138, 0.45)';
  ctx.beginPath();
  ctx.arc(ndCx, ndCy, ndR * 0.5, Math.PI * 1.12, Math.PI * 1.88);
  ctx.stroke();
  ctx.fillStyle = '#67e8f9';
  ctx.font = '700 9.5px Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.fillText(`${rangeKm * 0.5}`, ndCx + ndR * 0.46, ndCy - ndR * 0.22);

  const hdgSnap = Math.floor(s.headingDeg / 10) * 10;
  ctx.strokeStyle = '#7fa6c9';
  ctx.fillStyle = '#94b8d6';
  ctx.font = '700 10px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let d = -60; d <= 60; d += 10) {
    const tickHdg = hdgSnap + d;
    const relDeg = tickHdg - s.headingDeg;
    if (relDeg < -66 || relDeg > 66) continue;
    const ang = -Math.PI * 0.5 + (relDeg * Math.PI) / 180;
    const major = (((tickHdg % 30) + 30) % 30) === 0;
    const r0 = major ? ndR - 10 : ndR - 5;
    ctx.lineWidth = major ? 1.6 : 1.0;
    ctx.beginPath();
    ctx.moveTo(ndCx + Math.cos(ang) * r0, ndCy + Math.sin(ang) * r0);
    ctx.lineTo(ndCx + Math.cos(ang) * ndR, ndCy + Math.sin(ang) * ndR);
    ctx.stroke();
    if (major && Math.abs(relDeg) <= 56) {
      const hdgNum = Math.round(wrap360(tickHdg) / 10) % 36;
      ctx.fillText(String(hdgNum).padStart(2, '0'), ndCx + Math.cos(ang) * (ndR - 19), ndCy + Math.sin(ang) * (ndR - 19));
    }
  }

  // Live magenta heading bug on compass arc (prioritize runway course during ILS final approach)
  const bugTargetDeg = hasApproach
    ? (s.runwayHeadingDeg ?? s.navBearingDeg)
    : (s.navBearingDeg ?? s.runwayHeadingDeg);
  if (bugTargetDeg !== null) {
    const bugRel = wrapSigned180(bugTargetDeg - s.headingDeg);
    if (Math.abs(bugRel) <= 66) {
      const bAng = -Math.PI * 0.5 + (bugRel * Math.PI) / 180;
      const bx = ndCx + Math.cos(bAng) * (ndR + 1);
      const by = ndCy + Math.sin(bAng) * (ndR + 1);
      ctx.fillStyle = '#e879f9';
      ctx.beginPath();
      ctx.arc(bx, by, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Sub-clip ND map vectors & labels strictly to the left ND pane so rear bearings / T/D never cross into EICAS
  ctx.save();
  ctx.beginPath();
  ctx.rect(x + 2, y + 36, 294, h - 40);
  ctx.clip();

  // Live magenta NAV route line, active waypoint star, Top-of-Descent (T/D) ring, and ILS extended runway centerline
  if (hasApproach) {
    const rwyRelDeg = s.runwayHeadingDeg !== null ? wrapSigned180(s.runwayHeadingDeg - s.headingDeg) : 0;
    const rwyRad = (rwyRelDeg * Math.PI) / 180;
    // Lateral offset on ND scaled smoothly from localizer dots (+locDots = aircraft right -> runway sits left)
    const latPx = clamp(-(s.locDots as number) * 9.5, -48, 48, 0);
    const rwyDistPx = clamp(((s.distKm as number) / rangeKm) * ndR, 0, ndR * 0.88, 36);
    const rx = ndCx + Math.sin(rwyRad) * rwyDistPx + Math.cos(rwyRad) * latPx;
    const ry = ndCy - Math.cos(rwyRad) * rwyDistPx + Math.sin(rwyRad) * latPx;

    // 12 km dashed magenta ILS final-approach extended centerline behind threshold
    const extLen = Math.min(ndR * 0.72, (12 / rangeKm) * ndR);
    ctx.strokeStyle = '#e879f9';
    ctx.lineWidth = 1.8;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(rx - Math.sin(rwyRad) * extLen, ry + Math.cos(rwyRad) * extLen);
    ctx.lineTo(rx, ry);
    ctx.stroke();
    ctx.setLineDash([]);

    // Solid magenta active leg from aircraft nose toward runway threshold
    ctx.strokeStyle = '#e879f9';
    ctx.lineWidth = 2.0;
    ctx.beginPath();
    ctx.moveTo(ndCx, ndCy - 12);
    ctx.lineTo(rx, ry);
    ctx.stroke();

    // Oriented white runway pavement bar + label
    ctx.save();
    ctx.translate(rx, ry);
    ctx.rotate(rwyRad);
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(-3, -12, 6, 14);
    ctx.strokeStyle = '#67e8f9';
    ctx.lineWidth = 1.2;
    ctx.strokeRect(-3, -12, 6, 14);
    ctx.restore();
    ctx.fillStyle = '#e879f9';
    ctx.font = '700 9.5px Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(s.runwayLabel, clamp(rx + 8, x + 10, x + 195), clamp(ry - 4, y + 48, y + h - 14));
  } else if (s.navRelBearingDeg !== null && s.navDistKm !== null) {
    const wpRaw = projectNdTarget(ndCx, ndCy, ndR, s.navRelBearingDeg, s.navDistKm, rangeKm);
    const wpX = clamp(wpRaw.x, x + 12, x + 248);
    const wpY = clamp(wpRaw.y, y + 46, y + h - 14);
    // Solid magenta LNAV active route leg from aircraft nose to active destination waypoint
    ctx.strokeStyle = '#e879f9';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(ndCx, ndCy - 12);
    ctx.lineTo(wpX, wpY);
    ctx.stroke();

    // Green Top-of-Descent (T/D) ring marker along the route leg when within ND range and clear of ownship symbol
    if (s.navTodKm !== null && s.navDistKm > s.navTodKm && s.navTodKm > 1) {
      const distToTod = s.navDistKm - s.navTodKm;
      if (distToTod > rangeKm * 0.08 && distToTod < rangeKm * 0.92) {
        const todRaw = projectNdTarget(ndCx, ndCy, ndR, s.navRelBearingDeg, distToTod, rangeKm);
        const todX = clamp(todRaw.x, x + 12, x + 236);
        const todY = clamp(todRaw.y, y + 46, y + h - 14);
        ctx.strokeStyle = '#4df7a8';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(todX, todY, 4.2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = '#4df7a8';
        ctx.font = '700 9px Consolas, monospace';
        ctx.textAlign = 'left';
        ctx.fillText('T/D', clamp(todX + 6, x + 10, x + 234), clamp(todY, y + 48, y + h - 12));
      }
    }

    // 4-point Boeing magenta waypoint star
    ctx.fillStyle = '#e879f9';
    ctx.beginPath();
    ctx.moveTo(wpX, wpY - 6);
    ctx.lineTo(wpX + 2, wpY - 2);
    ctx.lineTo(wpX + 6, wpY);
    ctx.lineTo(wpX + 2, wpY + 2);
    ctx.lineTo(wpX, wpY + 6);
    ctx.lineTo(wpX - 2, wpY + 2);
    ctx.lineTo(wpX - 6, wpY);
    ctx.lineTo(wpX - 2, wpY - 2);
    ctx.closePath();
    ctx.fill();
    if (s.navDestCode) {
      ctx.font = '700 10px Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(s.navDestCode, clamp(wpX + 8, x + 10, x + 224), clamp(wpY - 4, y + 48, y + h - 14));
    }
  } else {
    // Free-flight lubber track line
    ctx.strokeStyle = '#e879f9';
    ctx.lineWidth = 1.8;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(ndCx, ndCy - 14);
    ctx.lineTo(ndCx, ndCy - ndR + 8);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();

  ctx.fillStyle = '#f8fafc';
  ctx.beginPath();
  ctx.moveTo(ndCx, ndCy - 12);
  ctx.lineTo(ndCx - 9, ndCy + 8);
  ctx.lineTo(ndCx + 9, ndCy + 8);
  ctx.closePath();
  ctx.fill();

  const ndTopLabel = hasApproach ? s.runwayLabel : (s.navDestCode ?? s.runwayLabel);
  ctx.fillStyle = '#e879f9';
  ctx.font = '700 11px Consolas, monospace';
  ctx.textAlign = 'right';
  ctx.fillText(ndTopLabel, x + 288, y + 18);
  if (activeDistKm !== null) {
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(`${activeDistKm.toFixed(1)} KM`, x + 288, y + 34);
  }

  // Divider between ND and EICAS
  ctx.strokeStyle = '#243547';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + 300, y + 10);
  ctx.lineTo(x + 300, y + h - 10);
  ctx.stroke();

  // Right half: Dual GEnx-1B EICAS N1% true circular gauges (1:1 aspect ratio)
  const eicasX = x + 314;
  ctx.fillStyle = '#67e8f9';
  ctx.font = '700 13px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('GEnx-1B  N1 %', eicasX + 118, y + 22);

  const n1Pct = clamp(22 + s.engineN1 * 78, 18, 104);
  const drawN1Dial = (gx: number, gy: number, label: string, pct: number) => {
    const r = 44;
    ctx.strokeStyle = '#25384b';
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(gx, gy, r, Math.PI * 0.78, Math.PI * 2.22);
    ctx.stroke();

    const frac = clamp(pct / 105, 0, 1);
    const dialCol = s.reverser > 0.2 ? '#fbbf24' : pct > 94 ? '#67e8f9' : '#4df7a8';
    ctx.strokeStyle = dialCol;
    ctx.lineWidth = 7;
    ctx.beginPath();
    ctx.arc(gx, gy, r, Math.PI * 0.78, Math.PI * (0.78 + frac * 1.44));
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 18px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(pct.toFixed(1), gx, gy + 2);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 11px Consolas, monospace';
    ctx.fillText(label, gx, gy + 28);
  };
  drawN1Dial(eicasX + 58, y + 102, 'ENG 1', n1Pct);
  drawN1Dial(eicasX + 178, y + 102, 'ENG 2', Math.max(18, n1Pct - 0.3));

  // EICAS Gear 3-green + Flaps + Spoilers / Reverser status block
  const boxY = y + 186;
  ctx.fillStyle = '#111c28';
  ctx.strokeStyle = '#2a4055';
  ctx.lineWidth = 1.2;
  ctx.fillRect(eicasX + 4, boxY, 232, 102);
  ctx.strokeRect(eicasX + 4, boxY, 232, 102);

  // Gear indicator pills (NOSE / L / R)
  const gearTransit = s.gearDeploy > 0.05 && s.gearDeploy < 0.95;
  const gearCol = s.gearWarning ? '#ff4d5a' : gearTransit ? '#fbbf24' : s.gearDown ? '#4df7a8' : '#475569';
  const gearTxt = s.gearWarning ? 'WARN' : gearTransit ? 'TRNS' : s.gearDown ? 'DOWN' : 'UP';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '700 11px Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.fillText('GEAR', eicasX + 16, boxY + 22);
  ctx.fillStyle = gearCol;
  ctx.fillRect(eicasX + 66, boxY + 13, 74, 18);
  ctx.fillStyle = '#071018';
  ctx.textAlign = 'center';
  ctx.fillText(gearTxt, eicasX + 103, boxY + 22);

  // Flaps indicator bar
  ctx.fillStyle = '#94a3b8';
  ctx.textAlign = 'left';
  ctx.fillText('FLAPS', eicasX + 16, boxY + 54);
  ctx.fillStyle = '#1e2f40';
  ctx.fillRect(eicasX + 66, boxY + 48, 114, 12);
  ctx.fillStyle = s.flaps > 0 ? '#67e8f9' : '#475569';
  ctx.fillRect(eicasX + 66, boxY + 48, (s.flaps / 30) * 114, 12);
  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'right';
  ctx.fillText(`F${s.flaps}`, eicasX + 224, boxY + 54);

  // Reverser / Spoilers / G-load line
  ctx.textAlign = 'left';
  ctx.fillStyle = s.reverser > 0.2 ? '#fbbf24' : s.spoilers > 0.2 ? '#f59e0b' : '#53f3a4';
  const sysLine = s.reverser > 0.2 ? 'REV THRUST' : s.spoilers > 0.2 ? 'SPD BRK EXT' : `LOAD ${s.gLoad.toFixed(1)}G`;
  ctx.fillText(sysLine, eicasX + 16, boxY + 84);

  ctx.restore();
}

function drawMcpBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  s: CockpitDisplaySnapshot,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  // Matte Boeing 787 charcoal-blue MCP fascia
  ctx.fillStyle = '#18212b';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = '#2d3d4f';
  ctx.lineWidth = 2;
  ctx.strokeRect(x + 2, y + 2, w - 4, h - 4);

  // Master Warning / Caution lamps on left edge of wide 740x156 1:1 MCP fascia
  const drawWarnBtn = (bx: number, by: number, lbl: string, active: boolean, activeCol: string) => {
    ctx.fillStyle = active ? activeCol : '#222b36';
    ctx.strokeStyle = active ? '#ffffff' : '#3a4a5e';
    ctx.lineWidth = 1.5;
    ctx.fillRect(bx, by, 54, 48);
    ctx.strokeRect(bx, by, 54, 48);
    ctx.fillStyle = active ? '#0b0e14' : '#64748b';
    ctx.font = '700 11px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(lbl, bx + 27, by + 24);
  };
  drawWarnBtn(x + 12, y + 22, 'WARN', s.stallWarning, '#ff4d5a');
  drawWarnBtn(x + 12, y + 84, 'CAUT', s.gearWarning || s.spoilers > 0.3, '#fbbf24');

  // Four glowing Boeing 787 MCP numeric LED windows + TRUE 1:1 circular backlit rotary encoders
  const windows: Array<[string, string, string]> = [
    ['IAS / MACH', String(Math.round(s.speedKt)).padStart(3, '0'), '#f8fafc'],
    ['HDG / TRK', `${String(Math.round(s.headingDeg) % 360).padStart(3, '0')}°`, '#f8fafc'],
    ['VERT SPD', `${s.verticalSpeedFpm >= 0 ? '+' : ''}${Math.round(s.verticalSpeedFpm / 100) * 100}`, '#67e8f9'],
    ['ALTITUDE', String(s.altitudeFt).padStart(4, '0'), '#f8fafc'],
  ];

  const startX = x + 80;
  const colW = 108;
  for (let i = 0; i < windows.length; i++) {
    const [title, val, color] = windows[i];
    const wx = startX + i * colW;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 11px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(title, wx + 48, y + 20);

    // Recessed LED display window
    ctx.fillStyle = '#05090e';
    ctx.strokeStyle = '#384c61';
    ctx.lineWidth = 1.4;
    ctx.fillRect(wx + 4, y + 32, 88, 38);
    ctx.strokeRect(wx + 4, y + 32, 88, 38);
    ctx.fillStyle = color;
    ctx.font = '700 22px Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillText(val, wx + 48, y + 52);

    // Boeing 787 crisp white-backlit rotary encoder dial (TRUE 1:1 circle, ZERO horizontal squish!)
    const knobCy = y + 114;
    ctx.fillStyle = '#1f2b38';
    ctx.strokeStyle = '#b9d4ec';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.arc(wx + 48, knobCy, 23, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = '#6c859e';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(wx + 48, knobCy, 16.5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#0c141d';
    ctx.beginPath();
    ctx.arc(wx + 48, knobCy, 12, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f1f7fc';
    ctx.fillRect(wx + 46.5, knobCy - 19, 3, 7);
  }

  // Right-side 2x3 illuminated Boeing 787 mode pushbuttons synced to live FD / LNAV / ILS states
  const fdLive = computeFlightDirectorCmd(s).active;
  const btns: Array<[string, boolean]> = [
    ['A/T', s.assistEnabled],
    ['FD', fdLive],
    ['LNAV', s.phase === 'flying' && (s.navDestCode !== null || s.locDots !== null)],
    ['LOC', s.locDots !== null],
    ['APP', s.gsDots !== null],
    ['THR ' + Math.round(s.throttle * 100) + '%', s.throttle > 0.75],
  ];
  for (let i = 0; i < btns.length; i++) {
    const [lbl, on] = btns[i];
    const colIdx = i % 3;
    const rowIdx = Math.floor(i / 3);
    const bx = x + 522 + colIdx * 70;
    const by = y + 24 + rowIdx * 62;
    ctx.fillStyle = '#111923';
    ctx.strokeStyle = on ? '#4df7a8' : '#334559';
    ctx.lineWidth = 1.5;
    ctx.fillRect(bx, by, 62, 48);
    ctx.strokeRect(bx, by, 62, 48);
    ctx.fillStyle = on ? '#4df7a8' : '#64748b';
    ctx.fillRect(bx + 15, by + 6, 32, 4);
    ctx.fillStyle = on ? '#e2f8ee' : '#94a3b8';
    ctx.font = '700 10px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(lbl, bx + 31, by + 29);
  }

  ctx.restore();
}

function drawKpcEfb(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  s: CockpitDisplaySnapshot,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();

  const dark = s.nightMode;
  // Warm Photography Club paper-card EFB in daylight; authentic Boeing dark night-chart EFB at night (zero bloom glare)
  ctx.fillStyle = dark ? '#0d1822' : '#f3efe6';
  ctx.fillRect(x, y, w, h);
  // Deep Teal-Navy (#1B363D) header bar + Triton Teal (#64BEC6) accent line (crisp 256x188 1:1 tablet)
  ctx.fillStyle = dark ? '#142933' : '#1b363d';
  ctx.fillRect(x, y, w, 32);
  ctx.fillStyle = '#64bec6';
  ctx.fillRect(x, y + 32, w, 3);

  ctx.fillStyle = '#ffffff';
  ctx.font = '800 13px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('KPC 787-8', x + 10, y + 17);
  ctx.fillStyle = '#99e2e8';
  ctx.font = '700 10px Consolas, monospace';
  ctx.textAlign = 'right';
  ctx.fillText('JA802K · EFB', x + w - 10, y + 17);

  // Active route / runway banner + distance or ETE (never mix nearby non-approach runway distance with far flight-plan ETA)
  const hasApproach = s.locDots !== null && s.distKm !== null;
  const usingNavPlan = !hasApproach && s.navDistKm !== null;
  const efbDistKm = hasApproach ? s.distKm : (s.navDistKm ?? s.distKm);
  const efbBanner = hasApproach
    ? s.runwayLabel
    : s.navDestCode
      ? `DEST ${s.navDestCode}`
      : s.runwayLabel;
  ctx.fillStyle = dark ? '#e2f4f7' : '#1b363d';
  ctx.font = '800 13px Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.fillText(efbBanner, x + 10, y + 52);
  ctx.fillStyle = dark ? '#8eb4c2' : '#475569';
  ctx.font = '700 10px Consolas, monospace';
  ctx.textAlign = 'right';
  const efbRight =
    efbDistKm !== null
      ? usingNavPlan && s.navEtaSec !== null && s.navEtaSec > 30
        ? `${efbDistKm.toFixed(1)} KM · ${Math.max(1, Math.round(s.navEtaSec / 60))}M`
        : `${efbDistKm.toFixed(1)} KM`
      : `AGL ${Math.round(s.altitudeAglM)}M`;
  ctx.fillText(efbRight, x + w - 10, y + 52);

  ctx.strokeStyle = dark ? '#243c4b' : '#cbd5d1';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(x + 10, y + 65);
  ctx.lineTo(x + w - 10, y + 65);
  ctx.stroke();

  // Clean telemetry rows matching Photography Club contact-sheet typography
  const valCol = dark ? '#e2f1f5' : '#1b363d';
  const okCol = dark ? '#5eead4' : '#0f766e';
  const warnCol = dark ? '#fb7185' : '#b91c1c';
  const navOrIlsLabel = s.locDots !== null && s.gsDots !== null ? 'ILS LOC / GS' : s.navBearingDeg !== null ? 'NAV / T·D' : 'VREF / IAS';
  const todRemainingKm =
    s.navDistKm !== null && s.navTodKm !== null ? Math.max(0, s.navDistKm - s.navTodKm) : null;
  const todSuffix = s.navTodActive
    ? 'DESC NOW'
    : todRemainingKm !== null
      ? `TOD ${Math.round(todRemainingKm)}K`
      : `TOD ${Math.round(s.navTodKm ?? 0)}K`;
  const navOrIlsVal =
    s.locDots !== null && s.gsDots !== null
      ? `${s.locDots >= 0 ? '+' : ''}${s.locDots.toFixed(1)} / ${s.gsDots >= 0 ? '+' : ''}${s.gsDots.toFixed(1)}`
      : s.navBearingDeg !== null
        ? `${String(Math.round(s.navBearingDeg) % 360).padStart(3, '0')}° · ${todSuffix}`
        : `138 / ${Math.round(s.speedKt)} KT`;
  const navOrIlsCol =
    s.locDots !== null && s.gsDots !== null
      ? Math.abs(s.locDots) <= 0.6 && Math.abs(s.gsDots) <= 0.6
        ? okCol
        : warnCol
      : s.navTodActive
        ? okCol
        : valCol;
  const rows: Array<[string, string, string]> = [
    ['WIND', `${String(Math.round(s.windDirDeg) % 360).padStart(3, '0')}°/${Math.round(s.windKt)}KT`, valCol],
    ['CFG', `F${s.flaps} · ${s.gearDown ? 'DN' : 'UP'}`, s.gearWarning ? warnCol : okCol],
    [navOrIlsLabel, navOrIlsVal, navOrIlsCol],
    ['MODE', s.phase.toUpperCase() + (s.assistEnabled ? ' · AT' : ' · MAN'), valCol],
  ];
  for (let i = 0; i < rows.length; i++) {
    const [k, v, col] = rows[i];
    const ry = y + 84 + i * 22;
    ctx.fillStyle = dark ? '#7ca3b3' : '#64748b';
    ctx.font = '700 10px Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(k, x + 10, ry);
    ctx.fillStyle = col;
    ctx.font = '800 11px Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(v, x + w - 10, ry);
  }

  // Footer
  ctx.fillStyle = dark ? '#587887' : '#94a3b8';
  ctx.font = '700 9px Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.fillText('KPC FLIGHT', x + 10, y + h - 10);
  ctx.textAlign = 'right';
  ctx.fillText('SIMULATION ONLY', x + w - 10, y + h - 10);

  ctx.restore();
}
