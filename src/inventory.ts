import { InvalidGrant } from "./broker.js";
import { hash } from "./store.js";

type Module = { type: string; id: string; name?: string; velux_type?: string; room_id?: string; bridge?: unknown };
type Room = { id: string; name?: string; module_ids?: string[] };

export type Device = {
  name: string;
  room: string;
  home: string | number; // Keep unnamed homes as ordinals until the page is localized.
  kind: "Gateway" | "Raumklimasensor" | "Abwesenheitsschalter" | "Dachfenster" |
    "Rollladen" | "Rollo" | "Markise" | "Antrieb" | "VELUX Gerät";
};

export type DirectoryEntry = Omit<Device, "kind"> & (
  { kind: "Gateway"; gatewayId: string; homeId?: string; timezone?: string; identity?: string } |
  { kind: "Rollladen"; shutterId: string; identity?: string; drive?: { homeId: string; bridgeId: string } } |
  { kind: Exclude<Device["kind"], "Gateway" | "Rollladen"> }
);

function kind(module: Module): Device["kind"] {
  switch (module.type) {
    case "NXG": return "Gateway";
    case "NXS": return "Raumklimasensor";
    case "NXD": return "Abwesenheitsschalter";
    case "NXO":
      switch (module.velux_type) {
        case "window": return "Dachfenster";
        case "shutter": return "Rollladen";
        case "blind": return "Rollo";
        case "awning": return "Markise";
        default: return "Antrieb";
      }
    default: return "VELUX Gerät";
  }
}

function label(value: unknown, id?: string) {
  if (typeof value !== "string") return "";
  const name = value.trim().replace(/\s+/gu, " ");
  if (name === id || /^(?:[\da-f]{2}:){5}[\da-f]{2}$|^[\da-f]{16,}$/i.test(name)) return "";
  return Array.from(name).slice(0, 100).join("");
}

export async function readHomesData(access: string, transport: typeof fetch = fetch, deadline?: AbortSignal): Promise<unknown> {
  if (!access.trim() || /\s/.test(access)) throw new InvalidGrant();
  const timeout = AbortSignal.timeout(4000);
  const reply = await transport("https://api.netatmo.com/api/homesdata", {
    method: "POST", headers: { authorization: "Bearer " + access },
    redirect: "error", signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout,
  });
  if (reply.status === 401 || reply.status === 403) throw new InvalidGrant();
  if (!reply.ok) throw new Error("Inventory unavailable");
  return reply.json();
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validRoom(value: unknown): value is Room {
  return record(value) && typeof value.id === "string" &&
    (value.module_ids === undefined || (Array.isArray(value.module_ids) &&
      value.module_ids.every(id => typeof id === "string")));
}

function validModule(value: unknown): value is Module {
  return record(value) && typeof value.id === "string" && !!value.id.trim() &&
    typeof value.type === "string" && !!value.type;
}

// Use only the authenticated homesdata response. Never keep a user name or
// email in the directory. Some VELUX responses identify only the home.
function homeIdentity(user: unknown, home: unknown) {
  if (typeof home !== "string" || !home.trim()) return undefined;
  let account: string | null = null;
  if (record(user)) {
    const id = user.id ?? user._id;
    if (typeof id === "string" && id.trim()) account = "id:" + id;
    else if (typeof user.email === "string" && user.email.trim())
      account = "email:" + user.email.trim().toLowerCase();
  }
  return hash(JSON.stringify(["velux", account, home]));
}

// Both the private test and hosted sign-in use the same homesdata response.
export function parseHomesData(payload: unknown): DirectoryEntry[] {
  if (!record(payload) || payload.error || !record(payload.body) || payload.body.error ||
      !Array.isArray(payload.body.homes)) throw new Error("Invalid inventory");
  const { homes, errors } = payload.body;
  if (errors !== undefined && (!Array.isArray(errors) || errors.length)) throw new Error("Partial inventory");
  const entries: DirectoryEntry[] = [];
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const [i, home] of homes.entries()) {
    if (!record(home)) throw new Error("Invalid home");
    const modules = home.modules === undefined ? [] : home.modules;
    const rooms = home.rooms === undefined ? [] : home.rooms;
    if (!Array.isArray(modules) || !modules.every(validModule) ||
        !Array.isArray(rooms) || !rooms.every(validRoom)) throw new Error("Invalid inventory");
    const homeName = homes.length > 1 ? label(home.name) || (i + 1) : "";
    const identity = homeIdentity(payload.body.user, home.id);
    const gateways = modules.filter(m => m.type === "NXG").map(m => m.id);
    for (const m of modules) {
      if (seen.has(m.id)) { ambiguous.add(m.id); continue; }
      seen.add(m.id);
      if (!/^NX[A-Z]$/.test(m.type)) continue;
      const room = rooms.find(r => m.room_id && r.id === m.room_id) ??
        rooms.find(r => r.module_ids?.includes(m.id));
      const display = { name: label(m.name, m.id), home: homeName, room: label(room?.name, room?.id) };
      const type = kind(m);
      if (type === "Gateway") entries.push({ ...display, kind: type, gatewayId: m.id,
        ...(identity && { identity }),
        ...(homes.length === 1 && typeof home.id === "string" && { homeId: home.id }),
        ...(typeof home.timezone === "string" && { timezone: home.timezone }) });
      else if (type === "Rollladen") {
        // Never substitute a different gateway for an explicit bridge.
        const bridgeId = m.bridge === undefined && gateways.length === 1 ? gateways[0] : m.bridge;
        const drive = identity && typeof home.id === "string" && typeof bridgeId === "string" &&
          gateways.includes(bridgeId) ? { homeId: home.id, bridgeId } : undefined;
        entries.push({ ...display, kind: type, shutterId: m.id, ...(identity && { identity }), ...(drive && { drive }) });
      }
      else entries.push({ ...display, kind: type });
    }
  }
  // Keep the existing discovery deduplication, but a repeated ID is unsafe to actuate.
  for (const entry of entries) if (entry.kind === "Rollladen" && entry.drive &&
    (ambiguous.has(entry.shutterId) || ambiguous.has(entry.drive.bridgeId))) delete entry.drive;
  return entries;
}

// Bind permission to exactly the reviewed motors and their routing. A single
// digest keeps even large homes within the encrypted grant size limit.
export function shutterSet(entries: readonly DirectoryEntry[]) {
  const bindings: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== "Rollladen") continue;
    if (!entry.identity || !entry.drive) return;
    bindings.push(JSON.stringify([entry.identity, entry.drive.homeId, entry.drive.bridgeId, entry.shutterId]));
  }
  if (bindings.length) return hash(JSON.stringify(bindings.sort()));
}

// Keep raw IDs separate from the display model. Never send provider objects to the browser.
export function projectInventory(entries: readonly DirectoryEntry[]) {
  const ids = new Set<string>();
  const gatewayIds: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== "Gateway" && entry.kind !== "Rollladen") continue;
    const id = entry.kind === "Gateway" ? entry.gatewayId : entry.shutterId;
    if (typeof id !== "string" || !id.trim() || ids.has(id))
      throw new Error(entry.kind === "Gateway" ? "Invalid gateway" : "Invalid shutter");
    ids.add(id);
    if (entry.kind === "Gateway") gatewayIds.push(id);
  }
  for (const entry of entries) {
    if (entry.kind === "Gateway" && entry.homeId) ids.add(entry.homeId);
    if (entry.kind === "Rollladen" && entry.drive) ids.add(entry.drive.homeId);
  }
  const display = (value: string) => ids.has(value.trim()) ? "" : label(value);
  const devices: Device[] = entries.map(({ name, kind, room, home }) =>
    ({ name: display(name), kind, room: display(room), home: typeof home === "number" ? home : display(home) }));
  return { devices, gatewayIds };
}

export async function inventory(access: string, transport: typeof fetch = fetch) {
  return projectInventory(parseHomesData(await readHomesData(access, transport)));
}
