import { InvalidGrant } from "./broker.js";

export type ShutterTarget = { homeId: string; bridgeId: string; motorId: string };
export class ShutterUnavailable extends Error {}

export function percentage(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100;
}

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const clean = (errors: unknown) => errors === undefined || (Array.isArray(errors) && errors.length === 0);

// Match the individual NXO shutter path in pyatmo. Neither request uses
// the gateway scenario API. Never follow a redirect with a provider bearer.
export function createShutterClient(transport: typeof fetch = fetch) {
  async function post(path: "homestatus" | "setstate", access: string, body: URLSearchParams | string, signal: AbortSignal) {
    if (!access || /\s/.test(access)) throw new InvalidGrant();
    signal.throwIfAborted();
    const response = await transport("https://api.netatmo.com/api/" + path, {
      method: "POST", redirect: "error", signal, body, headers: {
        authorization: "Bearer " + access,
        "content-type": typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded",
      },
    });
    if (response.status === 401 || response.status === 403) throw new InvalidGrant();
    if (!response.ok) throw new ShutterUnavailable();
    const result: unknown = await response.json();
    if (!record(result) || result.status !== "ok" || result.error || !clean(result.errors) ||
        (result.body !== undefined && (!record(result.body) || result.body.error || !clean(result.body.errors))))
      throw new ShutterUnavailable();
    if (path === "setstate" && record(result.body) && result.body.home !== undefined) {
      const home = result.body.home;
      if (!record(home) || home.error || !clean(home.errors) || (home.modules !== undefined &&
          (!Array.isArray(home.modules) || home.modules.some(m => !record(m) || m.error || !clean(m.errors)))))
        throw new ShutterUnavailable();
    }
    return result.body;
  }

  return {
    async readHome(access: string, homeId: string, signal: AbortSignal) {
      const body = await post("homestatus", access, new URLSearchParams({ home_id: homeId }), signal);
      const home = body?.home;
      if (!record(home) || home.id !== homeId || !Array.isArray(home.modules) ||
          home.error || !clean(home.errors) || !home.modules.every(record)) throw new ShutterUnavailable();
      const modules = home.modules;
      return (target: ShutterTarget) => {
        const { motorId, bridgeId } = target;
        const motors = modules.filter(m => m.id === motorId);
        const hubs = modules.filter(m => m.id === bridgeId);
        const motor = motors[0], hub = hubs[0];
        if (target.homeId !== homeId || motors.length !== 1 || !motor || hubs.length > 1 ||
            (motor.type !== undefined && motor.type !== "NXO") ||
            (motor.velux_type !== undefined && motor.velux_type !== "shutter") ||
            (motor.bridge !== undefined && motor.bridge !== bridgeId) ||
            (hub?.type !== undefined && hub.type !== "NXG") ||
            [motor, hub].some(m => m && (m.error || !clean(m.errors) || (m.reachable !== undefined && m.reachable !== true))) ||
            !percentage(motor.current_position)) throw new ShutterUnavailable();
        // NXG.locked describes the home's departure mode, not the NXO motor.
        // Never change the home mode. The normal shutter API enforces device policy.
        return { value: motor.current_position, target: motor.target_position,
          busy: !!(hub?.busy || hub?.calibrating || hub?.locking || motor.busy || motor.calibrating),
          locked: motor.locked === true,
          calibrating: !!(hub?.calibrating || hub?.locking || motor.calibrating) };
      };
    },

    async set(access: string, { homeId, bridgeId, motorId }: ShutterTarget, value: number, signal: AbortSignal) {
      // Negative values can mean special commands. Never send them as positions.
      if (!percentage(value) || !homeId || !bridgeId || !motorId || bridgeId === motorId) throw new ShutterUnavailable();
      await post("setstate", access, JSON.stringify({
        home: { id: homeId, modules: [{ id: motorId, bridge: bridgeId, target_position: value }] },
      }), signal);
    },

    async stop(access: string, targets: readonly ShutterTarget[], signal: AbortSignal) {
      // pyatmo ShutterMixin.async_stop uses -1 for a specific NXO. Never expose
      // it as an Alexa percentage or use the gateway's stop_movements: all.
      const homeId = targets[0]?.homeId;
      if (!homeId || targets.some(t => t.homeId !== homeId || !t.motorId || !t.bridgeId || t.motorId === t.bridgeId)
          || new Set(targets.map(t => t.motorId)).size !== targets.length) throw new ShutterUnavailable();
      const modules = targets.map(t => ({ id: t.motorId, bridge: t.bridgeId, target_position: -1 }));
      await post("setstate", access, JSON.stringify({ home: { id: homeId, modules } }), signal);
    },
  };
}

export type ShutterClient = ReturnType<typeof createShutterClient>;
