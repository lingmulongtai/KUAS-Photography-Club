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
  windDirDeg: number;
  windKt: number;
  gLoad: number;
  nightMode: boolean;
}

export function extractCockpitDisplaySnapshot(
  state: AirlinerFlightState,
  extra?: {
    runwayLabel?: string;
    distKm?: number | null;
    locDots?: number | null;
    gsDots?: number | null;
    windDirDeg?: number;
    windKt?: number;
    nightMode?: boolean;
  },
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
    distKm: typeof extra?.distKm === 'number' && Number.isFinite(extra.distKm) ? extra.distKm : null,
    locDots: typeof extra?.locDots === 'number' && Number.isFinite(extra.locDots) ? clamp(extra.locDots, -2.5, 2.5, 0) : null,
    gsDots: typeof extra?.gsDots === 'number' && Number.isFinite(extra.gsDots) ? clamp(extra.gsDots, -2.5, 2.5, 0) : null,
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

  drawWidePfd(ctx, 8, 8, 496, 240, s);
  drawNdEicas(ctx, 520, 8, 496, 240, s);
  drawMcpBar(ctx, 8, 264, 496, 240, s);
  drawKpcEfb(ctx, 520, 264, 496, 240, s);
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

  // Attitude indicator center area
  const cx = x + w * 0.48;
  const cy = y + h * 0.54;
  const attW = 208;
  const attH = 168;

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
  const fmaMode =
    s.phase === 'stopped'
      ? 'PARKED'
      : s.phase === 'rollout'
        ? 'ROLLOUT'
        : s.phase === 'takeoff'
          ? 'TO/GA'
          : s.locDots !== null
            ? 'LOC · G/S'
            : 'SPD · LNAV';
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
  const spdX = x + 12;
  const tapeY = y + 38;
  const tapeH = h - 54;
  ctx.fillStyle = '#14202d';
  ctx.fillRect(spdX, tapeY, 82, tapeH);
  ctx.strokeStyle = '#334c66';
  ctx.strokeRect(spdX, tapeY, 82, tapeH);
  ctx.fillStyle = '#9db4c8';
  ctx.font = '600 11px Consolas, monospace';
  ctx.textAlign = 'right';
  const baseSpd = Math.floor(s.speedKt / 20) * 20;
  for (let d = -40; d <= 40; d += 20) {
    const val = baseSpd + d;
    if (val < 0) continue;
    const ty = cy - (val - s.speedKt) * 1.65;
    if (ty > tapeY + 8 && ty < tapeY + tapeH - 8) {
      ctx.fillText(String(val), spdX + 68, ty);
      ctx.fillRect(spdX + 73, ty - 0.8, 7, 1.6);
    }
  }
  ctx.fillStyle = '#060c12';
  ctx.strokeStyle = '#e6f1fa';
  ctx.lineWidth = 1.6;
  ctx.fillRect(spdX + 4, cy - 15, 72, 30);
  ctx.strokeRect(spdX + 4, cy - 15, 72, 30);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 20px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.fillText(String(Math.round(s.speedKt)), spdX + 40, cy + 1);
  ctx.fillStyle = '#67e8f9';
  ctx.font = '700 11px Consolas, monospace';
  ctx.fillText(`M ${s.mach.toFixed(2)}`, spdX + 40, tapeY + tapeH - 11);

  // Right Altitude Tape + V/S readout
  const altX = x + w - 112;
  ctx.fillStyle = '#14202d';
  ctx.fillRect(altX, tapeY, 98, tapeH);
  ctx.strokeStyle = '#334c66';
  ctx.strokeRect(altX, tapeY, 98, tapeH);
  ctx.fillStyle = '#9db4c8';
  ctx.font = '600 11px Consolas, monospace';
  ctx.textAlign = 'left';
  const baseAlt = Math.floor(s.altitudeFt / 500) * 500;
  for (let d = -1000; d <= 1000; d += 500) {
    const val = baseAlt + d;
    if (val < 0) continue;
    const ty = cy - ((val - s.altitudeFt) / 500) * 34;
    if (ty > tapeY + 8 && ty < tapeY + tapeH - 8) {
      ctx.fillRect(altX + 2, ty - 0.8, 7, 1.6);
      ctx.fillText(String(val), altX + 14, ty);
    }
  }
  ctx.fillStyle = '#060c12';
  ctx.strokeStyle = '#e6f1fa';
  ctx.lineWidth = 1.6;
  ctx.fillRect(altX + 6, cy - 15, 86, 30);
  ctx.strokeRect(altX + 6, cy - 15, 86, 30);
  ctx.fillStyle = '#ffffff';
  ctx.font = '700 18px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.fillText(String(s.altitudeFt), altX + 49, cy + 1);

  const fpm = Math.round(s.verticalSpeedFpm / 50) * 50;
  ctx.fillStyle = Math.abs(fpm) > 1600 ? '#fbbf24' : '#53f3a4';
  ctx.font = '700 11px Consolas, monospace';
  ctx.fillText(`${fpm >= 0 ? '+' : ''}${fpm} FPM`, altX + 49, tapeY + tapeH - 11);

  // ILS LOC / G/S Magenta Diamonds when in approach cone
  if (s.locDots !== null) {
    const locY = cy + attH * 0.5 + 11;
    ctx.strokeStyle = '#5f7b96';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(cx - 56, locY);
    ctx.lineTo(cx + 56, locY);
    ctx.stroke();
    const lx = cx - s.locDots * 20;
    ctx.fillStyle = '#e879f9';
    ctx.beginPath();
    ctx.moveTo(lx, locY - 5); ctx.lineTo(lx + 5, locY); ctx.lineTo(lx, locY + 5); ctx.lineTo(lx - 5, locY);
    ctx.closePath();
    ctx.fill();
  }
  if (s.gsDots !== null) {
    const gsX = cx + attW * 0.5 + 11;
    ctx.strokeStyle = '#5f7b96';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(gsX, cy - 52);
    ctx.lineTo(gsX, cy + 52);
    ctx.stroke();
    const gy = cy + s.gsDots * 18;
    ctx.fillStyle = '#e879f9';
    ctx.beginPath();
    ctx.moveTo(gsX, gy - 5); ctx.lineTo(gsX + 5, gy); ctx.lineTo(gsX, gy + 5); ctx.lineTo(gsX - 5, gy);
    ctx.closePath();
    ctx.fill();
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

  // Left half: Boeing 787 Navigation Display (ND) Compass Arc
  const ndCx = x + 132;
  const ndCy = y + 178;
  const ndR = 114;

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

  // Wind readout top-left of ND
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

  // Compass arc + degree ticks (every 10 deg across visible ±60 deg sector, synced to live heading)
  ctx.strokeStyle = '#4f6d8a';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(ndCx, ndCy, ndR, Math.PI * 1.12, Math.PI * 1.88);
  ctx.stroke();
  ctx.strokeStyle = 'rgba(79, 109, 138, 0.45)';
  ctx.beginPath();
  ctx.arc(ndCx, ndCy, ndR * 0.55, Math.PI * 1.12, Math.PI * 1.88);
  ctx.stroke();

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

  // Lubber line + aircraft triangle + active runway label
  ctx.strokeStyle = '#e879f9';
  ctx.lineWidth = 1.8;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(ndCx, ndCy - 14);
  ctx.lineTo(ndCx, ndCy - ndR + 8);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = '#f8fafc';
  ctx.beginPath();
  ctx.moveTo(ndCx, ndCy - 12);
  ctx.lineTo(ndCx - 9, ndCy + 8);
  ctx.lineTo(ndCx + 9, ndCy + 8);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = '#e879f9';
  ctx.font = '700 11px Consolas, monospace';
  ctx.textAlign = 'right';
  ctx.fillText(s.runwayLabel, x + 252, y + 18);
  if (s.distKm !== null) {
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(`${s.distKm.toFixed(1)} KM`, x + 252, y + 34);
  }

  // Divider between ND and EICAS
  ctx.strokeStyle = '#243547';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + 264, y + 10);
  ctx.lineTo(x + 264, y + h - 10);
  ctx.stroke();

  // Right half: Dual GEnx-1B EICAS N1% circular gauges
  const eicasX = x + 276;
  ctx.fillStyle = '#67e8f9';
  ctx.font = '700 12px Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('GEnx-1B  N1 %', eicasX + 104, y + 18);

  const n1Pct = clamp(22 + s.engineN1 * 78, 18, 104);
  const drawN1Dial = (gx: number, gy: number, label: string, pct: number) => {
    const r = 36;
    ctx.strokeStyle = '#25384b';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(gx, gy, r, Math.PI * 0.78, Math.PI * 2.22);
    ctx.stroke();

    const frac = clamp(pct / 105, 0, 1);
    const dialCol = s.reverser > 0.2 ? '#fbbf24' : pct > 94 ? '#67e8f9' : '#4df7a8';
    ctx.strokeStyle = dialCol;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.arc(gx, gy, r, Math.PI * 0.78, Math.PI * (0.78 + frac * 1.44));
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 16px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(pct.toFixed(1), gx, gy + 2);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 10px Consolas, monospace';
    ctx.fillText(label, gx, gy + 24);
  };
  drawN1Dial(eicasX + 52, y + 82, 'ENG 1', n1Pct);
  drawN1Dial(eicasX + 156, y + 82, 'ENG 2', Math.max(18, n1Pct - 0.3));

  // EICAS Gear 3-green + Flaps + Spoilers / Reverser status block
  const boxY = y + 144;
  ctx.fillStyle = '#111c28';
  ctx.strokeStyle = '#2a4055';
  ctx.lineWidth = 1.2;
  ctx.fillRect(eicasX + 4, boxY, 200, 82);
  ctx.strokeRect(eicasX + 4, boxY, 200, 82);

  // Gear indicator pills (NOSE / L / R)
  const gearTransit = s.gearDeploy > 0.05 && s.gearDeploy < 0.95;
  const gearCol = s.gearWarning ? '#ff4d5a' : gearTransit ? '#fbbf24' : s.gearDown ? '#4df7a8' : '#475569';
  const gearTxt = s.gearWarning ? 'WARN' : gearTransit ? 'TRNS' : s.gearDown ? 'DOWN' : 'UP';
  ctx.fillStyle = '#94a3b8';
  ctx.font = '700 10px Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.fillText('GEAR', eicasX + 14, boxY + 18);
  ctx.fillStyle = gearCol;
  ctx.fillRect(eicasX + 54, boxY + 10, 62, 16);
  ctx.fillStyle = '#071018';
  ctx.textAlign = 'center';
  ctx.fillText(gearTxt, eicasX + 85, boxY + 18);

  // Flaps indicator bar
  ctx.fillStyle = '#94a3b8';
  ctx.textAlign = 'left';
  ctx.fillText('FLAPS', eicasX + 14, boxY + 44);
  ctx.fillStyle = '#1e2f40';
  ctx.fillRect(eicasX + 54, boxY + 38, 92, 10);
  ctx.fillStyle = s.flaps > 0 ? '#67e8f9' : '#475569';
  ctx.fillRect(eicasX + 54, boxY + 38, (s.flaps / 30) * 92, 10);
  ctx.fillStyle = '#f8fafc';
  ctx.textAlign = 'right';
  ctx.fillText(`F${s.flaps}`, eicasX + 194, boxY + 44);

  // Reverser / Spoilers / G-load line
  ctx.textAlign = 'left';
  ctx.fillStyle = s.reverser > 0.2 ? '#fbbf24' : s.spoilers > 0.2 ? '#f59e0b' : '#53f3a4';
  const sysLine = s.reverser > 0.2 ? 'REV THRUST' : s.spoilers > 0.2 ? 'SPD BRK EXT' : `LOAD ${s.gLoad.toFixed(1)}G`;
  ctx.fillText(sysLine, eicasX + 14, boxY + 68);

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

  // Master Warning / Caution lamps on left edge
  const drawWarnBtn = (bx: number, by: number, lbl: string, active: boolean, activeCol: string) => {
    ctx.fillStyle = active ? activeCol : '#222b36';
    ctx.strokeStyle = active ? '#ffffff' : '#3a4a5e';
    ctx.lineWidth = 1.5;
    ctx.fillRect(bx, by, 58, 42);
    ctx.strokeRect(bx, by, 58, 42);
    ctx.fillStyle = active ? '#0b0e14' : '#64748b';
    ctx.font = '700 10px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(lbl, bx + 29, by + 21);
  };
  drawWarnBtn(x + 14, y + 28, 'WARN', s.stallWarning, '#ff4d5a');
  drawWarnBtn(x + 14, y + 84, 'CAUT', s.gearWarning || s.spoilers > 0.3, '#fbbf24');

  // Four glowing Boeing 787 MCP numeric LED windows: IAS/MACH | HDG | V/S | ALT
  const windows: Array<[string, string, string]> = [
    ['IAS / MACH', String(Math.round(s.speedKt)).padStart(3, '0'), '#f8fafc'],
    ['HDG / TRK', `${String(Math.round(s.headingDeg) % 360).padStart(3, '0')}°`, '#f8fafc'],
    ['VERT SPD', `${s.verticalSpeedFpm >= 0 ? '+' : ''}${Math.round(s.verticalSpeedFpm / 100) * 100}`, '#67e8f9'],
    ['ALTITUDE', String(s.altitudeFt).padStart(4, '0'), '#f8fafc'],
  ];

  const startX = x + 86;
  const colW = 98;
  for (let i = 0; i < windows.length; i++) {
    const [title, val, color] = windows[i];
    const wx = startX + i * colW;
    ctx.fillStyle = '#94a3b8';
    ctx.font = '700 10px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(title, wx + 44, y + 24);

    // Recessed LED display window
    ctx.fillStyle = '#05090e';
    ctx.strokeStyle = '#384c61';
    ctx.lineWidth = 1.4;
    ctx.fillRect(wx + 4, y + 36, 80, 36);
    ctx.strokeRect(wx + 4, y + 36, 80, 36);
    ctx.fillStyle = color;
    ctx.font = '700 20px Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillText(val, wx + 44, y + 55);

    // Metallic rotary encoder knob below display
    ctx.fillStyle = '#2c3947';
    ctx.strokeStyle = '#5f748c';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(wx + 44, y + 114, 21, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#0f1720';
    ctx.beginPath();
    ctx.arc(wx + 44, y + 114, 12, 0, Math.PI * 2);
    ctx.fill();
  }

  // Bottom illuminated mode pushbuttons (A/T | LNAV | VNAV | LOC | APP | ASSIST)
  const btns: Array<[string, boolean]> = [
    ['A/T', s.assistEnabled],
    ['FD', true],
    ['LNAV', s.phase === 'flying'],
    ['LOC', s.locDots !== null],
    ['APP', s.gsDots !== null],
    ['THR ' + Math.round(s.throttle * 100) + '%', s.throttle > 0.75],
  ];
  for (let i = 0; i < btns.length; i++) {
    const [lbl, on] = btns[i];
    const bx = x + 16 + i * 78;
    const by = y + 168;
    ctx.fillStyle = '#111923';
    ctx.strokeStyle = on ? '#4df7a8' : '#334559';
    ctx.lineWidth = 1.5;
    ctx.fillRect(bx, by, 70, 44);
    ctx.strokeRect(bx, by, 70, 44);
    ctx.fillStyle = on ? '#4df7a8' : '#64748b';
    ctx.fillRect(bx + 18, by + 6, 34, 4);
    ctx.fillStyle = on ? '#e2f8ee' : '#94a3b8';
    ctx.font = '700 11px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(lbl, bx + 35, by + 27);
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
  // Deep Teal-Navy (#1B363D) header bar + Triton Teal (#64BEC6) accent line
  ctx.fillStyle = dark ? '#142933' : '#1b363d';
  ctx.fillRect(x, y, w, 46);
  ctx.fillStyle = '#64bec6';
  ctx.fillRect(x, y + 46, w, 5);

  ctx.fillStyle = '#ffffff';
  ctx.font = '800 19px "Segoe UI", Arial, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('KPC 787-8', x + 18, y + 24);
  ctx.fillStyle = '#99e2e8';
  ctx.font = '700 14px Consolas, monospace';
  ctx.textAlign = 'right';
  ctx.fillText('JA802K · FLIGHT EFB', x + w - 18, y + 24);

  // Active route / runway banner
  ctx.fillStyle = dark ? '#e2f4f7' : '#1b363d';
  ctx.font = '800 17px Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.fillText(s.runwayLabel, x + 18, y + 74);
  ctx.fillStyle = dark ? '#8eb4c2' : '#475569';
  ctx.font = '700 13px Consolas, monospace';
  ctx.textAlign = 'right';
  ctx.fillText(s.distKm !== null ? `DIST ${s.distKm.toFixed(1)} KM` : `AGL ${Math.round(s.altitudeAglM)} M`, x + w - 18, y + 74);

  ctx.strokeStyle = dark ? '#243c4b' : '#cbd5d1';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + 16, y + 92);
  ctx.lineTo(x + w - 16, y + 92);
  ctx.stroke();

  // Clean telemetry rows matching Photography Club contact-sheet typography
  const valCol = dark ? '#e2f1f5' : '#1b363d';
  const okCol = dark ? '#5eead4' : '#0f766e';
  const warnCol = dark ? '#fb7185' : '#b91c1c';
  const rows: Array<[string, string, string]> = [
    ['WIND', `${String(Math.round(s.windDirDeg) % 360).padStart(3, '0')}° / ${Math.round(s.windKt)} KT`, valCol],
    ['FLAPS / GEAR', `F${s.flaps}  ·  ${s.gearDown ? 'DOWN' : 'UP'}`, s.gearWarning ? warnCol : okCol],
    ['VREF / IAS', `138 KT  ·  ${Math.round(s.speedKt)} KT`, valCol],
    ['STATUS', s.phase.toUpperCase() + (s.assistEnabled ? ' · ASSIST' : ' · MANUAL'), valCol],
  ];
  for (let i = 0; i < rows.length; i++) {
    const [k, v, col] = rows[i];
    const ry = y + 114 + i * 28;
    ctx.fillStyle = dark ? '#7ca3b3' : '#64748b';
    ctx.font = '700 12px Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(k, x + 18, ry);
    ctx.fillStyle = col;
    ctx.font = '800 14px Consolas, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(v, x + w - 18, ry);
  }

  // Footer
  ctx.fillStyle = dark ? '#587887' : '#94a3b8';
  ctx.font = '700 10px Consolas, monospace';
  ctx.textAlign = 'left';
  ctx.fillText('KUAS PHOTOGRAPHY CLUB', x + 18, y + h - 14);
  ctx.textAlign = 'right';
  ctx.fillText('SIMULATION ONLY', x + w - 18, y + h - 14);

  ctx.restore();
}
