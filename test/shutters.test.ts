import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseHomesData, projectInventory, shutterSet } from "../src/inventory.js";
import { stopEndpoints, stopPlans } from "../src/shutter-stops.js";
import { hostedEndpoints } from "../src/shutters.js";

const gateway = { type: "NXG", id: "private-hub" };
const shutter = (id: string, name: string, room_id = "") =>
  ({ type: "NXO", velux_type: "shutter", id, name, room_id });
const directory = (...modules: unknown[]) => parseHomesData({ body: { homes: [{
  id: "home", modules: [gateway, ...modules],
  rooms: [{ id: "k", name: "Küche" }, { id: "s", name: "Study" }],
}] } });

const seeds = (seed: string) => {
  const hub = directory()[0]!;
  assert(hub.kind === "Gateway" && hub.identity);
  return new Map([[hub.identity, seed]]);
};

test("stop scenes disambiguate names, retain identity across renames and never span homes", () => {
  const entries = directory(shutter("private-a", "West"), shutter("private-b", "Stop West"),
    shutter("private-c", "Shutters"));
  const keys = seeds("link"), grant = shutterSet(entries);
  const plans = stopPlans(keys, entries, grant);
  assert.equal(plans.length, 4);
  const devices = hostedEndpoints(keys, entries, "en", [], grant);
  const stops = stopEndpoints(plans, "en", devices, []);
  const german = stopEndpoints(plans, "de", devices, []);
  assert.equal(new Set([...devices, ...stops].map(d => d.friendlyName.toLowerCase())).size, 7);
  assert(german.some(s => s.friendlyName === "Stopp Rollläden"));
  assert(german.some(s => s.friendlyName === "Stopp West"));
  assert.deepEqual(stops.map(s => s.endpointId), german.map(s => s.endpointId));
  assert.doesNotMatch(JSON.stringify(stops), /private-|target_position|motorId/);
  assert.deepEqual(stopPlans(keys, entries.map(e => ({ ...e, name: "Renamed" })).reverse(), grant), plans);
  const other = parseHomesData({ body: { homes: [
    { id: "another", modules: [{ ...gateway, id: "extra" }, shutter("elsewhere", "Elsewhere")] },
  ] } });
  const hub = other[0]!;
  assert(hub.kind === "Gateway" && hub.identity);
  keys.set(hub.identity, "other");
  const both = [...entries, ...other];
  assert.deepEqual(stopPlans(keys, both, grant), []);
  const separate = stopPlans(keys, both, shutterSet(both));
  assert.equal(separate.length, 4);
  assert(separate.every(plan => plan.targets.length === 1));
});

test("hosted discovery excludes gateways and includes only explicitly typed shutters", () => {
  const entries = directory(shutter("private-a", "Süd-West"), shutter("private-a", "Duplicate"),
    ...["window", "blind", "awning", undefined].map((velux_type, i) =>
      ({ id: "other-" + i, type: "NXO", velux_type, name: "Shutter" })),
    { type: "NXS", velux_type: "shutter", id: "sensor" });
  const result = hostedEndpoints(seeds("link"), entries, "de");
  assert.equal(result.length, 1);
  const cover = result[0]!;
  assert.equal(cover.friendlyName, "Süd West");
  assert.deepEqual(cover.displayCategories, ["EXTERIOR_BLIND"]);
  assert.deepEqual(cover.capabilities.map(c => c.interface), ["Alexa"]);
  assert.match(cover.endpointId, /^shutter-[\w-]{43}$/);
  assert.doesNotMatch(JSON.stringify(result), /private-|other-|sensor|Duplicate|shutterId/);
});

test("duplicate names use rooms and stable numbering independent of provider order", () => {
  const a = shutter("a", "Links", "k"), b = shutter("b", "Links", "s"), c = shutter("c", "Links", "k");
  const result = hostedEndpoints(seeds("link"), directory(a, b, c), "de");
  assert.deepEqual(result, hostedEndpoints(seeds("link"), directory(c, b, a), "de"));
  assert.deepEqual(result.map(e => e.friendlyName).sort(),
    ["Küche Links", "Küche Links 2", "Study Links"]);
  assert.equal(new Set(result.map(e => e.endpointId)).size, 3);
});

test("names and language can change without changing identity, and IDs are scoped to a durable seed", () => {
  const entries = directory(shutter("private-a", "private-hub"), { type: "NXS", id: "s", name: "private-a" });
  assert.doesNotMatch(JSON.stringify(projectInventory(entries).devices), /private-|shutterId/);
  const en = hostedEndpoints(seeds("one"), entries, "en")[0]!;
  const de = hostedEndpoints(seeds("one"), entries, "de")[0]!;
  assert.equal(en.friendlyName, "Roller shutter");
  assert.equal(de.friendlyName, "Rollladen");
  assert.equal(en.endpointId, de.endpointId);
  assert.equal(en.endpointId, hostedEndpoints(seeds("one"), directory(shutter("private-a", "Front")), "en")[0]!.endpointId);
  assert.notEqual(en.endpointId, hostedEndpoints(seeds("two"), entries, "en")[0]!.endpointId);
});
