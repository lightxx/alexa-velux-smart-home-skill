import { projectInventory, shutterSet, type DirectoryEntry } from "./inventory.js";
import { hash } from "./store.js";
import { translations, type Language } from "./web/i18n.js";

export const instance = "Blind.Lift";
export const controller = "Alexa.RangeController";
export const shutterId = (seed: string, motor: string) => "shutter-" + hash(seed + "/" + motor);

const properties = (name: string) => ({ supported: [{ name }], retrievable: true, proactivelyReported: false });
const action = (name: string, directive: string, payload: object) => ({
  "@type": "ActionsToDirective", actions: ["Alexa.Actions." + name], directive: { name: directive, payload },
});
const controls = [
  {
    type: "AlexaInterface", interface: controller, instance, version: "3", properties: properties("rangeValue"),
    capabilityResources: { friendlyNames: [{ "@type": "asset", value: { assetId: "Alexa.Setting.Opening" } }] },
    configuration: { supportedRange: { minimumValue: 0, maximumValue: 100, precision: 1 }, unitOfMeasure: "Alexa.Unit.Percent" },
    semantics: {
      actionMappings: [
        action("Open", "SetRangeValue", { rangeValue: 100 }),
        action("Close", "SetRangeValue", { rangeValue: 0 }),
        action("Raise", "AdjustRangeValue", { rangeValueDelta: 10, rangeValueDeltaDefault: false }),
        action("Lower", "AdjustRangeValue", { rangeValueDelta: -10, rangeValueDeltaDefault: false }),
      ],
      stateMappings: [
        { "@type": "StatesToValue", states: ["Alexa.States.Closed"], value: 0 },
        { "@type": "StatesToRange", states: ["Alexa.States.Open"], range: { minimumValue: 1, maximumValue: 100 } },
      ],
    },
  },
  { type: "AlexaInterface", interface: "Alexa.EndpointHealth", version: "3", properties: properties("connectivity") },
];

export function hostedEndpoints(seeds: ReadonlyMap<string, string>, entries: readonly DirectoryEntry[], language: Language,
                                reservedNames: string[] = [], approvedSet?: string) {
  const enabled = approvedSet && approvedSet === shutterSet(entries);
  const { devices } = projectInventory(entries);
  const fallback = translations[language].text.kinds.Rollladen;
  const clean = (text: string) => text.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const shutters = entries.flatMap((entry, i) => {
    if (entry.kind !== "Rollladen") return [];
    const seed = entry.identity && seeds.get(entry.identity);
    if (!seed) throw new Error("Missing shutter identity");
    const { name, room } = devices[i]!;
    return [{
      endpointId: shutterId(seed, entry.shutterId),
      name: clean(name) || fallback, room: clean(room),
    }];
  });

  // Renames and provider ordering must never change which motor an ID refers to.
  shutters.sort((a, b) => a.endpointId.localeCompare(b.endpointId, "en"));
  const used = new Set(reservedNames.map(name => name.toLowerCase()));
  const names = new Map<string, number>();
  for (const { name } of shutters) {
    const key = name.toLowerCase();
    names.set(key, (names.get(key) ?? 0) + 1);
  }
  return shutters.map(({ endpointId, name, room }) => {
    const base = room && names.get(name.toLowerCase())! > 1 ? room + " " + name : name;
    let friendlyName = base;
    for (let i = 2; used.has(friendlyName.toLowerCase()); ++i) friendlyName = base + " " + i;
    used.add(friendlyName.toLowerCase());
    return {
      endpointId, friendlyName, manufacturerName: "VELUX", description: "VELUX ACTIVE " + fallback,
      displayCategories: ["EXTERIOR_BLIND"], cookie: {},
      capabilities: [{ type: "AlexaInterface", interface: "Alexa", version: "3" }, ...(enabled ? controls : [])],
    };
  });
}
