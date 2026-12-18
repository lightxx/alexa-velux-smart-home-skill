// Explicit, interactive test only. Never loaded by node --test or a Lambda.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Broker, InvalidGrant } from "../src/broker.js";
import { parseHomesData, readHomesData, shutterSet } from "../src/inventory.js";
import { createShutterClient } from "../src/shutter-api.js";
import { endpointSeeds } from "../src/endpoint-identity.js";
import { hostedEndpoints } from "../src/shutters.js";
import { hash, nowSeconds, random, type ProviderTokens } from "../src/store.js";
import { MemoryStore, EphemeralVault } from "./local.js";

async function provider(refresh?: string): Promise<ProviderTokens> {
  const operation = refresh ? "refresh" : process.argv.includes("--positions") ? "positions" : "login";
  const child = spawn(".venv/bin/python", ["-I", "tools/live_provider.py", operation], {
    stdio: ["pipe", "ignore", "ignore", "pipe"], timeout: 520_000,
  });
  const chunks: Buffer[] = [];
  child.stdio[3]!.on("data", (chunk: Buffer) => chunks.push(chunk));
  child.stdin!.on("error", () => {});
  child.stdin!.end(JSON.stringify({ refresh }));
  const [exit] = await once(child, "close");
  const data = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  const status = Number(data.status) || null;
  if (exit || !data.access || !(data.refresh ?? refresh) || !data.expires) {
    console.log({ operation, status, result: "failed or canceled" });
    throw new Error();
  }
  console.log({ operation, status, lifetimeSeconds: data.expires - nowSeconds(),
    refreshPresent: Boolean(data.refresh), ...(refresh ? { refreshRotated: !!data.refresh && data.refresh !== refresh } : {}) });
  return { access: data.access, refresh: data.refresh ?? refresh, expires: data.expires };
}

async function discover(store: MemoryStore, link: string, bearer: string) {
  const result = await fetch("https://api.netatmo.com/api/homesdata", {
    method: "POST", redirect: "error", headers: { Authorization: "Bearer " + bearer },
    signal: AbortSignal.timeout(15000),
  });
  if (!result.ok) throw new Error();
  const data = await result.json();
  const entries = parseHomesData(data);
  const endpoints = hostedEndpoints(await endpointSeeds(store, link, entries), entries, "en");
  const inventoryGateways = entries.filter(e => e.kind === "Gateway").length;
  const gateways = endpoints.filter(e => e.displayCategories.includes("HUB")).length;
  console.log({ discoveryHttp: result.status, homes: data.body.homes.length, inventoryGateways, gateways,
    shutters: endpoints.length, unknownMotors: entries.filter(e => e.kind === "Antrieb").length });
  if (!inventoryGateways || gateways) throw new Error();
  return endpoints.map(e => e.endpointId).sort();
}

async function run() {
  const first = await provider();
  if (process.argv.includes("--positions")) {
    // One status snapshot per home. Never send a setpoint or print any readings.
    const entries = parseHomesData(await readHomesData(first.access));
    const targets = entries.flatMap(entry => entry.kind === "Rollladen" && entry.drive ?
      [{ ...entry.drive, motorId: entry.shutterId }] : []);
    const eligible = !!shutterSet(entries);
    console.log({ shutters: entries.filter(e => e.kind === "Rollladen").length, routable: targets.length, eligible });
    if (!eligible) throw new Error();
    const { readHome } = createShutterClient();
    let positions = 0;
    for (const home of new Set(targets.map(t => t.homeId))) {
      const position = await readHome(first.access, home, AbortSignal.timeout(6000));
      for (const target of targets) if (target.homeId === home) {
        position(target);
        positions++;
      }
    }
    console.log({ positions, movementRequests: 0 });
    return;
  }
  let time = nowSeconds();
  let refreshes = 0;
  const store = new MemoryStore();
  const broker = new Broker(store, new EphemeralVault(), {
    async refresh(old) {
      refreshes++;
      const renewed = await provider(old);
      time = nowSeconds();
      if (renewed.access === first.access) console.log("The provider reissued the same bearer.");
      return renewed;
    },
  }, () => time);
  const verifier = random();
  const redirect = "https://alexa.example.invalid/callback";
  const code = await broker.issueCode(redirect, hash(verifier), first);
  const grant = await broker.redeem(code, redirect, verifier);
  const initial = await broker.withAccess(grant.access_token, discover.bind(null, store));
  // Advance the broker clock only. The provider performs a real, early refresh.
  time = first.expires - 30;
  const second = await broker.renew(grant.refresh_token);
  const after = await broker.withAccess(second.access_token, discover.bind(null, store));
  if (refreshes !== 1 || JSON.stringify(initial) !== JSON.stringify(after)) throw new Error();
  await broker.revoke(second.refresh_token);
  try {
    await broker.withAccess(second.access_token, async () => {});
    throw new Error();
  } catch (error) {
    if (!(error instanceof InvalidGrant)) throw error;
  }
  console.log("Same shutter IDs and no gateway endpoint after refresh. Local unlink blocked further access.");
}
run().catch(() => { console.error("Live check incomplete. No raw error or token logged."); process.exitCode = 1; });
