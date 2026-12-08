/**
 * Zero-dependency WAMP v1 client for 3Dconnexion's local Navigation Library proxy (`3DxNLServer`),
 * shipped with 3DxWare 10 on macOS and Windows.
 */

export const NLPROXY_HOST = '127.51.68.120';
export const NLPROXY_URL = `https://${NLPROXY_HOST}:8181/3dconnexion/nlproxy`;
export const WAMP_SUBPROTOCOL = 'wamp';

const CLIENT_VERSION = '0.8.1';
const HANDSHAKE_TIMEOUT_MS = 8000;

const WELCOME = 0;
const PREFIX = 1;
const CALL = 2;
const CALL_RESULT = 3;
const CALL_ERROR = 4;
const SUBSCRIBE = 5;
const EVENT = 8;

export type NavlibState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface NavlibModel {
  /** Return the requested property, or `undefined` if unsupported. */
  read(property: string): unknown;
  /** Apply a driver write, returning `false` when the property is unsupported. */
  write(property: string, value: unknown): boolean;
}

export interface NavlibCommand {
  id: string;
  label: string;
  description: string;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
}

export interface NavlibTransportDeps {
  fetchImpl?: (input: string, init?: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
  createWebSocket?: (url: string, protocols: string[]) => WebSocketLike;
  selfUri?: string;
  hasFocus?: () => boolean;
}

export interface NavlibClientOptions {
  appName: string;
  model: NavlibModel;
  commands?: readonly NavlibCommand[];
  onState?: (state: NavlibState, error: string | null) => void;
  deps?: NavlibTransportDeps;
}

export interface NavlibClient {
  connect(discoveryTimeoutMs?: number): Promise<boolean>;
  disconnect(): void;
  setFocus(focused: boolean): void;
  sendFrame(timeMs: number): void;
  getState(): NavlibState;
  isConnected(): boolean;
  destroy(): void;
}

/**
 * Returns whether Chrome's Local Network / Loopback permission is already granted so
 * returning users can reconnect to `3DxNLServer` silently without an unexpected browser prompt.
 */
export async function canConnectDriverWithoutPrompt(): Promise<boolean> {
  const nav = (globalThis as { navigator?: { permissions?: { query?: (d: { name: string }) => Promise<{ state: string }> } } }).navigator;
  if (!nav?.permissions?.query) return true;
  for (const name of ['loopback-network', 'local-network-access']) {
    try {
      const status = await nav.permissions.query({ name });
      return status.state === 'granted';
    } catch {
      // Browser does not define this permission name; keep checking.
    }
  }
  return true;
}

export function createNavlibClient(options: NavlibClientOptions): NavlibClient {
  const { appName, model, commands = [], onState, deps } = options;

  let state: NavlibState = 'disconnected';
  let destroyed = false;
  let ws: WebSocketLike | null = null;
  let controllerId: string | number | null = null;
  let frameInFlight = false;
  let connectGeneration = 0;
  let activeAbort: AbortController | null = null;
  let seq = 0;

  const pendingCalls = new Map<string, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

  const defaultFetch: NonNullable<NavlibTransportDeps['fetchImpl']> = (input, init) => fetch(input, init);
  const defaultWsFactory: NonNullable<NavlibTransportDeps['createWebSocket']> = (url, protocols) =>
    new WebSocket(url, protocols) as unknown as WebSocketLike;

  const setState = (next: NavlibState, error: string | null = null) => {
    if (state === next && next !== 'error') return;
    state = next;
    onState?.(next, error);
  };

  const rejectAllCalls = (reason: string) => {
    for (const entry of pendingCalls.values()) {
      entry.reject(new Error(reason));
    }
    pendingCalls.clear();
  };

  const sendRaw = (msg: unknown[]) => {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(msg));
    }
  };

  const call = (proc: string, ...args: unknown[]): Promise<unknown> => {
    const id = `c${++seq}_${Date.now().toString(36)}`;
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) {
        reject(new Error('3DxNLServer WebSocket is not open'));
        return;
      }
      pendingCalls.set(id, { resolve, reject });
      sendRaw([CALL, id, proc, ...args]);
    });
  };

  const updateController = (payload: Record<string, unknown>): Promise<unknown> => {
    if (controllerId === null) return Promise.resolve(null);
    return call('3dx_rpc:update', `3dconnexion:3dcontroller/${controllerId}`, payload);
  };

  const closeSocket = () => {
    const socket = ws;
    ws = null;
    controllerId = null;
    frameInFlight = false;
    rejectAllCalls('3DxNLServer connection closed');
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (socket.readyState <= 1) {
        try {
          socket.close();
        } catch {
          // Ignore close failures on already-torn-down sockets.
        }
      }
    }
  };

  const handleEventCall = (msg: unknown[]) => {
    const inner = msg[2];
    if (!Array.isArray(inner) || inner[0] !== CALL) return;
    const [, rawCallId, rawProc, , rawProperty, value] = inner as [
      unknown,
      unknown,
      unknown,
      unknown,
      unknown,
      unknown,
    ];
    const callId = String(rawCallId ?? '');
    const proc = String(rawProc ?? '');
    const property = String(rawProperty ?? '');

    const fail = (why: string) => sendRaw([CALL_ERROR, callId, `${proc}#generic`, `${property} ${why}`]);

    try {
      if (proc.endsWith('read')) {
        const result = model.read(property);
        if (result === undefined) {
          fail('unsupported property');
        } else {
          sendRaw([CALL_RESULT, callId, result]);
        }
      } else if (proc.endsWith('update')) {
        if (model.write(property, value)) {
          sendRaw([CALL_RESULT, callId, null]);
        } else {
          fail('unsupported property');
        }
      } else {
        sendRaw([CALL_ERROR, callId, `${proc}#generic`, 'unsupported procedure']);
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : 'handler failed');
    }
  };

  const handleMessage = (data: unknown[]) => {
    const msgType = data[0];
    if (msgType === CALL_RESULT || msgType === CALL_ERROR) {
      const id = String(data[1] ?? '');
      const pending = pendingCalls.get(id);
      if (!pending) return;
      pendingCalls.delete(id);
      if (msgType === CALL_RESULT) {
        pending.resolve(data[2]);
      } else {
        pending.reject(new Error(`${String(data[2] ?? 'error')}: ${String(data[3] ?? '')}`.trim()));
      }
      return;
    }
    if (msgType === EVENT) {
      handleEventCall(data);
    }
  };

  const runHandshake = async (): Promise<void> => {
    const selfUri =
      deps?.selfUri ??
      (typeof location !== 'undefined' && location.href ? location.href : 'spacemouse://local');
    const focused =
      deps?.hasFocus?.() ??
      (typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? document.hasFocus() : true);

    sendRaw([PREFIX, '3dx_rpc', `wss://${NLPROXY_HOST}/3dconnexion#`]);
    sendRaw([PREFIX, '3dconnexion', `wss://${NLPROXY_HOST}/3dconnexion`]);
    sendRaw([PREFIX, 'self', selfUri]);

    const mouse = (await call('3dx_rpc:create', '3dconnexion:3dmouse', CLIENT_VERSION)) as
      | { connexion?: string | number }
      | null
      | undefined;
    if (!mouse || mouse.connexion === undefined || mouse.connexion === null) {
      throw new Error('3DxNLServer did not return a mouse connexion handle');
    }

    const ctrl = (await call('3dx_rpc:create', '3dconnexion:3dcontroller', mouse.connexion, {
      version: parseFloat(CLIENT_VERSION),
      name: appName,
      rowMajorOrder: false,
    })) as { instance?: string | number } | null | undefined;
    if (!ctrl || ctrl.instance === undefined || ctrl.instance === null) {
      throw new Error('3DxNLServer did not return a controller instance');
    }

    controllerId = ctrl.instance;
    sendRaw([SUBSCRIBE, `3dconnexion:3dcontroller/${controllerId}`]);
    await updateController({ focus: focused });
    await updateController({ frame: { timingSource: 1 } });

    if (commands.length > 0) {
      await updateController({
        commands: {
          activeSet: 'Default',
          tree: {
            nodes: [
              {
                id: 'Default',
                label: appName,
                type: 0,
                nodes: commands.map((c) => ({
                  id: c.id,
                  label: c.label,
                  description: c.description,
                  type: 2,
                })),
              },
            ],
          },
        },
      });
    }
  };

  const openWebSocket = (url: string, gen: number): Promise<void> => {
    const createWs = deps?.createWebSocket ?? defaultWsFactory;
    return new Promise((resolve, reject) => {
      let socket: WebSocketLike;
      try {
        socket = createWs(url, [WAMP_SUBPROTOCOL]);
      } catch (err) {
        reject(err instanceof Error ? err : new Error('Failed to create 3DxNLServer WebSocket'));
        return;
      }
      ws = socket;
      let ready = false;
      let handshakeStarted = false;

      const timer = setTimeout(() => {
        if (!ready) {
          closeSocket();
          reject(new Error('3DxNLServer handshake timed out'));
        }
      }, HANDSHAKE_TIMEOUT_MS);

      const finish = (err?: Error) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      socket.onmessage = (ev) => {
        if (destroyed || gen !== connectGeneration || ws !== socket) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (!Array.isArray(parsed) || parsed.length === 0) return;
        if (parsed[0] === WELCOME && !handshakeStarted) {
          handshakeStarted = true;
          void runHandshake().then(
            () => {
              if (destroyed || gen !== connectGeneration || ws !== socket) {
                finish(new Error('Superseded during 3DxNLServer handshake'));
                return;
              }
              ready = true;
              finish();
            },
            (err) => {
              closeSocket();
              finish(err instanceof Error ? err : new Error('3DxNLServer handshake failed'));
            },
          );
          return;
        }
        handleMessage(parsed);
      };

      socket.onerror = () => {
        if (!ready) {
          closeSocket();
          finish(
            new Error(
              `Unable to connect to 3DxNLServer WebSocket (${url}). Check 3DxWare or visit ${NLPROXY_URL} once if Chrome flags its local certificate.`,
            ),
          );
        }
      };

      socket.onclose = () => {
        if (!ready) {
          closeSocket();
          finish(new Error('3DxNLServer closed the WebSocket before handshake completed'));
          return;
        }
        if (ws === socket) {
          closeSocket();
          if (!destroyed) setState('disconnected', null);
        }
      };
    });
  };

  return {
    async connect(discoveryTimeoutMs?: number): Promise<boolean> {
      if (destroyed) return false;
      if (state === 'connected') return true;
      if (state === 'connecting') return false;

      const gen = ++connectGeneration;
      setState('connecting', null);

      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const fetchImpl = deps?.fetchImpl ?? defaultFetch;
      const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      activeAbort = abortCtrl;
      if (abortCtrl && discoveryTimeoutMs && discoveryTimeoutMs > 0) {
        abortTimer = setTimeout(() => {
          timedOut = true;
          abortCtrl.abort();
        }, discoveryTimeoutMs);
      }

      let wsPort: number;
      try {
        const res = await fetchImpl(NLPROXY_URL, {
          headers: { Accept: 'application/json' },
          cache: 'no-store',
          signal: abortCtrl?.signal,
        });
        if (!res.ok) {
          throw new Error(`3DxNLServer discovery failed (HTTP})`);
        }
        const data = (await res.json()) as { port?: unknown } | null;
        const parsedPort = Number(data?.port);
        if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
          throw new Error('3DxNLServer returned an invalid WebSocket port');
        }
        wsPort = parsedPort;
      } catch (err) {
        if (abortTimer) clearTimeout(abortTimer);
        activeAbort = null;
        if (destroyed || gen !== connectGeneration) return false;
        const message = timedOut
          ? 'Timed out reaching 3DxWare (3DxNLServer).'
          : err instanceof Error && err.name === 'AbortError'
            ? '3DxWare connection cancelled.'
            : `3DxWare (3DxNLServer) did not answer at ${NLPROXY_URL}. Make sure 3DxWare is running and Local Network Access is allowed.`;
        setState('error', message);
        return false;
      } finally {
        if (abortTimer) clearTimeout(abortTimer);
        if (activeAbort === abortCtrl) activeAbort = null;
      }

      if (destroyed || gen !== connectGeneration) return false;

      try {
        await openWebSocket(`wss://${NLPROXY_HOST}:${wsPort}`, gen);
        if (destroyed || gen !== connectGeneration) {
          closeSocket();
          return false;
        }
        setState('connected', null);
        return true;
      } catch (err) {
        closeSocket();
        if (destroyed || gen !== connectGeneration) return false;
        setState('error', err instanceof Error ? err.message : 'Unable to connect to 3DxNLServer');
        return false;
      }
    },

    disconnect() {
      connectGeneration++;
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      closeSocket();
      if (!destroyed) setState('disconnected', null);
    },

    setFocus(focused: boolean) {
      if (state !== 'connected' || controllerId === null) return;
      void updateController({ focus: focused }).catch(() => {});
    },

    sendFrame(timeMs: number) {
      if (state !== 'connected' || controllerId === null || frameInFlight) return;
      frameInFlight = true;
      void updateController({ frame: { time: timeMs } })
        .catch(() => {})
        .finally(() => {
          frameInFlight = false;
        });
    },

    getState() {
      return state;
    },

    isConnected() {
      return state === 'connected' && ws?.readyState === 1 && controllerId !== null;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      connectGeneration++;
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
      closeSocket();
      state = 'disconnected';
    },
  };
}
