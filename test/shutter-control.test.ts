import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import type { Directive } from "../src/discovery.js";
import { hostedService } from "../src/lambda.js";
import { parseHomesData, shutterSet } from "../src/inventory.js";
import { createShutterClient } from "../src/shutter-api.js";
import { hash, random } from "../src/store.js";
import { config, fixture, redirect, testStore } from "./fixture.js";

const { store, close } = await testStore();
after(close);

const gateway = { type: "NXG", id: "private-hub" };
const west = { type: "NXO", id: "private-west", velux_type: "shutter", bridge: gateway.id, name: "West" };
const east = { ...west, id: "private-east", name: "East" };
const roof = { ...west, id: "private-roof", velux_type: "window" };
const home = { id: "private-home", modules: [gateway, west, east, roof] };
const parse = (...homes: unknown[]) => parseHomesData({ body: { homes } });

test("motor permission requires one unambiguous route per shutter, independent of order and names", () => {
  const digest = shutterSet(parse(home));
  assert(digest);
  const other = { ...gateway, id: "other-hub" };
  const withoutBridge = { ...west, bridge: undefined };
  const fingerprint = (...modules: unknown[]) => shutterSet(parse({ ...home, modules }));
  assert.equal(digest, fingerprint(east, { ...withoutBridge, name: "New" }, gateway));
  assert.equal(digest, fingerprint(other, east, gateway, west));
  for (const invalid of [[gateway, roof], [gateway, west, west], [gateway, west, { ...roof, id: west.id }],
    [gateway, gateway, east], [gateway, other, withoutBridge], [other, west], [gateway, { ...west, bridge: "" }],
    [west], [gateway, { ...west, velux_type: undefined }]]) assert.equal(fingerprint(...invalid), undefined);
  assert.notEqual(digest, fingerprint(gateway, west));
  assert.notEqual(digest, fingerprint(gateway, west, other, { ...east, bridge: other.id }));
  assert.notEqual(digest, shutterSet(parse({ ...home, id: "different-home" })));
  assert.equal(shutterSet(parse(home, { ...home, id: "different-home" })), undefined);
});

async function linked(approved = true) {
  const { broker, provider, stats } = fixture(store);
  const account = random();
  const directory = (modules: unknown[]) => parseHomesData({ body: { user: { id: account }, homes: [{ ...home, modules }] } });
  const api = {
    modules: [...home.modules] as unknown[],
    reads: 0, writes: [] as unknown[], lookups: 0,
    position: 44, status: undefined as unknown,
    onRead: async () => {}, onWrite: async () => Response.json({ status: "ok", body: { errors: [] } }),
  };
  const transport: typeof fetch = async (target, options) => {
    assert.equal(options?.method, "POST");
    assert.equal(options.redirect, "error");
    assert(options.signal instanceof AbortSignal);
    const headers = new Headers(options.headers);
    assert.equal(headers.get("authorization"), "Bearer " + stats.access);
    if (target === "https://api.netatmo.com/api/homestatus") {
      assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
      assert.equal(String(options.body), "home_id=" + home.id);
      api.reads++;
      await api.onRead();
      return Response.json(api.status ?? { status: "ok", body: { home: { id: home.id, modules: [
        { ...east, current_position: 76 }, gateway, { ...roof, current_position: 5 },
        { ...west, current_position: api.position, target_position: 88, reachable: true },
      ] } } });
    }
    assert.equal(target, "https://api.netatmo.com/api/setstate");
    assert.equal(headers.get("content-type"), "application/json");
    api.writes.push(JSON.parse(String(options.body)));
    return api.onWrite();
  };
  const routes = hostedService(config, broker, provider, async access => {
    assert.equal(access, stats.access);
    api.lookups++;
    return directory(api.modules);
  }, undefined, createShutterClient(transport));
  const verifier = random();
  const code = await broker.issueCode(redirect, hash(verifier), {
    access: stats.access, refresh: stats.refreshValue, expires: stats.time + 1800,
    ...(approved && { shutterSet: shutterSet(directory(api.modules)) }),
  });
  const tokens = await broker.redeem(code, redirect, verifier);
  const scope = { type: "BearerToken", token: tokens.access_token };
  const { event } = await routes.discover({ header: { namespace: "Alexa.Discovery", name: "Discover", payloadVersion: "3" },
    payload: { scope } });
  assert("endpoints" in event.payload);
  const endpoints = event.payload.endpoints;
  assert.equal(endpoints.length, 2);
  assert.doesNotMatch(JSON.stringify(endpoints), /private-|vendor-|bridge|shutterId/);
  const device = endpoints.find(e => e.friendlyName === "West")!;
  const endpoint = { scope, endpointId: device.endpointId };
  const request = (name: string, payload: Directive["payload"] = {}) => ({
    header: { name, ...(name === "ReportState" ? { namespace: "Alexa" } :
      { namespace: "Alexa.RangeController", instance: "Blind.Lift" }),
      messageId: random(), payloadVersion: "3", correlationToken: "test-correlation" },
    payload, endpoint,
  });
  return { api, tokens, stats, device, endpoint, broker, send: routes.control, report: () => request("ReportState"),
    set: (rangeValue: number) => request("SetRangeValue", { rangeValue }),
    adjust: (rangeValueDelta: number) => request("AdjustRangeValue", { rangeValueDelta, rangeValueDeltaDefault: false }) };
}

type Reply = Awaited<ReturnType<Awaited<ReturnType<typeof linked>>["send"]>>;
function check(reply: Reply, name: string, value: number) {
  assert.equal(reply.event.header.name, name);
  assert.equal(reply.event.header.correlationToken, "test-correlation");
  assert.doesNotMatch(JSON.stringify(reply), /private-|vendor-|scope|BearerToken/);
  assert("context" in reply);
  const [range, health] = reply.context.properties;
  assert(range && "instance" in range && range.instance === "Blind.Lift");
  assert.equal(range.namespace, "Alexa.RangeController");
  assert.equal(range.name, "rangeValue");
  assert.equal(range.value, value);
  assert(Number.isFinite(Date.parse(range.timeOfSample)));
  assert.deepEqual(health?.value, { value: "OK" });
}
function error(reply: Reply, type?: string) {
  assert.equal(reply.event.header.name, "ErrorResponse");
  assert(!("context" in reply));
  if (type) assert("type" in reply.event.payload && reply.event.payload.type === type);
  assert.doesNotMatch(JSON.stringify(reply), /private-|vendor-|scope|BearerToken/);
}

test("directive diagnostics contain only the known operation and outcome", async t => {
  const logs = t.mock.method(console, "info", () => {});
  const { send, report } = await linked();
  assert.equal(JSON.parse(String(logs.mock.calls.at(-1)?.arguments[1])).controllable, 2);
  check(await send(report()), "StateReport", 44);
  assert.deepEqual(logs.mock.calls.at(-1)?.arguments, ["hosted.directive", "ReportState", "StateReport"]);
  const invalid = report();
  invalid.header.name = "private-untrusted-input";
  error(await send(invalid), "INVALID_DIRECTIVE");
  assert.deepEqual(logs.mock.calls.at(-1)?.arguments, ["hosted.directive", "unknown", "INVALID_DIRECTIVE"]);
});

test("discovery advertises the blind semantics and ReportState reads the real current position after renewal", async () => {
  const { api, device, stats, send, report } = await linked();
  const [, range, health] = device.capabilities;
  assert(range && "semantics" in range && range.semantics);
  assert.equal(range.instance, "Blind.Lift");
  assert.equal(range.configuration.unitOfMeasure, "Alexa.Unit.Percent");
  assert.deepEqual(range.configuration.supportedRange, { minimumValue: 0, maximumValue: 100, precision: 1 });
  assert.deepEqual(range.properties, { supported: [{ name: "rangeValue" }], retrievable: true, proactivelyReported: false });
  assert.equal(health?.interface, "Alexa.EndpointHealth");
  assert.deepEqual(range.semantics.actionMappings.map(m => [m.actions[0], m.directive.payload]), [
    ["Alexa.Actions.Open", { rangeValue: 100 }], ["Alexa.Actions.Close", { rangeValue: 0 }],
    ["Alexa.Actions.Raise", { rangeValueDelta: 10, rangeValueDeltaDefault: false }],
    ["Alexa.Actions.Lower", { rangeValueDelta: -10, rangeValueDeltaDefault: false }],
  ]);
  stats.time += 1790;
  check(await send(report()), "StateReport", 44);
  assert.equal(stats.refresh, 1);
  api.position = 0;
  check(await send(report()), "StateReport", 0);
  assert.equal(api.reads, 2);
  assert.deepEqual(api.writes, []);
});

test("open, close, percentage and bounded relative movements each address exactly one reviewed motor", async () => {
  const { api, send, set, adjust, report } = await linked();
  api.modules.reverse();
  for (const [request, expected] of [[set(100), 100], [set(0), 0], [set(61), 61], [adjust(10), 54],
    [adjust(-10), 34], [adjust(90), 100], [adjust(-90), 0]] as const) {
    check(await send(request), "Response", expected);
    assert.deepEqual(api.writes.pop(), { home: { id: home.id,
      modules: [{ id: west.id, bridge: gateway.id, target_position: expected }] } });
  }
  // An older target is still pending, even though the current sample is 44.
  check(await send(set(44)), "Response", 44);
  assert.equal(api.writes.length, 1);
  api.writes.pop();
  api.position = 88;
  check(await send(set(88)), "Response", 88);
  api.position = 44;
  check(await send(report()), "StateReport", 44);
  assert.deepEqual(api.writes, []);
});

test("old grants, other accounts, wrong interfaces, invalid values and untrusted endpoints cannot move a motor", async () => {
  const old = await linked(false);
  assert.equal(old.device.capabilities.length, 1);
  error(await old.send(old.set(20)), "NO_SUCH_ENDPOINT");
  error(await old.send(old.report()), "NO_SUCH_ENDPOINT");
  assert.equal(old.api.reads, 0);
  const { api, endpoint, send, set, adjust, report } = await linked();
  const request = set(20);
  for (const bad of [set(-1), set(101), set(1.5), set(NaN), adjust(-101), adjust(0.5)])
    error(await send(bad), "VALUE_OUT_OF_RANGE");
  for (const bad of [
    { ...request, header: { ...request.header, name: "Stop" } },
    { ...request, header: { ...request.header, namespace: "Alexa.PowerController" } },
    { ...request, header: { ...request.header, instance: "Other" } },
    { ...request, header: { ...request.header, messageId: "" } },
    { ...request, payload: { ...request.payload, scenario: "wake_up" } },
    { ...adjust(-10), payload: { rangeValueDelta: -10 } },
    { ...report(), payload: { rangeValue: 0 } },
  ]) error(await send(bad), "INVALID_DIRECTIVE");
  error(await send({ ...request, endpoint: { ...endpoint, scope: { type: "BearerToken", token: random() } } }),
    "INVALID_AUTHORIZATION_CREDENTIAL");
  assert.equal(api.lookups, 1);
  for (const endpointId of [old.endpoint.endpointId, "scene-" + random(), "shutter-" + random()])
    error(await send({ ...request, endpoint: { ...endpoint, endpointId } }), "NO_SUCH_ENDPOINT");
  for (const modules of [[gateway, east, roof], [gateway, east, { ...west, velux_type: "window" }],
    [gateway, east, west, { ...west, id: "new" }], [gateway, east, { ...west, bridge: "wrong" }]]) {
    api.modules = modules;
    error(await send(set(10)), "NO_SUCH_ENDPOINT");
  }
  assert.equal(api.reads, 0);
  assert.deepEqual(api.writes, []);
});

test("offline, ambiguous, busy, malformed and misrouted status responses fail closed", async () => {
  const { api, send, set } = await linked();
  const good = { ...west, current_position: 55 };
  for (const modules of [[], [good, good], [{ ...good, id: east.id }], [{ ...good, bridge: "wrong" }],
    [{ ...good, velux_type: "window" }], [{ ...good, reachable: false }], [good, { ...gateway, reachable: false }],
    [good, { ...gateway, busy: true }], [good, { ...gateway, locking: true }], [{ ...good, locked: true }],
    [{ ...good, busy: true }], [{ ...good, calibrating: true }], [{ ...good, current_position: 101 }],
    [{ ...good, current_position: -1 }], [{ ...good, current_position: "55" }], [{ ...west, target_position: 55 }]]) {
    api.status = { status: "ok", body: { home: { id: home.id, modules } } };
    error(await send(set(23)));
  }
  for (const body of [{ home: { id: "other-home", modules: [good] } },
    { home: { id: home.id, modules: [good] }, errors: [{ code: 6, id: gateway.id }] }]) {
    api.status = { status: "ok", body };
    error(await send(set(10)));
  }
  assert.deepEqual(api.writes, []);
});

test("a home in departure mode leaves the shutter request scoped to the idle motor and never unlocks the gateway", async () => {
  const { api, send, adjust } = await linked();
  api.status = { status: "ok", body: { home: { id: home.id, modules: [
    { ...gateway, locked: true, busy: false, calibrating: false, locking: false },
    { ...west, reachable: true, current_position: 100, target_position: 100 },
  ] } } };
  check(await send(adjust(-20)), "Response", 80);
  assert.deepEqual(api.writes, [{ home: { id: home.id, modules: [
    { id: west.id, bridge: gateway.id, target_position: 80 },
  ] } }]);
});

test("simultaneous and replayed adjustments cannot issue a second write or change the accepted set point", async () => {
  const { api, send, adjust } = await linked();
  let release!: () => void, notify!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { notify = resolve; });
  api.onWrite = async () => { notify(); await hold; return Response.json({ status: "ok" }); };
  const request = adjust(10);
  const first = send(request);
  await started;
  try {
    error(await send(request), "ENDPOINT_BUSY");
    error(await send(adjust(-10)), "ENDPOINT_BUSY");
  } finally { release(); }
  check(await first, "Response", 54);
  api.position = 54;
  check(await send(request), "Response", 54);
  error(await send({ ...request, payload: adjust(-10).payload }), "INVALID_DIRECTIVE");
  assert.equal(api.reads, 1);
  assert.equal(api.writes.length, 1);
});

test("a failed, partial or uncertain setstate is never acknowledged or repeated", async () => {
  const { api, send, set } = await linked();
  for (const response of [
    () => Response.json({ status: "ok" }, { status: 401 }),
    () => Response.json({ status: "ok" }, { status: 500 }),
    () => Response.json({ status: "error", error: { message: "private-error" } }),
    () => Response.json({ status: "ok", body: { errors: [{ message: "private-error" }] } }),
    () => Response.json({ status: "ok", body: null }),
    () => new Response("private-error"), () => { throw new DOMException("private-error", "TimeoutError"); },
  ]) {
    const before = api.writes.length;
    api.onWrite = async () => response();
    const request = set(5);
    error(await send(request));
    error(await send(request));
    assert.equal(api.writes.length, before + 1);
  }
});

test("unlink while reading status cancels movement", async () => {
  const { api, send, set, broker, tokens } = await linked();
  api.onRead = () => broker.revoke(tokens.refresh_token);
  error(await send(set(99)), "INVALID_AUTHORIZATION_CREDENTIAL");
  assert.deepEqual(api.writes, []);
});
