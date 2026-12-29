import type { AirlinerCameraMode, AirlinerPhase, TouchdownGrade, TouchdownReport } from './airliner-flight';

export interface AirlinerCameraSpec {
  id: AirlinerCameraMode;
  key: '1' | '2' | '3' | '4' | '5';
  labelJa: string;
  labelEn: string;
  descJa: string;
  descEn: string;
  hintJa: string;
  hintEn: string;
}

export const AIRLINER_CAMERA_SPECS: readonly AirlinerCameraSpec[] = [
  {
    id: 'chase',
    key: '1',
    labelJa: '追尾',
    labelEn: 'Chase',
    descJa: '右ドラッグ360°周回・ホイールズーム',
    descEn: 'Right-drag 360° orbit · Scroll zoom',
    hintJa: '右ドラッグで360°周回 · ホイールでズーム · 1–5で視点切替',
    hintEn: 'Right-drag to orbit 360° · Scroll to zoom · Keys 1–5 for views',
  },
  {
    id: 'cockpit',
    key: '2',
    labelJa: 'コクピット',
    labelEn: 'Cockpit',
    descJa: 'B787-8 透過 HGS 光学計器',
    descEn: 'B787-8 collimated HGS optics',
    hintJa: 'B787-8 コクピット HGS · C/V または 1–5 で外視点へ',
    hintEn: 'B787-8 Cockpit HGS · Press C/V or 1–5 for exterior views',
  },
  {
    id: 'wing',
    key: '3',
    labelJa: '機窓',
    labelEn: 'Wing',
    descJa: 'Row 12K 窓側・右ドラッグ見回し',
    descEn: 'Seat 12K window · Right-drag look',
    hintJa: 'Row 12K 機窓ビュー · 右ドラッグで見回し · 撮影ボタンで窓際写真',
    hintEn: 'Seat 12K wing view · Right-drag to look around · Shoot for window shot',
  },
  {
    id: 'flyby',
    key: '4',
    labelJa: 'フライバイ',
    labelEn: 'Flyby',
    descJa: '前方待機からの迫力通過アングル',
    descEn: 'Dynamic ground-ahead pass-by',
    hintJa: 'フライバイ通過視点 · Rキーで直前30秒のリプレイ撮影',
    hintEn: 'Flyby pass view · Press R for 30s replay photography',
  },
  {
    id: 'spotter',
    key: '5',
    labelJa: 'スポッター',
    labelEn: 'Spotter',
    descJa: '滑走路脇の望遠流し撮り視点',
    descEn: 'Runway-side telephoto tracking',
    hintJa: 'スポッター視点 · 撮影ボタンから 135–200mm 望遠レンズで撮れます',
    hintEn: 'Spotter view · Open camera for 135–200mm telephoto framing',
  },
] as const;

export function findAirlinerCameraSpec(mode: string | undefined): AirlinerCameraSpec {
  for (const spec of AIRLINER_CAMERA_SPECS) {
    if (spec.id === mode) return spec;
  }
  return AIRLINER_CAMERA_SPECS[0];
}

const TOUCH_AIRLINER_HINTS: Record<AirlinerCameraMode, { ja: string; en: string }> = {
  chase: {
    ja: '上半分ドラッグで視点移動 · 下半分で操縦 · ピンチでズーム（上ダブルタップで正面）',
    en: 'Drag top to orbit · Drag bottom to steer · Pinch to zoom (double-tap top to reset)',
  },
  cockpit: {
    ja: 'B787-8 コクピット · 上半分ドラッグで見回し · ピンチでズーム',
    en: 'B787-8 Cockpit · Drag top to look around · Pinch to zoom',
  },
  wing: {
    ja: 'Row 12K 機窓ビュー · 上半分ドラッグで見回し · ピンチでズーム',
    en: 'Seat 12K wing view · Drag top to look around · Pinch to zoom',
  },
  flyby: {
    ja: 'フライバイ通過視点 · ピンチで望遠ズーム · 撮影ボタンで写真保存',
    en: 'Flyby pass view · Pinch to zoom · Tap camera to capture',
  },
  spotter: {
    ja: 'スポッター視点 · ピンチで望遠ズーム · 撮影ボタンから 135–200mm で撮れます',
    en: 'Spotter view · Pinch to zoom · Open camera for 135–200mm telephoto',
  },
};

export function getAirlinerCameraHint(mode: string | undefined, en: boolean, touch = false): string {
  const spec = findAirlinerCameraSpec(mode);
  if (touch) {
    const t = TOUCH_AIRLINER_HINTS[spec.id];
    return en ? t.en : t.ja;
  }
  return en ? spec.hintEn : spec.hintJa;
}

export type FlightPhaseKey =
  | 'cruise'
  | 'climb'
  | 'descent'
  | 'approach'
  | 'flare'
  | 'rollout'
  | 'stopped'
  | 'takeoff';

export interface FlightPhaseChip {
  key: FlightPhaseKey;
  label: string;
  tone: 'neutral' | 'accent' | 'amber';
}

export interface FlightHudViewInput {
  airlinerPhase: AirlinerPhase;
  speedMps: number;
  speedKt: number;
  altitudeAglM: number;
  verticalSpeedFpm: number;
  throttle: number;
  gearDown: boolean;
  reverser?: number;
  approach: {
    runwayLabel: string;
    glideSlopeDots: number;
    inApproachCone: boolean;
    overRunway: boolean;
  } | null;
  touchdown: TouchdownReport | null;
  touchdownZoneM?: number;
}

const finite = (v: number, fallback = 0): number => (Number.isFinite(v) ? v : fallback);
const clamp = (v: number, lo: number, hi: number): number => {
  const n = finite(v, lo);
  return n < lo ? lo : n > hi ? hi : n;
};

export function deriveFlightPhaseChip(snap: FlightHudViewInput, en: boolean): FlightPhaseChip {
  if (snap.airlinerPhase === 'stopped') {
    return { key: 'stopped', label: en ? 'STOPPED' : '停止完了', tone: 'neutral' };
  }
  if (snap.airlinerPhase === 'rollout') {
    return { key: 'rollout', label: en ? 'ROLLOUT' : '着陸滑走', tone: 'accent' };
  }
  if (snap.airlinerPhase === 'takeoff') {
    return { key: 'takeoff', label: en ? 'TAKEOFF' : '離陸滑走', tone: 'accent' };
  }
  const agl = Number.isFinite(snap.altitudeAglM) ? snap.altitudeAglM : Infinity;
  const vs = finite(snap.verticalSpeedFpm, 0);
  if (
    (snap.approach?.overRunway && agl < 60 && vs <= 120) ||
    (snap.gearDown && agl < 30 && vs < -60)
  ) {
    return { key: 'flare', label: en ? 'FLARE' : 'フレア進入', tone: 'amber' };
  }
  if (snap.approach?.inApproachCone && agl < 1500 && vs < 350) {
    const rwy = snap.approach.runwayLabel ? ` · ${snap.approach.runwayLabel}` : '';
    return {
      key: 'approach',
      label: en ? `APP${rwy}` : `進入${rwy}`,
      tone: 'accent',
    };
  }
  if (vs >= 350) {
    return { key: 'climb', label: en ? 'CLIMB' : '上昇中', tone: 'neutral' };
  }
  if (vs <= -350) {
    return { key: 'descent', label: en ? 'DESCENT' : '降下中', tone: 'neutral' };
  }
  return { key: 'cruise', label: en ? 'CRUISE' : '巡航', tone: 'neutral' };
}

export interface ExposureMeterReading {
  mode: 'gs' | 'vs' | 'thr';
  label: string;
  /** Normalized meter deflection in [-1, +1]; 0 is centered (balanced). */
  norm: number;
  /** True when locked tightly near center (on glideslope or level flight). */
  captured: boolean;
  /** True when value needs pilot attention (far off glideslope, steep sink, or reverser active). */
  caution: boolean;
  readText: string;
}

export function deriveExposureMeter(snap: FlightHudViewInput, en: boolean): ExposureMeterReading {
  const rev = clamp(snap.reverser ?? 0, 0, 1);
  const agl = Number.isFinite(snap.altitudeAglM) ? snap.altitudeAglM : Infinity;
  const vs = finite(snap.verticalSpeedFpm, 0);

  if (
    snap.approach?.inApproachCone &&
    !snap.approach.overRunway &&
    snap.airlinerPhase === 'flying' &&
    agl < 1500 &&
    vs < 350
  ) {
    const dots = clamp(snap.approach.glideSlopeDots, -2.5, 2.5);
    const norm = clamp(dots / 2.2, -1, 1);
    const captured = Math.abs(dots) <= 0.35;
    const caution = Math.abs(dots) >= 1.5;
    const readText = captured
      ? en ? 'ON G/S' : '適正進入'
      : dots > 0
        ? en ? `HIGH +${dots.toFixed(1)}` : `高め +${dots.toFixed(1)}`
        : en ? `LOW ${dots.toFixed(1)}` : `低め ${dots.toFixed(1)}`;
    return {
      mode: 'gs',
      label: en ? 'G/S' : '進入角',
      norm,
      captured,
      caution,
      readText,
    };
  }

  if (
    snap.airlinerPhase === 'rollout' ||
    snap.airlinerPhase === 'stopped' ||
    snap.airlinerPhase === 'takeoff'
  ) {
    if (rev > 0.15) {
      return {
        mode: 'thr',
        label: en ? 'REV' : '逆噴射',
        norm: -clamp(rev, 0.2, 1),
        captured: false,
        caution: true,
        readText: `${Math.round(rev * 100)}%`,
      };
    }
    const thr = clamp(snap.throttle, 0, 1);
    return {
      mode: 'thr',
      label: en ? 'THR' : '推力',
      norm: clamp((thr - 0.5) * 2, -1, 1),
      captured: thr >= 0.85 && snap.airlinerPhase === 'takeoff',
      caution: false,
      readText: `${Math.round(thr * 100)}%`,
    };
  }

  const clampedVs = clamp(vs, -9990, 9990);
  const fpm = Math.round(clampedVs / 10) * 10;
  const norm = clamp(clampedVs / 2000, -1, 1);
  const captured = Math.abs(clampedVs) <= 120;
  const caution = clampedVs <= -1600;
  const sign = fpm > 0 ? '+' : '';
  return {
    mode: 'vs',
    label: en ? 'V/S' : '昇降',
    norm,
    captured,
    caution,
    readText: captured ? (en ? 'LEVEL' : '水平') : `${sign}${fpm}`,
  };
}

export interface TouchdownCardView {
  gradeTone: TouchdownGrade;
  gradeTitle: string;
  runwayTag: string;
  sinkMain: string;
  sinkSub: string;
  clText: string;
  tdzText: string;
  stateText: string;
  summaryMeta: string;
  showActions: boolean;
}

export function formatTouchdownCard(snap: FlightHudViewInput, en: boolean): TouchdownCardView | null {
  const td = snap.touchdown;
  if (!td) return null;

  const gradeMap: Record<TouchdownGrade, string> = {
    butter: en ? 'Butter Landing!' : 'ソフトランディング！',
    good: en ? 'Smooth Landing' : 'グッドランディング',
    hard: en ? 'Hard Landing' : 'ハードランディング',
    rough: !td.gearWasDown
      ? (en ? 'Gear Up — Go Around!' : '脚未展開 — やり直し')
      : (en ? 'Firm Touchdown' : 'ハード着陸（強め）'),
  };
  const gradeTone: TouchdownGrade = td.grade in gradeMap ? td.grade : 'good';

  const sinkMps = Math.abs(finite(td.sinkMps, 0));
  const sinkFpm = Math.abs(finite(td.sinkFpm, 0));
  const clErrM = Math.abs(finite(td.centerlineErrM, 0));
  const speedKt = Math.max(0, finite(snap.speedKt, 0));
  const speedMps = Number.isFinite(snap.speedMps) ? snap.speedMps : 0;

  const sinkMain = `-${sinkMps.toFixed(1)} m/s`;
  const sinkSub = `-${Math.round(sinkFpm)} fpm`;
  const clText = `±${clErrM.toFixed(1)} m`;
  const tdzVal =
    typeof snap.touchdownZoneM === 'number' && Number.isFinite(snap.touchdownZoneM)
      ? Math.max(0, snap.touchdownZoneM)
      : typeof td.alongM === 'number' && Number.isFinite(td.alongM)
        ? Math.max(0, td.alongM)
        : null;
  const tdzText = tdzVal !== null ? `${Math.round(tdzVal)} m` : '—';

  const stateText = !td.gearWasDown
    ? (en ? 'Gear Up' : '脚未展開')
    : snap.airlinerPhase === 'rollout'
      ? (en ? `Braking ${Math.round(speedKt)} kt` : `減速中 ${Math.round(speedKt)} kt`)
      : snap.airlinerPhase === 'stopped'
        ? (en ? 'Stopped' : '停止完了')
        : (en ? 'Touchdown' : '接地');

  const sinkStr = `${sinkMain} (${sinkSub})`;
  const errStr = en ? `CL ${clText}` : `中心誤差 ${clErrM.toFixed(1)} m`;
  const tdzStr =
    tdzVal !== null
      ? (en ? ` · TDZ ${Math.round(tdzVal)}m` : ` · 接地位置 ${Math.round(tdzVal)}m`)
      : '';
  const rollStr =
    snap.airlinerPhase === 'rollout'
      ? (en ? ` · Braking ${Math.round(speedKt)} kt` : ` · 減速中 ${Math.round(speedKt)} kt`)
      : snap.airlinerPhase === 'stopped'
        ? (en ? ' · Stopped' : ' · 停止完了')
        : '';

  return {
    gradeTone,
    gradeTitle: gradeMap[gradeTone],
    runwayTag: td.runwayLabel || 'RWY',
    sinkMain,
    sinkSub,
    clText,
    tdzText,
    stateText,
    summaryMeta: `${td.runwayLabel || 'RWY'} · ${sinkStr} · ${errStr}${tdzStr}${rollStr}`,
    // Let pilots trigger Replay Shoot or -30s Retry promptly once rollout slows below ~88 kt (45 m/s)
    showActions: snap.airlinerPhase === 'stopped' || speedMps <= 45 || !td.gearWasDown,
  };
}
