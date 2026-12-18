import { row, type Store } from "./store.js";
import type { DirectoryEntry } from "./inventory.js";

// v11 used the random link ID as the input to both endpoint hashes. Adopt it
// once so a discovery on an existing link preserves the Alexa devices. This
// value is neither an access token nor a grant, and grants no permissions.
export async function endpointSeed(store: Store, identity: string, initial: string) {
  const saved = await store.read("identity", identity);
  if (saved) return saved.data.seed;
  const after = row("identity", identity, null, { seed: initial });
  if (await store.commit({ after })) return initial;
  // Concurrent first discoveries must agree, even with separate account links.
  const winner = await store.read("identity", identity);
  if (!winner) throw new Error("Endpoint identity unavailable");
  return winner.data.seed;
}

export async function endpointSeeds(store: Store, link: string, entries: readonly DirectoryEntry[]) {
  const identities = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "Rollladen") continue;
    if (!entry.identity) throw new Error("Missing VELUX home");
    identities.add(entry.identity);
  }
  return new Map(await Promise.all(Array.from(identities, async identity =>
    [identity, await endpointSeed(store, identity, link)] as const)));
}
