/**
 * Zero-idle-cost HTML5 Gamepad API driver for standard controllers
 * (Xbox, PlayStation DualSense / DualShock, Nintendo Switch Pro).
 *
 * Strictly ignores 3Dconnexion SpaceMouse devices via `isSpaceMouseGamepad`
 * so both peripherals coexist cleanly inside the unified Controller & 3D Mouse panel.
 * When no standard gamepad is connected, `poll()` returns a frozen zero frame
 * without calling `navigator.getGamepads()`.
 */

import { isSpaceMouseGamepad, type GamepadLike } from './spacemouse-input.ts';

export interface GamepadSettings {
  /** Stick sensitivity multiplier (0.25..2.5). */
  sensitivity: number;
  /** Radial stick deadzone (0.06..0.35). */
  deadzone: number;
  /** Invert vertical look / flight pitch stick axis. */
  invertY: boolean;
}

export const DEFAULT_GAMEPAD_SETTINGS: Readonly<GamepadSettings> = Object.freeze({
  sensitivity: 1.0,
  deadzone: 0.14,
  invertY: false,
});

export const GAMEPAD_SETTINGS_STORAGE_KEY = 'kuas-gamepad-v1';

export interface GamepadAxes {
  /** Left stick X (-1 left .. +1 right). */
  lx: number;
  /** Left stick Y (-1 down/back .. +1 up/forward; note Y-up normalized!). */
  ly: number;
  /** Right stick X (-1 left .. +1 right). */
  rx: number;
  /** Right stick Y (-1 down .. +1 up, inverted when settings.invertY is true). */
  ry: number;
  /** Left trigger (0..1). */
  lt: number;
  /** Right trigger (0..1). */
  rt: number;
}

export interface GamepadButtonsState {
  a: boolean;
  b: boolean;
  x: boolean;
  y: boolean;
  lb: boolean;
  rb: boolean;
  dpadUp: boolean;
  dpadDown: boolean;
  dpadLeft: boolean;
  dpadRight: boolean;
}

export interface GamepadFrame {
  connected: boolean;
  active: boolean;
  axes: GamepadAxes;
  held: GamepadButtonsState;
  /** Single-frame rising-edge button triggers. */
  pressed: GamepadButtonsState;
}

export interface GamepadStatus {
  supported: boolean;
  connected: boolean;
  deviceName: string;
  active: boolean;
  axes: GamepadAxes;
}

export interface GamepadCallbacks {
  onStatus?: (status: GamepadStatus) => void;
}

export interface GamepadInput {
  poll(settings?: Partial<GamepadSettings>): GamepadFrame;
  getStatus(): GamepadStatus;
  getSettings(): GamepadSettings;
  setSettings(patch: Partial<GamepadSettings>): GamepadSettings;
  destroy(): void;
}

const ZERO_AXES: Readonly<GamepadAxes> = Object.freeze({
  lx: 0,
  ly: 0,
  rx: 0,
  ry: 0,
  lt: 0,
  rt: 0,
});

const ZERO_BUTTONS: Readonly<GamepadButtonsState> = Object.freeze({
  a: false,
  b: false,
  x: false,
  y: false,
  lb: false,
  rb: false,
  dpadUp: false,
  dpadDown: false,
  dpadLeft: false,
  dpadRight: false,
});

export const ZERO_GAMEPAD_FRAME: Readonly<GamepadFrame> = Object.freeze({
  connected: false,
  active: false,
  axes: ZERO_AXES,
  held: ZERO_BUTTONS,
  pressed: ZERO_BUTTONS,
});

const clamp = (v: number, lo: number, hi: number): number =>
  Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;

export function sanitizeGamepadSettings(
  patch?: Partial<GamepadSettings> | null,
  base: GamepadSettings = DEFAULT_GAMEPAD_SETTINGS,
): GamepadSettings {
  return {
    sensitivity: clamp(
      typeof patch?.sensitivity === 'number' ? patch.sensitivity : base.sensitivity,
      0.25,
      2.5,
    ),
    deadzone: clamp(
      typeof patch?.deadzone === 'number' ? patch.deadzone : base.deadzone,
      0.06,
      0.35,
    ),
    invertY: typeof patch?.invertY === 'boolean' ? patch.invertY : base.invertY,
  };
}

export function loadGamepadSettings(storage?: Pick<Storage, 'getItem'> | null): GamepadSettings {
  const store = storage === undefined
    ? (typeof localStorage !== 'undefined' ? localStorage : null)
    : storage;
  if (!store) return { ...DEFAULT_GAMEPAD_SETTINGS };
  try {
    const raw = store.getItem(GAMEPAD_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_GAMEPAD_SETTINGS };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_GAMEPAD_SETTINGS };
    return sanitizeGamepadSettings(parsed as Partial<GamepadSettings>);
  } catch {
    return { ...DEFAULT_GAMEPAD_SETTINGS };
  }
}

export function saveGamepadSettings(
  settings: GamepadSettings,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const store = storage === undefined
    ? (typeof localStorage !== 'undefined' ? localStorage : null)
    : storage;
  if (!store) return;
  try {
    store.setItem(GAMEPAD_SETTINGS_STORAGE_KEY, JSON.stringify(sanitizeGamepadSettings(settings)));
  } catch {
    // Quota / private browsing — ignore cleanly.
  }
}

const SPACEMOUSE_EXCLUDE_ID_RE =
  /3dconnexion|spacemouse|spacenavigator|spacepilot|spaceexplorer|spacetraveler|cadmouse|(?:^|[^0-9a-f])(?:0x)?256f(?:[^0-9a-f]|$)|(?:0x)?046d.*(?:0x)?c6(?:0[356]|2[1356789bc]|3[12358a]|40|5[01245678]|6[458]|72)/i;

/** True for standard game controllers (Xbox / PlayStation / Switch), strictly excluding all 3Dconnexion / SpaceMouse endpoints. */
export function isStandardGamepad(gp: GamepadLike | null | undefined): gp is GamepadLike {
  if (!gp || typeof gp.id !== 'string') return false;
  if (gp.connected === false) return false;
  if (SPACEMOUSE_EXCLUDE_ID_RE.test(gp.id) || isSpaceMouseGamepad(gp)) return false;
  if (!Array.isArray(gp.axes) || gp.axes.length < 2) return false;
  return true;
}

/** Apply radial deadzone + smooth response curve (linear + quadratic blend) to a 2D stick. */
export function shapeStick2D(
  rawX: number,
  rawY: number,
  deadzone: number,
  sensitivity: number,
  out: { x: number; y: number } = { x: 0, y: 0 },
): { x: number; y: number } {
  const sx = Number.isFinite(rawX) ? clamp(rawX, -1, 1) : 0;
  const sy = Number.isFinite(rawY) ? clamp(rawY, -1, 1) : 0;
  const dz = clamp(deadzone, 0.02, 0.6);
  const mag = Math.hypot(sx, sy);
  if (mag <= dz || mag < 1e-6) {
    out.x = 0;
    out.y = 0;
    return out;
  }
  const norm = clamp((mag - dz) / (1 - dz), 0, 1);
  // Subtle curved ramp for fine micro-aim near center while hitting full authority at rim.
  const curved = norm * (0.45 + 0.55 * norm);
  const scaled = clamp(curved * clamp(sensitivity, 0.25, 2.5), 0, 1);
  const k = scaled / mag;
  out.x = sx * k;
  out.y = sy * k;
  return out;
}

function readButtonValue(gp: GamepadLike, index: number): number {
  const btn = gp.buttons?.[index] as { pressed?: boolean; value?: number } | undefined;
  if (!btn) return 0;
  if (typeof btn.value === 'number' && Number.isFinite(btn.value)) {
    return clamp(btn.value, 0, 1);
  }
  return btn.pressed ? 1 : 0;
}

function readButtonPressed(gp: GamepadLike, index: number): boolean {
  const btn = gp.buttons?.[index] as { pressed?: boolean; value?: number } | undefined;
  if (!btn) return false;
  if (btn.pressed) return true;
  return typeof btn.value === 'number' && Number.isFinite(btn.value) && btn.value > 0.5;
}

export function createGamepadInput(callbacks?: GamepadCallbacks): GamepadInput {
  const supported = typeof navigator !== 'undefined' && typeof navigator.getGamepads === 'function';
  let settings = loadGamepadSettings();
  let connectedIndices = new Set<number>();
  let activeDeviceName = '';
  let lastConnected = false;
  let lastActive = false;
  let destroyed = false;

  const prevHeld: GamepadButtonsState = { ...ZERO_BUTTONS };
  const tmpLeft = { x: 0, y: 0 };
  const tmpRight = { x: 0, y: 0 };
  const frame: GamepadFrame = {
    connected: false,
    active: false,
    axes: { ...ZERO_AXES },
    held: { ...ZERO_BUTTONS },
    pressed: { ...ZERO_BUTTONS },
  };

  const resetFrameState = () => {
    activeDeviceName = '';
    lastConnected = false;
    lastActive = false;
    Object.assign(frame.axes, ZERO_AXES);
    Object.assign(frame.held, ZERO_BUTTONS);
    Object.assign(frame.pressed, ZERO_BUTTONS);
    Object.assign(prevHeld, ZERO_BUTTONS);
    frame.connected = false;
    frame.active = false;
  };

  const scanInitial = () => {
    if (!supported) return;
    try {
      const list = navigator.getGamepads();
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        const gp = list[i] as unknown as GamepadLike | null;
        if (isStandardGamepad(gp)) {
          connectedIndices.add(i);
          if (!activeDeviceName) activeDeviceName = gp.id;
        }
      }
      lastConnected = connectedIndices.size > 0;
    } catch {
      // Ignore restricted contexts.
    }
  };

  const emitStatus = () => {
    callbacks?.onStatus?.(getStatus());
  };

  const getStatus = (): GamepadStatus => ({
    supported,
    connected: lastConnected,
    deviceName: activeDeviceName,
    active: lastActive,
    axes: { ...frame.axes },
  });

  const onConnect = (ev: Event) => {
    const gp = (ev as unknown as { gamepad?: GamepadLike & { index?: number } }).gamepad;
    if (!gp || !isStandardGamepad(gp)) return;
    const idx = typeof gp.index === 'number' ? gp.index : 0;
    connectedIndices.add(idx);
    activeDeviceName = gp.id;
    lastConnected = true;
    emitStatus();
  };

  const onDisconnect = (ev: Event) => {
    const gp = (ev as unknown as { gamepad?: GamepadLike & { index?: number } }).gamepad;
    const idx = typeof gp?.index === 'number' ? gp.index : -1;
    if (idx < 0 || !connectedIndices.has(idx)) return;
    connectedIndices.delete(idx);
    if (connectedIndices.size === 0) {
      resetFrameState();
    }
    emitStatus();
  };

  scanInitial();

  if (typeof window !== 'undefined') {
    window.addEventListener('gamepadconnected', onConnect);
    window.addEventListener('gamepaddisconnected', onDisconnect);
  }

  return {
    poll(overrideSettings?: Partial<GamepadSettings>): GamepadFrame {
      // Zero idle cost: skip navigator.getGamepads() entirely when no standard gamepad is connected.
      if (destroyed || !supported || connectedIndices.size === 0) {
        return ZERO_GAMEPAD_FRAME;
      }

      const activeCfg = overrideSettings
        ? sanitizeGamepadSettings(overrideSettings, settings)
        : settings;

      let gp: GamepadLike | null = null;
      try {
        const list = navigator.getGamepads();
        if (list) {
          for (const idx of connectedIndices) {
            const candidate = list[idx] as unknown as GamepadLike | null;
            if (isStandardGamepad(candidate)) {
              gp = candidate;
              break;
            }
          }
          if (!gp) {
            for (let i = 0; i < list.length; i++) {
              const candidate = list[i] as unknown as GamepadLike | null;
              if (isStandardGamepad(candidate)) {
                gp = candidate;
                connectedIndices.add(i);
                break;
              }
            }
          }
        }
      } catch {
        return ZERO_GAMEPAD_FRAME;
      }

      if (!gp) {
        if (lastConnected || connectedIndices.size > 0) {
          connectedIndices.clear();
          resetFrameState();
          emitStatus();
        }
        return ZERO_GAMEPAD_FRAME;
      }

      const left = shapeStick2D(gp.axes[0] ?? 0, -(gp.axes[1] ?? 0), activeCfg.deadzone, activeCfg.sensitivity, tmpLeft);
      const rawRy = -(gp.axes[3] ?? 0);
      const right = shapeStick2D(
        gp.axes[2] ?? 0,
        activeCfg.invertY ? -rawRy : rawRy,
        activeCfg.deadzone,
        activeCfg.sensitivity,
        tmpRight,
      );
      const ltRaw = readButtonValue(gp, 6);
      const rtRaw = readButtonValue(gp, 7);
      const lt = ltRaw > 0.05 ? clamp((ltRaw - 0.05) / 0.95, 0, 1) : 0;
      const rt = rtRaw > 0.05 ? clamp((rtRaw - 0.05) / 0.95, 0, 1) : 0;

      frame.axes.lx = left.x;
      frame.axes.ly = left.y;
      frame.axes.rx = right.x;
      frame.axes.ry = right.y;
      frame.axes.lt = lt;
      frame.axes.rt = rt;

      const curA = readButtonPressed(gp, 0);
      const curB = readButtonPressed(gp, 1);
      const curX = readButtonPressed(gp, 2);
      const curY = readButtonPressed(gp, 3);
      const curLb = readButtonPressed(gp, 4);
      const curRb = readButtonPressed(gp, 5);
      const curUp = readButtonPressed(gp, 12);
      const curDown = readButtonPressed(gp, 13);
      const curLeft = readButtonPressed(gp, 14);
      const curRight = readButtonPressed(gp, 15);

      frame.pressed.a = curA && !prevHeld.a;
      frame.pressed.b = curB && !prevHeld.b;
      frame.pressed.x = curX && !prevHeld.x;
      frame.pressed.y = curY && !prevHeld.y;
      frame.pressed.lb = curLb && !prevHeld.lb;
      frame.pressed.rb = curRb && !prevHeld.rb;
      frame.pressed.dpadUp = curUp && !prevHeld.dpadUp;
      frame.pressed.dpadDown = curDown && !prevHeld.dpadDown;
      frame.pressed.dpadLeft = curLeft && !prevHeld.dpadLeft;
      frame.pressed.dpadRight = curRight && !prevHeld.dpadRight;

      frame.held.a = curA;
      frame.held.b = curB;
      frame.held.x = curX;
      frame.held.y = curY;
      frame.held.lb = curLb;
      frame.held.rb = curRb;
      frame.held.dpadUp = curUp;
      frame.held.dpadDown = curDown;
      frame.held.dpadLeft = curLeft;
      frame.held.dpadRight = curRight;

      prevHeld.a = curA;
      prevHeld.b = curB;
      prevHeld.x = curX;
      prevHeld.y = curY;
      prevHeld.lb = curLb;
      prevHeld.rb = curRb;
      prevHeld.dpadUp = curUp;
      prevHeld.dpadDown = curDown;
      prevHeld.dpadLeft = curLeft;
      prevHeld.dpadRight = curRight;

      const isActive =
        Math.abs(left.x) > 0.001 ||
        Math.abs(left.y) > 0.001 ||
        Math.abs(right.x) > 0.001 ||
        Math.abs(right.y) > 0.001 ||
        lt > 0.01 ||
        rt > 0.01 ||
        curA || curB || curX || curY || curLb || curRb || curUp || curDown || curLeft || curRight;

      frame.connected = true;
      frame.active = isActive;

      const nameChanged = activeDeviceName !== gp.id;
      const activeChanged = lastActive !== isActive;
      activeDeviceName = gp.id;
      lastConnected = true;
      lastActive = isActive;
      if (nameChanged || activeChanged) {
        emitStatus();
      }
      return frame;
    },

    getStatus,

    getSettings(): GamepadSettings {
      return { ...settings };
    },

    setSettings(patch: Partial<GamepadSettings>): GamepadSettings {
      settings = sanitizeGamepadSettings(patch, settings);
      saveGamepadSettings(settings);
      emitStatus();
      return { ...settings };
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('gamepadconnected', onConnect);
        window.removeEventListener('gamepaddisconnected', onDisconnect);
      }
      connectedIndices.clear();
      resetFrameState();
    },
  };
}
