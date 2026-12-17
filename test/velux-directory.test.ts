import { strict as assert } from "node:assert";
import { test } from "node:test";
import { InvalidGrant } from "../src/broker.js";
import { inventory } from "../src/inventory.js";
import {
  createVeluxDirectory, directoryFrom, readDirectory, veluxAdapter,
} from "../src/velux-directory.js";

const hub = { kind: "Gateway", name: "Basis", room: "", home: "", gatewayId: "private-id" } as const;

const homes = [
  { name: "Nord", rooms: [{ id: "r", name: "Küche", module_ids: ["shade"] }], modules: [
    { type: "NXG", id: hub.gatewayId, name: "Basis", metadata: "do-not-export" },
    { type: "NXO", velux_type: "blind", id: "shade", name: "Rollo" },
    { type: "NXS", id: "sensor", name: hub.gatewayId },
    { type: "Other", id: "other", name: "Exclude me" },
  ] },
  { modules: [
    { type: "NXG", id: hub.gatewayId, name: "Duplicate" },
    { type: "NXG", id: "second-hub", name: "second-hub" },
    { type: "NXO", velux_type: "window", id: "window", name: "Fenster" },
  ] },
];

test("the default hosted reader uses the same fixed homesdata request and display model as private pairing", async t => {
  const transport = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://api.netatmo.com/api/homesdata");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert(options.signal instanceof AbortSignal);
    assert.equal(options.body, undefined);
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer synthetic-token");
    return Response.json({ body: { homes } });
  });
  const result = await readDirectory(createVeluxDirectory(), "synthetic-token");
  assert.deepEqual(result, await inventory("synthetic-token"));
  assert.equal(transport.mock.callCount(), 2);
  assert.deepEqual(result.gatewayIds, ["private-id", "second-hub"]);
  assert.deepEqual(result.devices, [
    { kind: "Gateway", name: "Basis", room: "", home: "Nord" },
    { kind: "Rollo", name: "Rollo", room: "Küche", home: "Nord" },
    { kind: "Raumklimasensor", name: "", room: "", home: "Nord" },
    { kind: "Gateway", name: "", room: "", home: "Zuhause 2" },
    { kind: "Dachfenster", name: "Fenster", room: "", home: "Zuhause 2" },
  ]);
});

test("empty or gateway-free homes stay distinct from malformed and partial responses", () => {
  assert.deepEqual(veluxAdapter.parse({ body: { homes: [] } }), []);
  assert.deepEqual(veluxAdapter.parse({ body: { homes: [{}] } }), []);
  const single = veluxAdapter.parse({ body: { homes: [{ modules: [{ id: "w", type: "NXO" }] }] } });
  assert.equal(single[0]?.kind, "Antrieb");
  for (const payload of [null, {}, { error: "denied", body: { homes } }, { body: { homes, errors: [{}] } },
    { body: { homes: [null] } }, { body: { homes: [{ modules: "invalid" }] } },
    { body: { homes: [{ modules: [{ type: "NXG", id: " " }] }] } },
    { body: { homes: [{ rooms: [{ id: "r", module_ids: "not-an-array" }] }] } }])
    assert.throws(() => veluxAdapter.parse(payload));
});

test("rejected grants, unavailable data and timeouts never yield a partial inventory", async () => {
  for (const status of [401, 403, 429, 503]) {
    const directory = createVeluxDirectory(async () => Response.json({ body: { homes } }, { status }));
    await assert.rejects(directory("test"), error =>
      error instanceof Error && (error instanceof InvalidGrant) === (status === 401 || status === 403));
  }
  const offline = createVeluxDirectory(async () => { throw new DOMException("timeout", "TimeoutError"); });
  await assert.rejects(offline("test"), { name: "TimeoutError" });
  await assert.rejects(offline(""), InvalidGrant);
});

test("the parser receives only the directory response, and display rows omit provider fields", async () => {
  const payload = { synthetic: true };
  const directory = directoryFrom({
    async read(access) {
      assert.equal(access, "synthetic-token");
      return payload;
    },
    parse(value) {
      assert.equal(value, payload);
      return [{ ...hub, extra: "private", room: hub.gatewayId },
        { kind: "Rollo", name: "  Rollo  ", room: "Süd", home: hub.gatewayId }];
    },
  });
  assert.deepEqual(await readDirectory(directory, "synthetic-token"), {
    gatewayIds: [hub.gatewayId],
    devices: [{ kind: "Gateway", name: "Basis", room: "", home: "" },
      { kind: "Rollo", name: "Rollo", room: "Süd", home: "" }],
  });
});

test("errors cannot be mistaken for an empty account or an actionable gateway", async () => {
  for (const entries of [[hub, hub], [{ ...hub, gatewayId: "  " }]])
    await assert.rejects(readDirectory(async () => entries, "test"), /Invalid gateway/);
  const directory = directoryFrom({
    async read() { throw new Error("offline"); },
    parse() { assert.fail("transport failed"); },
  });
  await assert.rejects(directory("test"), /offline/);
});
