import type { Season } from './seasons.ts';
import { VIEWS } from './views.ts';

export interface ViewShareState {
  v?: string;
  m?: 'city' | 'campus' | 'free';
  y?: number;
  p?: number;
  z?: number;
  fp?: [number, number, number];
  fb?: number;
  fk?: number;
  d?: string;
  t?: number;
  s?: Season;
}

const VALID_SEASONS = new Set<Season>(['auto', 'spring', 'summer', 'autumn', 'winter']);
/** Maximum absolute free-explore horizontal coordinate (m) covering Yonaguni to Cape Soya. */
const MAX_FREE_COORD_M = 2000000;
/** Maximum free-explore altitude (m). */
const MAX_FREE_ALT_M = 20000;

function isValidViewId(id: string): boolean {
  return id === 'campus' || Object.prototype.hasOwnProperty.call(VIEWS, id);
}

function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

function wrapDeg(deg: number): number {
  if (deg >= -180 && deg <= 180) return cleanZero(deg === -180 ? 180 : deg);
  let w = ((deg % 360) + 360) % 360;
  if (w > 180) w -= 360;
  return cleanZero(Math.round(w * 1e6) / 1e6);
}

function round1(n: number): number {
  return cleanZero(Math.round(n * 10) / 10);
}

function round2(n: number): number {
  return cleanZero(Math.round(n * 100) / 100);
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function validDateString(raw: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return undefined;
  }
  return raw;
}

function parseFinite(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? cleanZero(n) : undefined;
}

export function isViewShareHash(hash: string): boolean {
  return hash.startsWith('#v=');
}

export function encodeViewHash(state: ViewShareState): string {
  const mode = state.m;
  const viewId =
    state.v && isValidViewId(state.v)
      ? state.v
      : mode === 'free'
        ? 'free'
        : mode === 'campus'
          ? 'campus'
          : 'shogunzuka';

  const parts: string[] = [`v=${encodeURIComponent(viewId)}`];
  const defaultMode = viewId === 'campus' ? 'campus' : 'city';
  if (mode && mode !== defaultMode && !(viewId === 'free' && mode === 'free')) {
    parts.push(`m=${mode}`);
  }

  if (mode !== 'free') {
    if (typeof state.y === 'number' && Number.isFinite(state.y)) {
      const y = round1(wrapDeg(state.y));
      if (Math.abs(y) >= 0.05) parts.push(`y=${y}`);
    }
    if (typeof state.p === 'number' && Number.isFinite(state.p)) {
      const p = round1(clamp(state.p, -75, 89));
      if (Math.abs(p) >= 0.05) parts.push(`p=${p}`);
    }
  } else if (state.fp && state.fp.every((n) => Number.isFinite(n))) {
    const [x, y, z] = state.fp;
    if (Math.abs(x) <= MAX_FREE_COORD_M && Math.abs(z) <= MAX_FREE_COORD_M && y >= -50 && y <= MAX_FREE_ALT_M) {
      parts.push(`fp=${round1(x)},${round1(y)},${round1(z)}`);
      if (typeof state.fb === 'number' && Number.isFinite(state.fb)) {
        const fb = round1(wrapDeg(state.fb));
        if (Math.abs(fb) >= 0.05) parts.push(`fb=${fb}`);
      }
      if (typeof state.fk === 'number' && Number.isFinite(state.fk)) {
        const fk = round1(clamp(state.fk, -85, 85));
        if (Math.abs(fk) >= 0.05) parts.push(`fk=${fk}`);
      }
    }
  }

  if (typeof state.z === 'number' && Number.isFinite(state.z) && state.z > 0) {
    const z = round2(clamp(state.z, 0.7, 3));
    if (Math.abs(z - 1) >= 0.01) parts.push(`z=${z}`);
  }

  const validDate = typeof state.d === 'string' ? validDateString(state.d) : undefined;
  if (validDate) parts.push(`d=${validDate}`);

  if (typeof state.t === 'number' && Number.isFinite(state.t)) {
    const t = cleanZero(((Math.round(state.t) % 1440) + 1440) % 1440);
    parts.push(`t=${t}`);
  }

  if (state.s && state.s !== 'auto' && VALID_SEASONS.has(state.s)) {
    parts.push(`s=${state.s}`);
  }

  return `#${parts.join('&')}`;
}

function parseFreePose(raw: string | null): [number, number, number] | undefined {
  if (!raw) return undefined;
  const nums = raw.split(',');
  if (nums.length !== 3 || nums.some((s) => s.trim() === '')) return undefined;
  const x = Number(nums[0]);
  const y = Number(nums[1]);
  const z = Number(nums[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  if (Math.abs(x) > MAX_FREE_COORD_M || Math.abs(z) > MAX_FREE_COORD_M || y < -50 || y > MAX_FREE_ALT_M) return undefined;
  return [cleanZero(x), cleanZero(y), cleanZero(z)];
}

export function decodeViewHash(hash: string): ViewShareState | null {
  if (!isViewShareHash(hash)) return null;
  const params = new URLSearchParams(hash.slice(1));
  const rawView = params.get('v') ?? '';
  const validView = isValidViewId(rawView);
  const rawMode = params.get('m');
  const parsedFp = parseFreePose(params.get('fp'));
  const isFree = (rawView === 'free' || rawMode === 'free') && Boolean(parsedFp);

  if (!validView && !isFree) return null;

  const out: ViewShareState = {};
  if (validView) {
    out.v = rawView;
  }

  if (isFree && parsedFp) {
    out.m = 'free';
    out.fp = parsedFp;
    const fb = parseFinite(params.get('fb'));
    if (fb !== undefined) out.fb = wrapDeg(fb);
    const fk = parseFinite(params.get('fk'));
    if (fk !== undefined) out.fk = clamp(fk, -85, 85);
  } else if (rawMode === 'campus' || rawView === 'campus') {
    out.v = 'campus';
    out.m = 'campus';
  } else if (rawMode === 'city' || validView) {
    out.m = 'city';
  }

  if (out.m !== 'free') {
    const y = parseFinite(params.get('y'));
    if (y !== undefined) out.y = wrapDeg(y);
    const p = parseFinite(params.get('p'));
    if (p !== undefined) out.p = clamp(p, -75, 89);
  }

  const z = parseFinite(params.get('z'));
  if (z !== undefined && z > 0) out.z = clamp(z, 0.7, 3);

  const d = params.get('d');
  if (d) {
    const valid = validDateString(d);
    if (valid) out.d = valid;
  }

  const t = parseFinite(params.get('t'));
  if (t !== undefined) {
    out.t = cleanZero(((Math.round(t) % 1440) + 1440) % 1440);
  }

  const s = params.get('s') as Season | null;
  if (s && VALID_SEASONS.has(s)) out.s = s;

  return out;
}
