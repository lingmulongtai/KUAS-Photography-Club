/**
 * Dual-transport 3Dconnexion SpaceMouse input driver (WebHID + Gamepad API fallback).
 *
 * Uses local structural WebHID types so TypeScript compiles cleanly without requiring
 * external DOM WebHID type packages.
 */

export interface RawAxes {
  tx: number;
  ty: number;
  tz: number;
  rx: number;
  ry: number;
  rz: number;
}

/** Normalized [-1, 1] physical cap deflection in user-facing directions. */
export interface SpaceMouseCap {
  right: number;
  forward: number;
  up: number;
  tiltUp: number;
  rollRight: number;
  twistRight: number;
}

export type SpaceMouseTransport = 'none' | '3dxware' | 'webhid' | 'gamepad';

export interface SpaceMouseStatus {
  supported: boolean;
  hidSupported: boolean;
  gamepadSupported: boolean;
  driverSupported: boolean;
  connected: boolean;
  transport: SpaceMouseTransport;
  deviceName: string;
  active: boolean;
  cap: SpaceMouseCap;
  rawCap: SpaceMouseCap;
  error: string | null;
  reportCount: number;
  vidPid: string;
  lastReportInfo: string;
}

export interface HidReportItemLike {
  isAbsolute?: boolean;
  isArray?: boolean;
  isConstant?: boolean;
  isRange?: boolean;
  logicalMinimum?: number;
  logicalMaximum?: number;
  reportCount?: number;
  reportSize?: number;
  usageMinimum?: number;
  usageMaximum?: number;
  usages?: readonly number[];
}

export interface HidInputReportLike {
  reportId?: number;
  items?: readonly HidReportItemLike[];
}

export interface HidCollectionLike {
  usagePage?: number;
  usage?: number;
  inputReports?: readonly HidInputReportLike[];
}

export interface HidInputReportEventLike {
  reportId: number;
  data: DataView;
}

export interface HidDeviceLike {
  opened: boolean;
  vendorId: number;
  productId: number;
  productName?: string;
  collections?: readonly HidCollectionLike[];
  open(): Promise<void>;
  close(): Promise<void>;
  addEventListener(type: 'inputreport', listener: (ev: HidInputReportEventLike) => void): void;
  removeEventListener(type: 'inputreport', listener: (ev: HidInputReportEventLike) => void): void;
}

export interface HidConnectionEventLike {
  device: HidDeviceLike;
}

export interface HidNavigatorLike {
  getDevices(): Promise<HidDeviceLike[]>;
  requestDevice(options: { filters: readonly Record<string, number>[] }): Promise<HidDeviceLike[]>;
  addEventListener(type: 'connect' | 'disconnect', listener: (ev: HidConnectionEventLike) => void): void;
  removeEventListener(type: 'connect' | 'disconnect', listener: (ev: HidConnectionEventLike) => void): void;
}

export interface GamepadButtonLike {
  pressed: boolean;
}

export interface GamepadLike {
  id: string;
  axes: readonly number[];
  buttons?: readonly GamepadButtonLike[];
  connected?: boolean;
}

export type AxisKey = keyof RawAxes;

export interface HidAxisField {
  reportId: number;
  byteOffset: number;
  bitSize: 8 | 16 | 32;
  signed: boolean;
  scale: number;
}

export interface HidButtonField {
  reportId: number;
  byteOffset: number;
  byteLength: number;
}

export interface HidReportLayout {
  axes: Partial<Record<AxisKey, HidAxisField>>;
  buttons: HidButtonField | null;
}

export interface RawHidState extends RawAxes {
  buttons: number;
  hasMotion: boolean;
  hasButtons: boolean;
}

export interface SpaceMousePollResult {
  cap: SpaceMouseCap;
  rawCap: SpaceMouseCap;
  active: boolean;
  rawActive: boolean;
}

export interface SpaceMousePollOptions {
  dominant?: boolean;
  reducedMotion?: boolean;
  now?: number;
}

export interface SpaceMouseCallbacks {
  onButton?: (buttonIndex: number) => void;
  onStatus?: (status: SpaceMouseStatus) => void;
}

export interface SpaceMouseInput {
  connect(): Promise<boolean>;
  disconnect(): Promise<void>;
  poll(dt: number, options?: SpaceMousePollOptions): SpaceMousePollResult;
  zero(): void;
  getStatus(): SpaceMouseStatus;
  destroy(): void;
}

const LOGITECH_3DX_PIDS = [
  0xc603, 0xc605, 0xc606, 0xc621, 0xc623, 0xc625, 0xc626, 0xc627, 0xc628, 0xc629, 0xc62b, 0xc640,
] as const;

/** Known non-6DoF PIDs under vendor 0x256f (including 0xc672 = macOS `3Dconnexion Virtual Data`). */
const NON_6DOF_3DX_PIDS = new Set([
  0xc62c, 0xc650, 0xc651, 0xc654, 0xc655, 0xc656, 0xc657, 0xc658, 0xc664, 0xc665, 0xc668, 0xc672,
]);

const VIRTUAL_NON_SENSOR_NAME_RE = /virtual\s*(data|mouse|keyboard|numpad)|cadmouse|keyboard\s*pro|numpad/i;

export const SPACEMOUSE_HID_FILTERS: readonly Record<string, number>[] = [
  { vendorId: 0x256f, usagePage: 0x01, usage: 0x08 },
  ...LOGITECH_3DX_PIDS.map((productId) => ({ vendorId: 0x046d, productId })),
  { usagePage: 0x01, usage: 0x08 },
];

const USAGE_TO_AXIS: Readonly<Record<number, AxisKey>> = {
  0x00010030: 'tx',
  0x00010031: 'ty',
  0x00010032: 'tz',
  0x00010033: 'rx',
  0x00010034: 'ry',
  0x00010035: 'rz',
};

const SPACEMOUSE_GAMEPAD_RE =
  /3dconnexion|spacemouse|spacenavigator|spacepilot|spaceexplorer|spacetraveler|\b256f\b|046d.*c6(2[356789b]|3[12358a]|40|5[28])/i;

const WATCHDOG_TIMEOUT_MS = 350;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function zeroCap(): SpaceMouseCap {
  return { right: 0, forward: 0, up: 0, tiltUp: 0, rollRight: 0, twistRight: 0 };
}

export const ZERO_CAP: Readonly<SpaceMouseCap> = Object.freeze(zeroCap());

function zeroRawAxes(): RawAxes {
  return { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 };
}

function zeroRawState(): RawHidState {
  return { ...zeroRawAxes(), buttons: 0, hasMotion: false, hasButtons: false };
}

function itemUsageAt(item: HidReportItemLike, index: number): number | null {
  if (item.usages && item.usages.length > 0) {
    return item.usages[Math.min(index, item.usages.length - 1)] ?? null;
  }
  if (item.usageMinimum !== undefined && item.usageMaximum !== undefined) {
    return Math.min(item.usageMaximum, item.usageMinimum + index);
  }
  return null;
}

function scanCollections(collections: readonly HidCollectionLike[]): HidReportLayout {
  const axes: Partial<Record<AxisKey, HidAxisField>> = {};
  let buttons: HidButtonField | null = null;

  for (const collection of collections) {
    for (const report of collection.inputReports ?? []) {
      const reportId = report.reportId ?? 0;
      let bitOffset = 0;
      for (const item of report.items ?? []) {
        const count = item.reportCount ?? 0;
        const size = item.reportSize ?? 0;
        if (count <= 0 || size <= 0) continue;
        if (!item.isConstant) {
          let isButtonBlock = false;
          for (let i = 0; i < count; i++) {
            const usage = itemUsageAt(item, i);
            if (usage === null) continue;
            const axis = USAGE_TO_AXIS[usage];
            if (axis && !axes[axis]) {
              const fieldBitOffset = bitOffset + i * size;
              if (fieldBitOffset % 8 === 0 && (size === 8 || size === 16 || size === 32)) {
                const logMin = item.logicalMinimum ?? -350;
                const logMax = item.logicalMaximum ?? 350;
                const scale = Math.max(Math.abs(logMin), Math.abs(logMax)) || 350;
                axes[axis] = {
                  reportId,
                  byteOffset: fieldBitOffset / 8,
                  bitSize: size,
                  signed: logMin < 0,
                  scale,
                };
              }
            } else if ((usage >>> 16) === 0x0009) {
              isButtonBlock = true;
            }
          }
          if (isButtonBlock) {
            const startByte = Math.floor(bitOffset / 8);
            const endByte = Math.ceil((bitOffset + size * count) / 8);
            if (!buttons) {
              buttons = { reportId, byteOffset: startByte, byteLength: Math.max(1, endByte - startByte) };
            } else if (buttons.reportId === reportId) {
              const prevEnd = buttons.byteOffset + buttons.byteLength;
              const nextStart = Math.min(buttons.byteOffset, startByte);
              const nextEnd = Math.max(prevEnd, endByte);
              buttons = { reportId, byteOffset: nextStart, byteLength: Math.max(1, nextEnd - nextStart) };
            }
          }
        }
        bitOffset += size * count;
      }
    }
  }
  return { axes, buttons };
}

/**
 * Inspect WebHID descriptor collections to build a field layout for motion axes and buttons.
 * Returns null when fewer than 3 6DoF motion axes are identified so callers fall back cleanly.
 */
export function parseHidDescriptorLayout(collections?: readonly HidCollectionLike[]): HidReportLayout | null {
  if (!collections || collections.length === 0) return null;
  const multiAxis = collections.filter((c) => c.usagePage === 0x01 && c.usage === 0x08);
  if (multiAxis.length > 0) {
    const preferred = scanCollections(multiAxis);
    if (Object.keys(preferred.axes).length >= 3) {
      if (!preferred.buttons) {
        preferred.buttons = scanCollections(collections).buttons;
      }
      return preferred;
    }
  }
  const all = scanCollections(collections);
  return Object.keys(all.axes).length >= 3 ? all : null;
}

function readAxisField(data: DataView, field: HidAxisField): number | null {
  const bytes = field.bitSize / 8;
  if (field.byteOffset < 0 || field.byteOffset + bytes > data.byteLength) return null;
  let raw: number;
  if (field.bitSize === 8) {
    raw = field.signed ? data.getInt8(field.byteOffset) : data.getUint8(field.byteOffset);
  } else if (field.bitSize === 16) {
    raw = field.signed ? data.getInt16(field.byteOffset, true) : data.getUint16(field.byteOffset, true);
  } else {
    raw = field.signed ? data.getInt32(field.byteOffset, true) : data.getUint32(field.byteOffset, true);
  }
  return clamp(raw / field.scale, -1, 1);
}

function readButtonMask(data: DataView, byteOffset: number, byteLength: number): number | null {
  if (byteOffset < 0 || byteOffset + 1 > data.byteLength) return null;
  const avail = Math.min(byteLength, data.byteLength - byteOffset);
  if (avail >= 4) return data.getUint32(byteOffset, true);
  if (avail >= 2) return data.getUint16(byteOffset, true);
  return data.getUint8(byteOffset);
}

/**
 * Parse one WebHID `inputreport` payload into `state`.
 * Preserves axes not contained in split packets (e.g. Report ID 1 vs Report ID 2).
 */
export function parseHidReport(
  reportId: number,
  data: DataView,
  state: RawHidState,
  layout?: HidReportLayout | null,
): void {
  state.hasMotion = false;
  state.hasButtons = false;

  if (layout) {
    for (const key of ['tx', 'ty', 'tz', 'rx', 'ry', 'rz'] as const) {
      const field = layout.axes[key];
      if (!field || field.reportId !== reportId) continue;
      const val = readAxisField(data, field);
      if (val !== null) {
        state[key] = val;
        state.hasMotion = true;
      }
    }
    if (layout.buttons && layout.buttons.reportId === reportId) {
      const mask = readButtonMask(data, layout.buttons.byteOffset, layout.buttons.byteLength);
      if (mask !== null) {
        state.buttons = mask;
        state.hasButtons = true;
      }
    }
    return;
  }

  // Fallback for standard 3Dconnexion wired, wireless, and Universal Receiver formats.
  if ((reportId === 0 || reportId === 1) && data.byteLength >= 12) {
    state.tx = clamp(data.getInt16(0, true) / 350, -1, 1);
    state.ty = clamp(data.getInt16(2, true) / 350, -1, 1);
    state.tz = clamp(data.getInt16(4, true) / 350, -1, 1);
    state.rx = clamp(data.getInt16(6, true) / 350, -1, 1);
    state.ry = clamp(data.getInt16(8, true) / 350, -1, 1);
    state.rz = clamp(data.getInt16(10, true) / 350, -1, 1);
    state.hasMotion = true;
  } else if ((reportId === 0 || reportId === 1) && data.byteLength >= 6) {
    state.tx = clamp(data.getInt16(0, true) / 350, -1, 1);
    state.ty = clamp(data.getInt16(2, true) / 350, -1, 1);
    state.tz = clamp(data.getInt16(4, true) / 350, -1, 1);
    state.hasMotion = true;
  } else if (reportId === 2 && data.byteLength >= 6) {
    state.rx = clamp(data.getInt16(0, true) / 350, -1, 1);
    state.ry = clamp(data.getInt16(2, true) / 350, -1, 1);
    state.rz = clamp(data.getInt16(4, true) / 350, -1, 1);
    state.hasMotion = true;
  } else if (reportId === 3 && data.byteLength >= 1) {
    const mask = readButtonMask(data, 0, Math.min(4, data.byteLength));
    if (mask !== null) {
      state.buttons = mask;
      state.hasButtons = true;
    }
  } else if (reportId === 0x1c && data.byteLength >= 2) {
    let mask = 0;
    for (let offset = 0; offset + 1 < data.byteLength; offset += 2) {
      const code = data.getUint16(offset, true);
      if (code >= 1 && code <= 31) mask |= 1 << (code - 1);
    }
    state.buttons = mask >>> 0;
    state.hasButtons = true;
  }
}

export function isExcludedHidDevice(device: HidDeviceLike): boolean {
  if (device.vendorId === 0x256f && NON_6DOF_3DX_PIDS.has(device.productId)) return true;
  return VIRTUAL_NON_SENSOR_NAME_RE.test(device.productName ?? '');
}

function isKnown3dxDevice(d: HidDeviceLike): boolean {
  if (isExcludedHidDevice(d)) return false;
  if (d.vendorId === 0x256f) return true;
  if (d.vendorId === 0x046d && (LOGITECH_3DX_PIDS as readonly number[]).includes(d.productId)) return true;
  return !!d.collections?.some((c) => c.usagePage === 0x01 && c.usage === 0x08);
}

/**
 * Pick the Multi-axis Controller interface first (essential for the 3Dconnexion Universal
 * Receiver, which exposes multiple HID interfaces) while rejecting driver virtual endpoints.
 */
export function selectBestHidDevice(devices: readonly HidDeviceLike[]): HidDeviceLike | null {
  if (devices.length === 0) return null;
  let best: HidDeviceLike | null = null;
  let bestScore = -1;
  for (const device of devices) {
    if (isExcludedHidDevice(device)) continue;
    const hasCollections = (device.collections?.length ?? 0) > 0;
    const hasMultiAxis = !!device.collections?.some((c) => c.usagePage === 0x01 && c.usage === 0x08);
    const layout = parseHidDescriptorLayout(device.collections);
    const axisCount = layout ? Object.keys(layout.axes).length : 0;
    const knownVendor = isKnown3dxDevice(device);
    if (hasCollections && !hasMultiAxis && axisCount < 3) continue;
    if (!hasMultiAxis && !layout && !knownVendor) continue;
    const score = (hasMultiAxis ? 100 : 0) + axisCount * 10 + (knownVendor ? 5 : 0);
    if (score > bestScore) {
      bestScore = score;
      best = device;
    }
  }
  return best;
}

/**
 * Map right-handed 3Dconnexion hardware axes (+X right, +Y toward user, +Z into desk)
 * into user-facing physical cap deflection directions.
 */
export function rawAxesToCap(raw: RawAxes): SpaceMouseCap {
  const clean = (v: number) => (Number.isFinite(v) ? clamp(v, -1, 1) : 0);
  return {
    right: clean(raw.tx),
    forward: clean(-raw.ty),
    up: clean(-raw.tz),
    tiltUp: clean(raw.rx),
    rollRight: clean(-raw.ry),
    twistRight: clean(raw.rz),
  };
}

/** Deadzone + Google-Earth-style progressive non-linear response curve. */
export function shapeAxis(value: number, deadzone = 0.06): number {
  if (!Number.isFinite(value) || Math.abs(value) <= deadzone) return 0;
  const dz = clamp(deadzone, 0, 0.95);
  const u = (Math.min(1, Math.abs(value)) - dz) / (1 - dz);
  return Math.sign(value) * (0.25 * u + 0.75 * Math.pow(u, 2.4));
}

export function shapeCap(
  rawCap: SpaceMouseCap,
  options: { deadzone?: number; dominant?: boolean } = {},
): SpaceMouseCap {
  const dz = options.deadzone ?? 0.06;
  const out: SpaceMouseCap = {
    right: shapeAxis(rawCap.right, dz),
    forward: shapeAxis(rawCap.forward, dz),
    up: shapeAxis(rawCap.up, dz),
    tiltUp: shapeAxis(rawCap.tiltUp, dz),
    rollRight: shapeAxis(rawCap.rollRight, dz),
    twistRight: shapeAxis(rawCap.twistRight, dz),
  };
  if (options.dominant) {
    const maxAbs = capMagnitude(out);
    if (maxAbs > 0) {
      const cutoff = maxAbs * 0.5;
      for (const k of Object.keys(out) as (keyof SpaceMouseCap)[]) {
        if (Math.abs(out[k]) < cutoff) out[k] = 0;
      }
    }
  }
  return out;
}

/** Frame-rate-independent exponential attack/release smoothing for cinematic motion. */
export function smoothCap(
  current: SpaceMouseCap,
  target: SpaceMouseCap,
  dt: number,
  reducedMotion = false,
): SpaceMouseCap {
  if (reducedMotion || dt <= 0) {
    return { ...target };
  }
  const stepDt = Math.min(0.1, dt);
  const out = zeroCap();
  for (const k of Object.keys(out) as (keyof SpaceMouseCap)[]) {
    const cur = current[k];
    const tgt = target[k];
    const rate = Math.abs(tgt) >= Math.abs(cur) ? 14 : 7.5;
    const alpha = 1 - Math.exp(-rate * stepDt);
    const next = cur + (tgt - cur) * alpha;
    out[k] = Math.abs(next) < 1e-4 && tgt === 0 ? 0 : next;
  }
  return out;
}

export function capMagnitude(cap: SpaceMouseCap): number {
  return Math.max(
    Math.abs(cap.right),
    Math.abs(cap.forward),
    Math.abs(cap.up),
    Math.abs(cap.tiltUp),
    Math.abs(cap.rollRight),
    Math.abs(cap.twistRight),
  );
}

/** Identify 3Dconnexion hardware in `navigator.getGamepads()` while ignoring standard gamepads. */
export function isSpaceMouseGamepad(
  gp: { id: string; axes: readonly number[]; connected?: boolean } | null | undefined,
): boolean {
  if (!gp || gp.connected === false || gp.axes.length < 6) return false;
  return SPACEMOUSE_GAMEPAD_RE.test(gp.id);
}

export function readSpaceMouseGamepad(gp: GamepadLike): { axes: RawAxes; buttons: number } {
  const slice = gp.axes.slice(0, 6);
  const scale = slice.some((v) => Number.isFinite(v) && Math.abs(v) > 1.5) ? 350 : 1;
  const read = (i: number) => {
    const v = slice[i] ?? 0;
    return Number.isFinite(v) ? clamp(v / scale, -1, 1) : 0;
  };
  let buttons = 0;
  const btns = gp.buttons ?? [];
  for (let i = 0; i < Math.min(31, btns.length); i++) {
    if (btns[i]?.pressed) buttons |= 1 << i;
  }
  return {
    axes: {
      tx: read(0),
      ty: read(1),
      tz: read(2),
      rx: read(3),
      ry: read(4),
      rz: read(5),
    },
    buttons: buttons >>> 0,
  };
}

function getHidNavigator(): HidNavigatorLike | null {
  const nav = (globalThis as { navigator?: { hid?: HidNavigatorLike } }).navigator;
  return nav?.hid ?? null;
}

function hasGamepadSupport(): boolean {
  const nav = (globalThis as { navigator?: { getGamepads?: unknown } }).navigator;
  return typeof nav?.getGamepads === 'function';
}

function getGamepads(): readonly (GamepadLike | null)[] {
  const nav = (globalThis as { navigator?: { getGamepads?: () => readonly (GamepadLike | null)[] } }).navigator;
  if (typeof nav?.getGamepads !== 'function') return [];
  try {
    return nav.getGamepads() ?? [];
  } catch {
    return [];
  }
}

function formatVidPid(device: HidDeviceLike): string {
  const vid = Number.isFinite(device.vendorId) ? device.vendorId.toString(16).padStart(4, '0') : '0000';
  const pid = Number.isFinite(device.productId) ? device.productId.toString(16).padStart(4, '0') : '0000';
  return `${vid}:${pid}`;
}

export function createSpaceMouseInput(callbacks: SpaceMouseCallbacks = {}): SpaceMouseInput {
  let destroyed = false;
  let activeDevice: HidDeviceLike | null = null;
  let activeLayout: HidReportLayout | null = null;
  let hidRaw: RawHidState = zeroRawState();
  let hidReportCount = 0;
  let lastHidReportAt = 0;
  let lastReportInfo = '';
  let smoothed = zeroCap();
  let rawCap = zeroCap();
  let prevButtons = 0;
  let lastError: string | null = null;

  let cachedTransport: SpaceMouseTransport = 'none';
  let cachedConnected = false;
  let cachedDeviceName = '';
  let cachedVidPid = '';
  let cachedActive = false;

  const hid = getHidNavigator();
  const hidSupported = !!hid;
  const gamepadSupported = hasGamepadSupport();
  const driverSupported = typeof WebSocket === 'function' && typeof fetch === 'function';
  const supported = hidSupported || gamepadSupported || driverSupported;

  const snapshot = (): SpaceMouseStatus => ({
    supported,
    hidSupported,
    gamepadSupported,
    driverSupported,
    connected: cachedConnected,
    transport: cachedTransport,
    deviceName: cachedDeviceName,
    active: cachedActive,
    cap: { ...smoothed },
    rawCap: { ...rawCap },
    error: lastError,
    reportCount: cachedTransport === 'webhid' ? hidReportCount : 0,
    vidPid: cachedTransport === 'webhid' ? cachedVidPid : '',
    lastReportInfo: cachedTransport === 'webhid' ? lastReportInfo : '',
  });

  const statusSig = () =>
    `${cachedConnected}|${cachedTransport}|${cachedDeviceName}|${cachedVidPid}|${hidReportCount > 0 ? 1 : 0}|${cachedActive}|${lastError ?? ''}`;

  let lastStatusSig = '';
  const emitStatus = (force = false) => {
    const sig = statusSig();
    if (!force && sig === lastStatusSig) return;
    lastStatusSig = sig;
    callbacks.onStatus?.(snapshot());
  };

  const zero = () => {
    hidRaw = zeroRawState();
    lastHidReportAt = 0;
    smoothed = zeroCap();
    rawCap = zeroCap();
    prevButtons = 0;
    if (cachedActive) {
      cachedActive = false;
      emitStatus();
    }
  };

  const onInputReport = (ev: HidInputReportEventLike) => {
    const wasZero = hidReportCount === 0;
    hidReportCount++;
    lastReportInfo = `id=${ev.reportId} (${ev.data.byteLength}B)`;
    parseHidReport(ev.reportId, ev.data, hidRaw, activeLayout);
    if (hidRaw.hasMotion) {
      lastHidReportAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    }
    if (wasZero) {
      if (activeDevice) {
        cachedConnected = true;
        cachedTransport = 'webhid';
        cachedDeviceName = activeDevice.productName?.trim() || '3Dconnexion SpaceMouse';
        cachedVidPid = formatVidPid(activeDevice);
      }
      emitStatus(true);
    }
  };

  const detachActiveDevice = async (closeDevice: boolean) => {
    const dev = activeDevice;
    activeDevice = null;
    activeLayout = null;
    hidReportCount = 0;
    lastReportInfo = '';
    cachedVidPid = '';
    if (dev) {
      try {
        dev.removeEventListener('inputreport', onInputReport);
      } catch {
        // Ignore teardown errors on unplugged devices
      }
      if (closeDevice && dev.opened) {
        try {
          await dev.close();
        } catch {
          // Ignore close errors
        }
      }
    }
    zero();
    cachedConnected = false;
    cachedTransport = 'none';
    cachedDeviceName = '';
    emitStatus();
  };

  const openHidDevice = async (device: HidDeviceLike): Promise<boolean> => {
    if (destroyed) return false;
    if (activeDevice === device && device.opened) return true;
    await detachActiveDevice(true);
    try {
      if (!device.opened) await device.open();
      if (destroyed) {
        if (device.opened) await device.close().catch(() => {});
        return false;
      }
      activeDevice = device;
      activeLayout = parseHidDescriptorLayout(device.collections);
      hidRaw = zeroRawState();
      hidReportCount = 0;
      lastReportInfo = '';
      prevButtons = 0;
      lastHidReportAt = 0;
      lastError = null;
      device.addEventListener('inputreport', onInputReport);
      cachedConnected = true;
      cachedTransport = 'webhid';
      cachedDeviceName = device.productName?.trim() || '3Dconnexion SpaceMouse';
      cachedVidPid = formatVidPid(device);
      emitStatus(true);
      return true;
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'Unable to open SpaceMouse';
      activeDevice = null;
      activeLayout = null;
      hidReportCount = 0;
      lastReportInfo = '';
      cachedVidPid = '';
      emitStatus(true);
      return false;
    }
  };

  const onHidConnect = (ev: HidConnectionEventLike) => {
    if (destroyed || activeDevice) return;
    const picked = selectBestHidDevice([ev.device]);
    if (picked) void openHidDevice(picked);
  };

  const onHidDisconnect = (ev: HidConnectionEventLike) => {
    if (ev.device === activeDevice) {
      void detachActiveDevice(false);
    }
  };

  const onGamepadChange = (silent = false) => {
    if (destroyed || activeDevice) return;
    const gp = getGamepads().find((item) => isSpaceMouseGamepad(item)) ?? null;
    if (gp) {
      cachedConnected = true;
      cachedTransport = 'gamepad';
      cachedDeviceName = gp.id;
      cachedVidPid = '';
    } else if (cachedTransport === 'gamepad') {
      cachedConnected = false;
      cachedTransport = 'none';
      cachedDeviceName = '';
      cachedVidPid = '';
      zero();
    }
    if (silent) {
      lastStatusSig = statusSig();
    } else {
      emitStatus();
    }
  };
  const onGamepadEvent = () => onGamepadChange(false);

  const onWindowBlur = () => zero();
  const onVisibilityChange = () => {
    const doc = (globalThis as { document?: { hidden?: boolean } }).document;
    if (doc?.hidden) zero();
  };

  if (hid) {
    hid.addEventListener('connect', onHidConnect);
    hid.addEventListener('disconnect', onHidDisconnect);
    void hid
      .getDevices()
      .then((devices) => {
        if (destroyed || activeDevice) return;
        const picked = selectBestHidDevice(devices);
        if (picked) return openHidDevice(picked);
      })
      .catch(() => {});
  }

  const win = (globalThis as { window?: EventTarget }).window;
  const doc = (globalThis as { document?: EventTarget }).document;
  win?.addEventListener?.('gamepadconnected', onGamepadEvent);
  win?.addEventListener?.('gamepaddisconnected', onGamepadEvent);
  win?.addEventListener?.('blur', onWindowBlur);
  doc?.addEventListener?.('visibilitychange', onVisibilityChange);

  // Check if a SpaceMouse is already exposed via Gamepad API at startup without firing callbacks synchronously.
  onGamepadChange(true);

  return {
    async connect() {
      if (destroyed || !hid) return false;
      lastError = null;
      try {
        const devices = await hid.requestDevice({ filters: SPACEMOUSE_HID_FILTERS });
        const picked = selectBestHidDevice(devices);
        if (!picked) {
          if (devices.length > 0) {
            lastError = 'Selected device is not a 6DoF SpaceMouse sensor (virtual/non-6DoF interface ignored).';
          }
          emitStatus(true);
          return false;
        }
        return await openHidDevice(picked);
      } catch (err) {
        const name = err instanceof Error ? err.name : '';
        if (name === 'AbortError') {
          emitStatus(true);
          return false;
        }
        lastError = err instanceof Error ? err.message : 'SpaceMouse connection failed';
        emitStatus(true);
        return false;
      }
    },

    async disconnect() {
      lastError = null;
      await detachActiveDevice(true);
    },

    poll(dt: number, options: SpaceMousePollOptions = {}): SpaceMousePollResult {
      const now = options.now ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
      let rawAxes = zeroRawAxes();
      let buttons = 0;

      if (activeDevice?.opened) {
        let handledByGamepad = false;
        if (hidReportCount === 0) {
          const gp = getGamepads().find((item) => isSpaceMouseGamepad(item)) ?? null;
          if (gp) {
            const read = readSpaceMouseGamepad(gp);
            const gpHasInput = capMagnitude(shapeCap(rawAxesToCap(read.axes))) > 0 || read.buttons !== 0;
            if (gpHasInput || cachedTransport === 'gamepad') {
              rawAxes = read.axes;
              buttons = read.buttons;
              cachedConnected = true;
              cachedTransport = 'gamepad';
              cachedDeviceName = gp.id;
              cachedVidPid = '';
              handledByGamepad = true;
            }
          }
        }
        if (!handledByGamepad) {
          const hasNonZero =
            hidRaw.tx !== 0 || hidRaw.ty !== 0 || hidRaw.tz !== 0 || hidRaw.rx !== 0 || hidRaw.ry !== 0 || hidRaw.rz !== 0;
          if (hasNonZero && lastHidReportAt > 0 && now - lastHidReportAt > WATCHDOG_TIMEOUT_MS) {
            hidRaw.tx = hidRaw.ty = hidRaw.tz = hidRaw.rx = hidRaw.ry = hidRaw.rz = 0;
          }
          rawAxes = {
            tx: hidRaw.tx,
            ty: hidRaw.ty,
            tz: hidRaw.tz,
            rx: hidRaw.rx,
            ry: hidRaw.ry,
            rz: hidRaw.rz,
          };
          buttons = hidRaw.buttons;
          cachedConnected = true;
          cachedTransport = 'webhid';
          cachedDeviceName = activeDevice.productName?.trim() || '3Dconnexion SpaceMouse';
          cachedVidPid = formatVidPid(activeDevice);
        }
      } else {
        const gp = getGamepads().find((item) => isSpaceMouseGamepad(item)) ?? null;
        if (gp) {
          const read = readSpaceMouseGamepad(gp);
          rawAxes = read.axes;
          buttons = read.buttons;
          cachedConnected = true;
          cachedTransport = 'gamepad';
          cachedDeviceName = gp.id;
          cachedVidPid = '';
        } else {
          if (cachedConnected) prevButtons = 0;
          cachedConnected = false;
          cachedTransport = 'none';
          cachedDeviceName = '';
          cachedVidPid = '';
        }
      }

      const pressedMask = (buttons & ~prevButtons) >>> 0;
      prevButtons = buttons >>> 0;
      if (pressedMask !== 0) {
        for (let i = 0; i < 16; i++) {
          if ((pressedMask & (1 << i)) !== 0) callbacks.onButton?.(i);
        }
      }

      rawCap = shapeCap(rawAxesToCap(rawAxes), { dominant: options.dominant });
      smoothed = smoothCap(smoothed, rawCap, dt, options.reducedMotion ?? false);
      const rawActive = capMagnitude(rawCap) > 0;
      const active = capMagnitude(smoothed) > 0;
      cachedActive = active;
      emitStatus();

      return {
        cap: { ...smoothed },
        rawCap: { ...rawCap },
        active,
        rawActive,
      };
    },

    zero,

    getStatus() {
      return snapshot();
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      hid?.removeEventListener('connect', onHidConnect);
      hid?.removeEventListener('disconnect', onHidDisconnect);
      win?.removeEventListener?.('gamepadconnected', onGamepadEvent);
      win?.removeEventListener?.('gamepaddisconnected', onGamepadEvent);
      win?.removeEventListener?.('blur', onWindowBlur);
      doc?.removeEventListener?.('visibilitychange', onVisibilityChange);
      void detachActiveDevice(true);
    },
  };
}
