import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  createVeluxDirectory, DirectoryNotConfigured, directoryFrom, readDirectory, veluxAdapter,
} from "../src/velux-directory.js";

const hub = { kind: "Gateway", name: "Basis", room: "", home: "", gatewayId: "private-id" } as const;

test("the unconfigured factory prevents a live sign-in", () => {
  assert.throws(createVeluxDirectory, DirectoryNotConfigured);
});

test("transport shell refuses to send any bearer", async () => {
  await assert.rejects(veluxAdapter.read("synthetic-value"), DirectoryNotConfigured);
});

test("parser shell refuses unknown data instead of reporting an empty account", () => {
  assert.throws(() => veluxAdapter.parse({}), DirectoryNotConfigured);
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
