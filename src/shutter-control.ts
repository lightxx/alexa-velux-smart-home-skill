import { randomUUID } from "node:crypto";
import { Broker, InvalidGrant } from "./broker.js";
import type { Directive } from "./discovery.js";
import { endpointSeeds } from "./endpoint-identity.js";
import { shutterSet } from "./inventory.js";
import { controller, instance, shutterId } from "./shutters.js";
import { percentage, ShutterUnavailable, type ShutterClient, type ShutterTarget } from "./shutter-api.js";
import { hash, row, type Row } from "./store.js";
import type { DeviceDirectory } from "./velux-directory.js";

type Command = { kind: "report" } | { kind: "set" | "adjust"; value: number };

function parse({ header, payload }: Directive): Command | undefined {
  if (header?.payloadVersion !== "3" || typeof header.messageId !== "string" || !header.messageId ||
      typeof header.correlationToken !== "string" || !header.correlationToken ||
      !payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const count = Object.keys(payload).length;
  if (header.namespace === "Alexa" && header.name === "ReportState" && header.instance === undefined && !count)
    return { kind: "report" };
  if (header.namespace !== controller || header.instance !== instance) return;
  if (header.name === "SetRangeValue" && count === 1 && typeof payload.rangeValue === "number")
    return { kind: "set", value: payload.rangeValue };
  if (header.name === "AdjustRangeValue" && count === 2 && typeof payload.rangeValueDelta === "number" &&
      typeof payload.rangeValueDeltaDefault === "boolean")
    return { kind: "adjust", value: payload.rangeValueDelta };
}

function event({ header, endpoint }: Directive, name: string) {
  return {
    header: { namespace: "Alexa", name, payloadVersion: "3", messageId: randomUUID(),
      correlationToken: header?.correlationToken },
    endpoint: { endpointId: endpoint?.endpointId },
  };
}

export function shutterError(request: Directive, type: string) {
  return { event: { ...event(request, "ErrorResponse"), payload: { type, message: "Shutter request failed",
    ...(type === "VALUE_OUT_OF_RANGE" && { validRange: { minimumValue: 0, maximumValue: 100 } }),
  } } };
}

function success(request: Directive, name: "Response" | "StateReport", value: number, timeOfSample: string) {
  const sample = { timeOfSample, uncertaintyInMilliseconds: 1000 };
  return {
    context: { properties: [
      { namespace: controller, instance, name: "rangeValue", value, ...sample },
      { namespace: "Alexa.EndpointHealth", name: "connectivity", value: { value: "OK" }, ...sample },
    ] },
    event: { ...event(request, name), payload: {} },
  };
}

// Serialize overlapping read/modify/write requests, including requests from
// different links to the same motor. DynamoDB TTL deletion can lag expiry.
async function reserve(broker: Broker, target: ShutterTarget, pending: Row<"movement">) {
  const key = hash(JSON.stringify([target.homeId, target.motorId]));
  const prior = await broker.store.read("motorLock", key);
  if (prior && prior.expiresAt > broker.now()) return;
  const lock = row("motorLock", key, broker.now() + 10, {});
  if (await broker.store.commit({ after: pending }, prior ? { before: prior, after: lock } : { after: lock })) return lock;
}

export async function controlShutter(request: Directive, broker: Broker, directory: DeviceDirectory, client: ShutterClient) {
  const fail = (type: string) => shutterError(request, type);
  const { endpointId, scope } = request.endpoint ?? {};
  const command = parse(request);
  if (!command || typeof endpointId !== "string" || !endpointId) return fail("INVALID_DIRECTIVE");
  if (scope?.type !== "BearerToken" || typeof scope.token !== "string" || !scope.token)
    return fail("INVALID_AUTHORIZATION_CREDENTIAL");
  if (command.kind !== "report" && !percentage(command.kind === "set" ? command.value : Math.abs(command.value)))
    return fail("VALUE_OUT_OF_RANGE");
  const deadline = AbortSignal.timeout(6500);
  try {
    return await broker.withAccess(scope.token, async (link, access, _language, _scenes, approved) => {
      if (!approved || !/^shutter-[\w-]{43}$/.test(endpointId)) return fail("NO_SUCH_ENDPOINT");
      // Resolve the opaque ID again from this link's current provider inventory.
      // No device identifiers or routing data come from Alexa's endpoint cookie.
      const entries = await directory(access, deadline);
      if (shutterSet(entries) !== approved) return fail("NO_SUCH_ENDPOINT");
      const seeds = await endpointSeeds(broker.store, link, entries);
      let target: ShutterTarget | undefined;
      for (const entry of entries) {
        if (entry.kind !== "Rollladen" || !entry.drive || !entry.identity) continue;
        const seed = seeds.get(entry.identity);
        if (!seed || shutterId(seed, entry.shutterId) !== endpointId) continue;
        if (target) return fail("NO_SUCH_ENDPOINT");
        target = { ...entry.drive, motorId: entry.shutterId };
      }
      if (!target) return fail("NO_SUCH_ENDPOINT");
      if (command.kind === "report") {
        const position = await client.readHome(access, target.homeId, deadline);
        const { value } = position(target);
        await broker.read("link", link);
        return success(request, "StateReport", value, new Date().toISOString());
      }

      // Reserve before reading the current position. A retry of a relative
      // adjustment must never recalculate or repeat it after a lost response.
      const key = hash(JSON.stringify([link, request.header!.messageId]));
      const digest = hash(JSON.stringify([endpointId, command]));
      const pending = row("movement", key, broker.now() + 300, { command: digest });
      const lock = await reserve(broker, target, pending);
      if (!lock) {
        const previous = await broker.store.read("movement", key);
        if (!previous) return fail("ENDPOINT_BUSY");
        if (previous.data.command !== digest) return fail("INVALID_DIRECTIVE");
        const receipt = previous.data.accepted;
        return receipt ? success(request, "Response", receipt.value, receipt.time) : fail("ENDPOINT_BUSY");
      }

      try {
        const position = await client.readHome(access, target.homeId, deadline);
        const current = position(target);
        if (current.locked) return fail("ENDPOINT_UNREACHABLE");
        if (current.busy) return fail("ENDPOINT_BUSY");
        const value = command.kind === "set" ? command.value : Math.max(0, Math.min(100, current.value + command.value));
        // Unlinking while we fetched the inventory or position cancels this write.
        await broker.read("link", link);
        await broker.read("access", hash(scope.token!));
        deadline.throwIfAborted();
        if (lock.expiresAt <= broker.now()) return fail("ENDPOINT_BUSY");
        const unchanged = value === current.value && (current.target === undefined || current.target === value);
        if (!unchanged) await client.set(access, target, value, deadline);
        const time = new Date().toISOString();
        const after = row("movement", key, pending.expiresAt, { command: digest, accepted: { value, time } });
        if (!await broker.store.commit({ before: pending, after }).catch(() => false))
          console.warn("hosted.shutter.receipt.failed");
        console.info("hosted.shutter", unchanged ? "unchanged" : "accepted");
        // This is the acknowledged set point. StateReport always reads the motor.
        return success(request, "Response", value, time);
      } finally {
        await broker.store.commit({ before: lock }).catch(() => console.warn("hosted.shutter.unlock.failed"));
      }
    });
  } catch (error) {
    const type = error instanceof InvalidGrant ? "INVALID_AUTHORIZATION_CREDENTIAL" :
      error instanceof ShutterUnavailable || deadline.aborted ? "ENDPOINT_UNREACHABLE" : "INTERNAL_ERROR";
    console.info("hosted.shutter", type);
    return fail(type);
  }
}
