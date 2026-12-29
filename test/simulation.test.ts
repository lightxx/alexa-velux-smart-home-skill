import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { Broker, InvalidGrant } from "../src/broker.js";
import { parseHomesData, shutterSet } from "../src/inventory.js";
import { hostedService } from "../src/lambda.js";
import { Relink, SignInRejected } from "../src/provider.js";
import { sceneTarget } from "../src/scenes.js";
import { reviewEmail, simulation } from "../src/simulation.js";
import { hash, nowSeconds, random } from "../src/store.js";
import { account, config, fixture, redirect, testStore } from "./fixture.js";
import { EphemeralVault } from "./local.js";

const { store, close } = await testStore();
after(close);
const password = random();
const digest = hash(password);
const signal = new AbortController().signal;
let upstreamCalls = 0;
async function forbidden(): Promise<never> {
  upstreamCalls++;
  throw Error("Real device adapter reached");
}
function setup(key: string | undefined, now = nowSeconds) {
  const adapter = simulation(key, now, store, { signIn: forbidden, refresh: forbidden }, forbidden);
  return { ...adapter, shutter: adapter.shutters({ readHome: forbidden, set: forbidden, stop: forbidden }), scene: adapter.scenes(forbidden) };
}
after(() => assert.equal(upstreamCalls, 0));

test("simulation is opt-in and reserved credentials and stale grants never reach the provider", async () => {
  const active = setup(digest);
  const grant = await active.provider.signIn(reviewEmail.toUpperCase(), password);
  const entries = await active.directory(grant.access);
  const scene = sceneTarget(entries)!;
  const target = { homeId: scene.homeId, bridgeId: scene.gatewayId, motorId: "simulation-West" };
  for (const key of [undefined, "", "invalid", hash(random())]) {
    const off = setup(key);
    await assert.rejects(off.provider.signIn(reviewEmail, password), SignInRejected);
    await assert.rejects(off.provider.refresh(grant.refresh), Relink);
    await assert.rejects(off.directory(grant.access), InvalidGrant);
    await assert.rejects(off.shutter.readHome(grant.access, scene.homeId, signal), InvalidGrant);
    await assert.rejects(off.shutter.set(grant.access, target, 45, signal), InvalidGrant);
    await assert.rejects(off.shutter.stop(grant.access, [target], signal), InvalidGrant);
    await assert.rejects(off.scene(grant.access, scene, "bedtime", signal), InvalidGrant);
  }
  await assert.rejects(active.provider.signIn(reviewEmail, "wrong"), SignInRejected);
  await assert.rejects(active.provider.signIn("typo@shutters.example", "wrong"), SignInRejected);
  await assert.rejects(active.provider.signIn(account.email, password), SignInRejected);
  await assert.rejects(active.directory(grant.access + "x"), InvalidGrant);
  await assert.rejects(active.directory(grant.refresh), InvalidGrant);
  await assert.rejects(active.provider.refresh(grant.access), Relink);
  await assert.rejects(active.shutter.set(grant.access, { ...target, motorId: "foreign" }, 70, signal));
  await assert.rejects(active.shutter.set(grant.access, target, -1, signal));
  await assert.rejects(active.shutter.stop(grant.access, [{ ...target, motorId: "foreign" }], signal), InvalidGrant);
  await assert.rejects(active.scene(grant.access, { ...scene, gatewayId: "foreign" }, "wake_up", signal));
});

test("normal users keep the same sign-in, refresh, inventory, motor and scene adapters", async () => {
  const { provider, stats } = fixture(store);
  const calls: string[] = [];
  const adapter = simulation(digest, nowSeconds, store, provider, async access => {
    assert.equal(access, stats.access);
    calls.push("directory");
    return parseHomesData({ body: { homes: [] } });
  });
  const real = await adapter.provider.signIn(account.email, account.password);
  const renewed = await adapter.provider.refresh(real.refresh);
  assert.equal(renewed.access, stats.access);
  assert.deepEqual(await adapter.directory(renewed.access), []);
  const client = adapter.shutters({
    async readHome(access) {
      assert.equal(access, stats.access);
      calls.push("read");
      return () => ({ value: 32, target: 32, busy: false, locked: false, calibrating: false });
    },
    async set(access) { assert.equal(access, stats.access); calls.push("set"); },
    async stop(access) { assert.equal(access, stats.access); calls.push("stop"); },
  });
  const target = { homeId: "real", bridgeId: "hub", motorId: "shutter" };
  assert.equal((await client.readHome(renewed.access, "real", signal))(target).value, 32);
  await client.set(renewed.access, target, 18, signal);
  await client.stop(renewed.access, [target], signal);
  await adapter.scenes(async access => { assert.equal(access, stats.access); calls.push("scene"); })(
    renewed.access, { homeId: "real", gatewayId: "hub", fingerprint: "", identity: "", timezone: "UTC" }, "wake_up", signal);
  assert.deepEqual(calls, ["directory", "read", "set", "stop", "scene"]);
});

test("positions survive cold starts and renewal, isolate links, serialize writes and expire", async () => {
  let time = nowSeconds();
  const now = () => time;
  const a = setup(digest, now);
  const grant = await a.provider.signIn(reviewEmail, password);
  const other = await a.provider.signIn(reviewEmail, password);
  const scene = sceneTarget(await a.directory(grant.access))!;
  const targets = ["West", "East", "South"].map(name => ({
    homeId: scene.homeId, bridgeId: scene.gatewayId, motorId: "simulation-" + name,
  }));
  async function snapshot(token: string) {
    const read = await setup(digest, now).shutter.readHome(token, scene.homeId, signal);
    return targets.map(target => read(target).value);
  }
  assert.deepEqual(await snapshot(grant.access), [20, 50, 80]);
  await Promise.all(targets.map((target, i) => a.shutter.set(grant.access, target, i + 60, signal)));
  time += 3601;
  const refreshed = await setup(digest, now).provider.refresh(grant.refresh);
  assert.deepEqual(await snapshot(refreshed.access), [60, 61, 62]);
  await a.scene(refreshed.access, scene, "wake_up", signal);
  assert.deepEqual(await snapshot(refreshed.access), [100, 100, 100]);
  await a.scene(refreshed.access, scene, "bedtime", signal);
  assert.deepEqual(await snapshot(refreshed.access), [0, 0, 0]);
  assert.deepEqual(await snapshot(other.access), [20, 50, 80]);
  time += 31 * 86400;
  assert.deepEqual(await snapshot(refreshed.access), [20, 50, 80]);
});

test("simulated grants pass normal discovery, permission checks, renewal and revocation", async () => {
  let time = nowSeconds();
  const now = () => time;
  const a = setup(digest, now);
  const broker = new Broker(store, new EphemeralVault(), a.provider, now);
  const routes = hostedService(config, broker, a.provider, a.directory, a.scene, a.shutter);
  for (const controls of [false, true]) for (const scenes of [false, true]) {
    const grant = await a.provider.signIn(reviewEmail, password);
    const entries = await a.directory(grant.access);
    const verifier = random();
    const code = await broker.issueCode(redirect, hash(verifier), { ...grant,
      shutterSet: controls ? shutterSet(entries) : undefined,
      sceneTarget: scenes ? sceneTarget(entries)!.fingerprint : undefined });
    const first = await broker.redeem(code, redirect, verifier);
    const discover = (token: string) => routes.discover({
      header: { namespace: "Alexa.Discovery", name: "Discover", payloadVersion: "3" },
      payload: { scope: { type: "BearerToken", token } },
    });
    const result = await discover(first.access_token);
    const payload = result.event.payload;
    assert("endpoints" in payload);
    assert.equal(payload.endpoints.length, 3 + (scenes ? 2 : 0) + (controls ? 4 : 0));
    const stops = payload.endpoints.filter(e => e.endpointId.startsWith("stop-"));
    assert.equal(stops.length, controls ? 4 : 0);
    for (const { endpointId } of stops) {
      const reply = await routes.activate({
        header: { namespace: "Alexa.SceneController", name: "Activate", payloadVersion: "3",
          messageId: random(), correlationToken: "test" }, payload: {},
        endpoint: { endpointId, scope: { type: "BearerToken", token: first.access_token } },
      });
      assert.equal(reply.event.header.name, "ActivationStarted");
    }
    assert.equal(payload.endpoints.filter(e => e.capabilities.some(c => c.interface === "Alexa.RangeController")).length, controls ? 3 : 0);
    assert.doesNotMatch(JSON.stringify(payload), /simulation:|shutters.example|simulation-gateway/);
    time += 3601;
    const renewed = await broker.renew(first.refresh_token);
    assert.deepEqual((await discover(renewed.access_token)).event.payload, payload);
    await broker.revoke(renewed.refresh_token);
    assert.equal((await discover(renewed.access_token)).event.header.name, "ErrorResponse");
    await assert.rejects(broker.renew(first.refresh_token), InvalidGrant);
  }
});
