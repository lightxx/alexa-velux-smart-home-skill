import { InvalidGrant } from "./broker.js";

type Module = { type: string; id: string; name?: string; velux_type?: string; room_id?: string };
type Room = { id: string; name?: string; module_ids?: string[] };
type Home = { name?: string; modules?: Module[]; rooms?: Room[] };

export type Device = {
  name: string;
  room: string;
  home: string;
  kind: "Gateway" | "Raumklimasensor" | "Abwesenheitsschalter" | "Dachfenster" |
    "Rollladen" | "Rollo" | "Markise" | "Antrieb" | "VELUX Gerät";
};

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

// Keep raw IDs separate from the display model. Never send the homesdata payload to a browser.
export async function inventory(access: string, transport: typeof fetch = fetch) {
  const reply = await transport("https://api.netatmo.com/api/homesdata", {
    method: "POST", headers: { authorization: "Bearer " + access },
    redirect: "error", signal: AbortSignal.timeout(4000),
  });
  if (reply.status === 401) throw new InvalidGrant();
  if (!reply.ok) throw new Error();
  const data = await reply.json() as { error?: unknown; body?: { homes?: Home[]; errors?: unknown[] } };
  if (data.error || data.body?.errors?.length || !Array.isArray(data.body?.homes)) throw new Error();
  const gatewayIds: string[] = [], devices: Device[] = [];
  const seen = new Set<string>();
  for (const [i, home] of data.body.homes.entries()) {
    const homeName = data.body.homes.length > 1 ? label(home.name) || "Zuhause " + (i + 1) : "";
    for (const m of home.modules ?? []) {
      if (typeof m?.id !== "string" || !m.id || !/^NX[A-Z]$/.test(m.type) || seen.has(m.id)) continue;
      seen.add(m.id);
      if (m.type === "NXG") gatewayIds.push(m.id);
      const room = home.rooms?.find(r => m.room_id && r.id === m.room_id) ??
        home.rooms?.find(r => r.module_ids?.includes(m.id));
      devices.push({ name: label(m.name, m.id), kind: kind(m), home: homeName, room: label(room?.name, room?.id) });
    }
  }
  return { gatewayIds, devices };
}
