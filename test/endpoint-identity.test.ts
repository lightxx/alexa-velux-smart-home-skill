import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { endpointSeed, endpointSeeds } from "../src/endpoint-identity.js";
import { parseHomesData, projectInventory } from "../src/inventory.js";
import { hostedEndpoints } from "../src/shutters.js";
import { sceneEndpoints, sceneTarget } from "../src/scenes.js";
import { hash, random } from "../src/store.js";
import { testStore } from "./fixture.js";

const { store, close } = await testStore();
after(close);

const gateway = { type: "NXG", id: "private-gateway" };
const shutter = { type: "NXO", id: "private-motor", velux_type: "shutter", name: "West" };
const home = { id: "private-home", timezone: "Europe/Vienna", modules: [gateway, shutter] };
const parse = (homes: unknown[], user?: object) => parseHomesData({ body: { homes, user } });

test("first discovery adopts the existing v11 IDs and later links keep them", async () => {
  const original = random();
  const entries = parse([home]);
  const target = sceneTarget(entries)!;
  const initial = await endpointSeeds(store, original, entries);
  const later = await endpointSeeds(store, random(), entries);
  assert.deepEqual(later, initial);
  assert.equal(hostedEndpoints(later, entries, "de")[0]!.endpointId, "shutter-" + hash(original + "/" + shutter.id));
  const names = sceneEndpoints(later.get(target.identity)!, target, "en");
  assert.deepEqual(names.map(scene => scene.endpointId), ["wake_up", "bedtime"].map(scenario =>
    "scene-" + hash(JSON.stringify([original, hash(JSON.stringify([home.id, gateway.id])), scenario]))));
  const saved = await store.read("identity", target.identity);
  assert(saved && saved.expiresAt === null);
  assert.doesNotMatch(JSON.stringify(saved), /private-|West|Vienna|token|refresh|consent/);
});

test("simultaneous initial discoveries agree on one durable seed", async () => {
  const id = random();
  const candidates = Array.from({ length: 5 }, () => random());
  const resolved = await Promise.all(candidates.map(seed => endpointSeed(store, id, seed)));
  assert.equal(new Set(resolved).size, 1);
  assert(candidates.includes(resolved[0]!));
  assert.equal(await endpointSeed(store, id, random()), resolved[0]);
});

test("stable home and account scope survives changes to names, ordering, and the other homes", async () => {
  const user = { id: "private-user", email: "private@example.test" };
  const second = { id: "other-home", modules: [{ ...shutter, id: "second-motor" }] };
  const entries = parse([home, second], user);
  const seeds = await endpointSeeds(store, random(), entries);
  assert.equal(seeds.size, 2);
  const changed = parse([{ ...home, name: "New name", modules: [{ ...shutter, name: "New" }, gateway] }],
    { ...user, email: "renamed@example.test" });
  const result = hostedEndpoints(await endpointSeeds(store, random(), changed), changed, "de");
  assert(hostedEndpoints(seeds, entries, "en").some(e => e.endpointId === result[0]!.endpointId));
  assert.doesNotMatch(JSON.stringify([result, projectInventory(entries).devices]), /identity|private-|@|other-home/);
  const byEmail = parse([home], { email: " User@example.test " });
  assert.deepEqual(await endpointSeeds(store, random(), byEmail),
    await endpointSeeds(store, random(), parse([home], { email: "user@EXAMPLE.TEST" })));
  await assert.rejects(endpointSeeds(store, random(), parse([{ ...home, id: "" }])), /Missing VELUX home/);
});
