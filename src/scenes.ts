import { randomUUID } from "node:crypto";
import { Broker, InvalidGrant } from "./broker.js";
import type { Directive } from "./discovery.js";
import { endpointSeed, endpointSeeds } from "./endpoint-identity.js";
import { shutterSet } from "./inventory.js";
import { ShutterUnavailable, type ShutterClient, type ShutterTarget } from "./shutter-api.js";
import { releaseMotors, reserveMotors } from "./shutter-control.js";
import { stopPlans } from "./shutter-stops.js";
import { hash, row } from "./store.js";
import type { DeviceDirectory, DirectoryEntry } from "./velux-directory.js";
import { sceneNames, type Language } from "./web/i18n.js";

const controller = "Alexa.SceneController";
const scenarios = ["wake_up", "bedtime"] as const;
type Scenario = typeof scenarios[number];
type Target = { homeId: string; gatewayId: string; timezone: string; fingerprint: string; identity: string };

// The Android app's two shortcuts operate on a gateway. Never guess which
// gateway to use or broadcast a command across a user's homes.
export function sceneTarget(entries: readonly DirectoryEntry[]): Target | undefined {
  const hubs = entries.filter(entry => entry.kind === "Gateway");
  if (hubs.length !== 1 || !entries.some(entry => entry.kind === "Rollladen")) return;
  const { homeId, gatewayId, timezone, identity } = hubs[0]!;
  if (!homeId?.trim() || !gatewayId.trim() || !timezone?.trim() || !identity) return;
  return { homeId, gatewayId, timezone, identity, fingerprint: hash(JSON.stringify([homeId, gatewayId])) };
}

function sceneId(seed: string, fingerprint: string, scenario: Scenario) {
  return "scene-" + hash(JSON.stringify([seed, fingerprint, scenario]));
}

export function sceneEndpoints(seed: string, target: Target, language: Language) {
  return scenarios.map(scenario => ({
    endpointId: sceneId(seed, target.fingerprint, scenario),
    friendlyName: sceneNames[scenario], manufacturerName: "VELUX",
    description: sceneNames[scenario] + (language === "de" ? " – Szene über VELUX ACTIVE" : " scene via VELUX ACTIVE"),
    displayCategories: ["SCENE_TRIGGER"], cookie: {},
    capabilities: [
      { type: "AlexaInterface", interface: controller, version: "3", supportsDeactivation: false },
      { type: "AlexaInterface", interface: "Alexa", version: "3" },
    ],
  }));
}

export type SceneSender = (access: string, target: Target, scenario: Scenario, signal: AbortSignal) => Promise<void>;

export function createSceneSender(appVersion: string, transport: typeof fetch = fetch): SceneSender {
  return async (access, { homeId, gatewayId, timezone }, scenario, signal) => {
    if (!scenarios.includes(scenario) || !appVersion || !access || /\s/.test(access)) throw new Error("Invalid scene");
    const response = await transport("https://app.velux-active.com/syncapi/v1/setstate", {
      method: "POST", redirect: "error", signal,
      headers: { authorization: "Bearer " + access, "content-type": "application/json" },
      body: JSON.stringify({ app_type: "app_velux", app_version: appVersion,
        home: { id: homeId, timezone, modules: [{ id: gatewayId, scenario }] } }),
    });
    console.info("hosted.scene.http", response.status);
    if (response.status === 401 || response.status === 403) throw new InvalidGrant();
    if (!response.ok) throw new Error("Scene unavailable");
    const result = await response.json();
    const clean = (errors: unknown) => errors === undefined || (Array.isArray(errors) && !errors.length);
    if (result?.status !== "ok" || result.error || !clean(result.errors) ||
        (result.body !== undefined && (!result.body || typeof result.body !== "object" || Array.isArray(result.body) ||
          result.body.error || !clean(result.body.errors)))) throw new Error("Scene rejected");
  };
}

export function sceneError({ header, endpoint }: Directive, type: string) {
  return { event: {
    header: { namespace: "Alexa", name: "ErrorResponse", messageId: randomUUID(), payloadVersion: "3",
      correlationToken: header?.correlationToken },
    endpoint: { endpointId: endpoint?.endpointId }, payload: { type, message: "Scene activation failed" },
  } };
}

export async function activate(directive: Directive, broker: Broker, directory: DeviceDirectory, send?: SceneSender,
                               shutters?: ShutterClient) {
  const { header, endpoint, payload } = directive;
  const { endpointId, scope } = endpoint ?? {};
  const fail = (type: string) => sceneError(directive, type);
  if (header?.namespace !== controller || header.name !== "Activate" || header.payloadVersion !== "3" || header.instance !== undefined ||
      typeof header.messageId !== "string" || !header.messageId || typeof header.correlationToken !== "string" ||
      !header.correlationToken || typeof endpointId !== "string" || !endpointId || !payload ||
      typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).length)
    return fail("INVALID_DIRECTIVE");
  if (scope?.type !== "BearerToken" || typeof scope.token !== "string" || !scope.token)
    return fail("INVALID_AUTHORIZATION_CREDENTIAL");
  const { correlationToken, messageId } = header;
  const started = (timestamp: string) => ({
    context: {},
    event: {
      header: { namespace: controller, name: "ActivationStarted", messageId: randomUUID(),
        payloadVersion: "3", correlationToken },
      endpoint: { endpointId },
      payload: { cause: { type: "VOICE_INTERACTION" }, timestamp },
    },
  });
  const deadline = AbortSignal.timeout(6500);
  try {
    return await broker.withAccess(scope.token, async (link, access, _language, approved, motors) => {
      let targets: ShutterTarget[] = [];
      let execute: () => Promise<void>;
      if (shutters && motors && /^stop-[\w-]{43}$/.test(endpointId)) {
        const entries = await directory(access, deadline);
        if (shutterSet(entries) !== motors) return fail("NO_SUCH_ENDPOINT");
        const seeds = await endpointSeeds(broker.store, link, entries);
        const plan = stopPlans(seeds, entries, motors).find(p => p.endpointId === endpointId);
        if (!plan) return fail("NO_SUCH_ENDPOINT");
        targets = plan.targets;
        execute = () => shutters.stop(access, targets, deadline);
      } else {
        if (!send || !approved || !/^scene-[\w-]{43}$/.test(endpointId)) return fail("NO_SUCH_ENDPOINT");
        const target = sceneTarget(await directory(access, deadline));
        if (!target || target.fingerprint !== approved) return fail("NO_SUCH_ENDPOINT");
        const seed = await endpointSeed(broker.store, target.identity, link);
        const scenario = scenarios.find(name => sceneId(seed, approved, name) === endpointId);
        if (!scenario) return fail("NO_SUCH_ENDPOINT");
        execute = () => send(access, target, scenario, deadline);
      }
      // Suppress retries of the same directive, including when a network
      // failure leaves us unsure whether VELUX accepted the command.
      const key = hash(JSON.stringify([link, endpointId, messageId]));
      const pending = row("activation", key, broker.now() + 300, {});
      const locks = targets.length ? await reserveMotors(broker, targets, pending)
        : await broker.store.commit({ after: pending }) ? [] : undefined;
      if (!locks) {
        const previous = await broker.store.read("activation", key);
        if (targets.length && !previous?.data.acceptedAt) return fail("ENDPOINT_BUSY");
        return previous?.data.acceptedAt ? started(previous.data.acceptedAt) : fail("INTERNAL_ERROR");
      }
      try {
        if (targets.length) {
          const position = await shutters!.readHome(access, targets[0]!.homeId, deadline);
          for (const target of targets) {
            const state = position(target);
            // A moving motor can be busy. Never interrupt calibration or a lock transition.
            if (state.locked) return fail("ENDPOINT_UNREACHABLE");
            if (state.calibrating) return fail("ENDPOINT_BUSY");
          }
        }
        await broker.read("link", link);
        await broker.read("access", hash(scope.token!));
        deadline.throwIfAborted();
        if (locks.some(lock => lock.expiresAt <= broker.now())) return fail("ENDPOINT_BUSY");
        await execute();
        console.info(targets.length ? "hosted.stop" : "hosted.scene", "accepted");
        const acceptedAt = new Date().toISOString();
        await broker.store.commit({ before: pending, after: row("activation", key, pending.expiresAt, { acceptedAt }) })
          .catch(() => console.warn("hosted.scene.receipt.failed"));
        return started(acceptedAt);
      } finally {
        if (locks.length) await releaseMotors(broker, locks);
      }
    });
  } catch (error) {
    const type = error instanceof InvalidGrant ? "INVALID_AUTHORIZATION_CREDENTIAL" :
      error instanceof ShutterUnavailable || deadline.aborted ? "ENDPOINT_UNREACHABLE" : "INTERNAL_ERROR";
    console.info("hosted.scene", type);
    return fail(type);
  }
}
