import { shutterSet, type DirectoryEntry } from "./inventory.js";
import type { ShutterTarget } from "./shutter-api.js";
import { shutterId } from "./shutters.js";
import { hash } from "./store.js";
import type { Language } from "./web/i18n.js";

// Rebuild the same plan at discovery and activation. No motor or group
// membership supplied by Alexa is trusted. Names never enter an identifier.
export function stopPlans(seeds: ReadonlyMap<string, string>, entries: readonly DirectoryEntry[], approved?: string) {
  if (!approved || shutterSet(entries) !== approved) return [];
  const motors: { id: string; target: ShutterTarget }[] = [];
  for (const entry of entries) {
    if (entry.kind !== "Rollladen") continue;
    const seed = entry.identity && seeds.get(entry.identity);
    if (!seed || !entry.drive) return [];
    motors.push({ id: shutterId(seed, entry.shutterId), target: { ...entry.drive, motorId: entry.shutterId } });
  }
  motors.sort((a, b) => a.id.localeCompare(b.id, "en"));
  const plans = motors.map(({ id, target }) => ({
    endpointId: "stop-" + hash("single/" + id), shutter: id, targets: [target],
  }));
  // One home per request. A DynamoDB transaction reserves one lock per
  // motor and one receipt. Never silently truncate a large group.
  if (motors.length > 1 && motors.length <= 99 && new Set(motors.map(m => m.target.homeId)).size === 1) {
    plans.push({ endpointId: "stop-" + hash(JSON.stringify(["group", approved, motors.map(m => m.id)])),
      shutter: "", targets: motors.map(m => m.target) });
  }
  return plans;
}

export function stopEndpoints(plans: ReturnType<typeof stopPlans>, language: Language,
                              devices: { endpointId: string; friendlyName: string }[], reserved: string[]) {
  const names = new Map(devices.map(d => [d.endpointId, d.friendlyName]));
  const used = new Set([...names.values(), ...reserved].map(s => s.toLowerCase()));
  const de = language === "de";
  // Allocate the group name first in case a motor is itself called "Shutters".
  return plans.slice().reverse().map(({ endpointId, shutter }) => {
    const base = shutter ? (de ? "Stopp " : "Stop ") + names.get(shutter)!
      : (de ? "Stopp Rollläden" : "Stop shutters");
    let friendlyName = base;
    for (let i = 2; used.has(friendlyName.toLowerCase()); ++i) friendlyName = base + " " + i;
    used.add(friendlyName.toLowerCase());
    return {
      endpointId, friendlyName, manufacturerName: "VELUX",
      description: de ? "Rollladenbewegung stoppen" : "Stop roller shutter movement",
      displayCategories: ["SCENE_TRIGGER"], cookie: {},
      capabilities: [
        { type: "AlexaInterface", interface: "Alexa.SceneController", version: "3", supportsDeactivation: false },
        { type: "AlexaInterface", interface: "Alexa", version: "3" },
      ],
    };
  });
}
