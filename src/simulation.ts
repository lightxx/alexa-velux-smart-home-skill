// One disclosed certification account, isolated at the provider boundary. Normal
// OAuth, consent, discovery, directive parsing, deduplication and revocation apply.
// Only the hosted handler can write simulated positions. No network client is
// used for a simulated grant, including after the account is disabled or rotated.
import { createHmac } from "node:crypto";
import { InvalidGrant } from "./broker.js";
import { parseHomesData } from "./inventory.js";
import { Relink, SignInRejected, type Provider } from "./provider.js";
import type { SceneSender } from "./scenes.js";
import { percentage, type ShutterClient, type ShutterTarget } from "./shutter-api.js";
import { equal, hash, random, row, type Clock, type Store } from "./store.js";
import type { DeviceDirectory } from "./velux-directory.js";

export const reviewEmail = "alexa-review@shutters.example";
const prefix = "simulation:";
export const simulated = (token: string) => token.startsWith(prefix);
const homeId = "simulation-home", bridgeId = "simulation-gateway";
const motors = ["West", "East", "South"];
const initial = [20, 50, 80];
const directory = parseHomesData({ body: { homes: [{ id: homeId, timezone: "Europe/Vienna", modules: [
  { type: "NXG", id: bridgeId, name: "Simulation" },
  ...motors.map(name => ({ type: "NXO", id: "simulation-" + name, name, bridge: bridgeId, velux_type: "shutter" })),
] }] } });

export function simulation(digest: string | undefined, now: Clock, store: Store,
                           upstream: Pick<Provider, "signIn" | "refresh">, inventory: DeviceDirectory) {
  // The verifier is SHA-256 of a machine-generated high-entropy secret, never a user password.
  const key = digest && /^[\w-]{43}$/.test(digest) ? digest : undefined;
  function token(kind: "access" | "refresh", session: string) {
    if (!key) throw new InvalidGrant();
    return prefix + session + ":" + createHmac("sha256", key).update(kind + ":" + session).digest("base64url");
  }
  function verify(value: string, kind: "access" | "refresh" = "access") {
    const session = value.split(":")[1];
    if (!session || !/^[\w-]{43}$/.test(session) || !equal(value, token(kind, session))) throw new InvalidGrant();
    return session;
  }
  function grant(session: string) {
    return { access: token("access", session), refresh: token("refresh", session), expires: now() + 3600 };
  }
  const provider = {
    async signIn(email: string, password: string) {
      const address = email.trim().toLowerCase();
      const matches = !!key && equal(hash(password), key);
      if (address === reviewEmail) {
        if (!matches) throw new SignInRejected();
        return grant(random());
      }
      // Never forward the review password even when the reviewer mistypes their email.
      if (matches || address.endsWith(".example")) throw new SignInRejected();
      return upstream.signIn(email, password);
    },
    async refresh(value: string) {
      if (!simulated(value)) return upstream.refresh(value);
      try { return grant(verify(value, "refresh")); }
      catch { throw new Relink(); }
    },
  };
  const read: DeviceDirectory = async (access, signal) => {
    if (!simulated(access)) return inventory(access, signal);
    verify(access);
    signal?.throwIfAborted();
    return directory;
  };
  function motor(target: ShutterTarget) {
    const index = motors.findIndex(name => target.motorId === "simulation-" + name);
    if (target.homeId !== homeId || target.bridgeId !== bridgeId || index < 0) throw new InvalidGrant();
    return index;
  }
  async function positions(access: string, signal: AbortSignal, update?: (values: number[]) => void) {
    const id = hash(verify(access));
    for (let attempt = 0; attempt < 8; attempt++) {
      signal.throwIfAborted();
      const before = await store.read("simulation", id);
      const values = [...(before && before.expiresAt > now() ? before.data.values : initial)];
      if (values.length !== motors.length || !values.every(percentage)) throw new InvalidGrant();
      if (!update) return values;
      update(values);
      signal.throwIfAborted();
      const after = row("simulation", id, now() + 30 * 86400, { values });
      if (await store.commit(before ? { before, after } : { after })) return values;
    }
    throw new Error("Simulation busy");
  }
  function shutters(real: ShutterClient): ShutterClient {
    return {
      async readHome(access, home, signal) {
        if (!simulated(access)) return real.readHome(access, home, signal);
        if (home !== homeId) throw new InvalidGrant();
        const values = await positions(access, signal);
        return target => {
          const value = values[motor(target)]!;
          return { value, target: value, busy: false, locked: false, calibrating: false };
        };
      },
      async set(access, target, value, signal) {
        if (!simulated(access)) return real.set(access, target, value, signal);
        if (!percentage(value)) throw new InvalidGrant();
        await positions(access, signal, values => { values[motor(target)] = value; });
      },
      async stop(access, targets, signal) {
        if (!simulated(access)) return real.stop(access, targets, signal);
        // Certification motors reach their set points instantly. Stop holds
        // the current position and must never fall through to a real motor.
        if (!targets.length) throw new InvalidGrant();
        targets.forEach(motor);
        await positions(access, signal);
      },
    };
  }
  function scenes(real: SceneSender): SceneSender {
    return async (access, target, scenario, signal) => {
      if (!simulated(access)) return real(access, target, scenario, signal);
      if (target.homeId !== homeId || target.gatewayId !== bridgeId ||
          (scenario !== "wake_up" && scenario !== "bedtime")) throw new InvalidGrant();
      await positions(access, signal, values => values.fill(scenario === "wake_up" ? 100 : 0));
    };
  }
  return { provider, directory: read, shutters, scenes };
}
