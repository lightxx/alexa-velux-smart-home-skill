import { strict as assert } from "node:assert";
import { test } from "node:test";
import { activate, createSceneSender, sceneEndpoints, sceneTarget } from "../src/scenes.js";
import { parseHomesData, projectInventory } from "../src/inventory.js";
import { hostedEndpoints } from "../src/shutters.js";
import { random, hash } from "../src/store.js";
import { fixture, redirect } from "./fixture.js";
import { MemoryStore } from "./local.js";

const hub = { type: "NXG", id: "private-hub" };
const shutter = { type: "NXO", velux_type: "shutter", id: "motor", name: "Abendruhe" };
const home = { id: "private-home", timezone: "Europe/Vienna", modules: [hub, shutter] };
const parse = (...homes: unknown[]) => parseHomesData({ body: { homes } });
const entries = parse(home);
const target = sceneTarget(entries)!;

test("scenes require one identified home and gateway, timezone and shutters", () => {
  for (const data of [[], [home, {}], [{ ...home, timezone: "" }], [{ ...home, id: "" }],
    [{ ...home, modules: [hub] }], [{ ...home, modules: [shutter] }],
    [{ ...home, modules: [hub, shutter, { ...hub, id: "second" }] }],
    [{ ...home, modules: [hub, { ...shutter, velux_type: "window" }] }]])
    assert.equal(sceneTarget(parse(...data)), undefined);
  assert(target);
  assert.doesNotMatch(JSON.stringify(projectInventory(entries).devices), /private-|timezone|Vienna/);
});

test("scene names and IDs stay the same across setup languages and take priority over shutter names", () => {
  const english = sceneEndpoints("first", target, "en");
  const german = sceneEndpoints("first", target, "de");
  assert.deepEqual(english.map(e => e.friendlyName), ["Morgenlicht", "Abendruhe"]);
  assert.deepEqual(german.map(e => e.friendlyName), ["Morgenlicht", "Abendruhe"]);
  assert.deepEqual(english.map(e => e.endpointId), german.map(e => e.endpointId));
  assert.match(english[0]!.description, /scene via/);
  assert.match(german[0]!.description, /Szene über/);
  assert.notEqual(english[0]!.endpointId, sceneEndpoints("other", target, "en")[0]!.endpointId);
  const devices = hostedEndpoints(new Map([[target.identity, "first"]]), entries, "en", english.map(e => e.friendlyName));
  assert.equal(devices[0]!.friendlyName, "Abendruhe 2");
});

async function linked(optIn = true) {
  const { broker, stats } = fixture(new MemoryStore());
  const verifier = random();
  const code = await broker.issueCode(redirect, hash(verifier), {
    access: stats.access, refresh: stats.refreshValue, expires: stats.time + 2700,
    ...(optIn && { sceneTarget: target.fingerprint }),
  });
  const { access_token: token } = await broker.redeem(code, redirect, verifier);
  const link = await broker.withAccess(token, async id => id);
  const endpointId = sceneEndpoints(link, target, "en")[0]!.endpointId;
  return { broker, request: {
    header: { namespace: "Alexa.SceneController", name: "Activate", payloadVersion: "3",
      messageId: random(), correlationToken: "test-correlation" },
    endpoint: { endpointId, scope: { type: "BearerToken", token } }, payload: {},
  } };
}

test("no write for legacy links, other links, bad credentials, deactivation or command injection", async () => {
  let sends = 0;
  let reads = 0;
  const send = async () => { sends++; };
  const directory = async () => { reads++; return entries; };
  const old = await linked(false);
  assert.equal((await activate(old.request, old.broker, directory, send)).event.header.name, "ErrorResponse");
  const { request, broker } = await linked();
  const { header, endpoint } = request;
  for (const input of [
    { ...request, header: { ...header, name: "Deactivate" } },
    { ...request, header: { ...header, correlationToken: "" } },
    { ...request, endpoint: { ...endpoint, scope: { type: "BearerToken", token: random() } } },
    { ...request, endpoint: { ...endpoint, endpointId: old.request.endpoint.endpointId } },
    { ...request, endpoint: { ...endpoint, endpointId: "bedtime" } },
    { ...request, payload: { scope: endpoint.scope, scenario: "other" } },
    { ...request, endpoint: { endpointId: endpoint.endpointId }, payload: { scope: endpoint.scope } },
  ]) {
    const reply = await activate(input, broker, directory, send);
    assert.equal(reply.event.header.name, "ErrorResponse");
    assert(!JSON.stringify(reply).includes(endpoint.scope.token));
  }
  assert.equal(reads, 1); // A plausible scene ID needs a fresh identity lookup.
  assert.equal(sends, 0);
  const unlink = async () => { await broker.revoke(endpoint.scope.token); return entries; };
  assert.equal((await activate(request, broker, unlink, send)).event.header.name, "ErrorResponse");
  assert.equal(sends, 0);
});

test("rejection, partial success and uncertain responses never acknowledge or resend a scene", async t => {
  t.mock.method(console, "info", () => {});
  for (const reply of [
    () => Response.json({ status: "ok" }, { status: 401 }),
    () => Response.json({ status: "ok" }, { status: 503 }),
    () => Response.json({ status: "error", error: { message: "private" } }),
    () => Response.json({ status: "ok", body: { errors: [{ message: "private" }] } }),
    () => Response.json({ status: "ok", body: null }),
    () => Response.json({}),
    () => new Response("private"),
    () => { throw new DOMException("private", "TimeoutError"); },
  ]) {
    const { request, broker } = await linked();
    let sends = 0;
    const send = createSceneSender("test", async () => { sends++; return reply(); });
    for (let i = 0; i < 2; i++) {
      const result = await activate(request, broker, async () => entries, send);
      assert.equal(result.event.header.name, "ErrorResponse");
      assert.equal(result.event.header.correlationToken, request.header.correlationToken);
      assert.doesNotMatch(JSON.stringify(result), /private|vendor-/);
    }
    assert.equal(sends, 1);
  }
});
