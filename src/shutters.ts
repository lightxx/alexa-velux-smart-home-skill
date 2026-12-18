import { gatewayEndpoints } from "./discovery.js";
import { projectInventory, type DirectoryEntry } from "./inventory.js";
import { hash } from "./store.js";
import { translations, type Language } from "./web/i18n.js";

// Expose device identities only. No position or movement capability is advertised.
export function hostedEndpoints(link: string, entries: readonly DirectoryEntry[], language: Language,
                                reservedNames: string[] = []) {
  const { gatewayIds, devices } = projectInventory(entries);
  const gateways = gatewayEndpoints(link, gatewayIds);
  const fallback = translations[language].text.kinds.Rollladen;
  const clean = (text: string) => text.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const shutters = entries.flatMap((entry, i) => {
    if (entry.kind !== "Rollladen") return [];
    const { name, room } = devices[i]!;
    return [{
      endpointId: "shutter-" + hash(link + "/" + entry.shutterId),
      name: clean(name) || fallback, room: clean(room),
    }];
  });

  // Renames and provider ordering must never change which motor an ID refers to.
  shutters.sort((a, b) => a.endpointId.localeCompare(b.endpointId, "en"));
  const used = new Set([...reservedNames, ...gateways.map(g => g.friendlyName)].map(name => name.toLowerCase()));
  const names = new Map<string, number>();
  for (const { name } of shutters) {
    const key = name.toLowerCase();
    names.set(key, (names.get(key) ?? 0) + 1);
  }
  const endpoints = shutters.map(({ endpointId, name, room }) => {
    const base = room && names.get(name.toLowerCase())! > 1 ? room + " " + name : name;
    let friendlyName = base;
    for (let i = 2; used.has(friendlyName.toLowerCase()); ++i) friendlyName = base + " " + i;
    used.add(friendlyName.toLowerCase());
    return {
      endpointId, friendlyName, manufacturerName: "VELUX", description: "VELUX ACTIVE " + fallback,
      displayCategories: ["EXTERIOR_BLIND"], cookie: {},
      capabilities: [{ type: "AlexaInterface", interface: "Alexa", version: "3" }],
    };
  });
  return [...gateways, ...endpoints];
}
