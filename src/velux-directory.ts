import type { Device } from "./inventory.js";

export type DirectoryEntry = Omit<Device, "kind"> & (
  { kind: "Gateway"; gatewayId: string } | { kind: Exclude<Device["kind"], "Gateway"> }
);
export type DeviceDirectory = (access: string) => Promise<readonly DirectoryEntry[]>;

// Only a registered provider's read-only API belongs here. Keep the two
// provider-specific operations separate so recorded, synthetic payloads can
// exercise the parser without a network or a token.
export interface DirectoryAdapter {
  read(access: string): Promise<unknown>;
  parse(payload: unknown): readonly DirectoryEntry[];
}

export class DirectoryNotConfigured extends Error {}

// Fill these in once the registered client's API contract is available.
export const veluxAdapter: DirectoryAdapter = {
  async read(_access) {
    throw new DirectoryNotConfigured("Missing authorized directory transport");
  },
  parse(_payload) {
    throw new DirectoryNotConfigured("Missing directory response schema");
  },
};

export function createVeluxDirectory(): DeviceDirectory {
  // TODO: Return directoryFrom(veluxAdapter) after both contract tests pass.
  // Reject setup before a browser is sent to sign in or a grant is obtained.
  throw new DirectoryNotConfigured("VELUX directory unavailable");
}

export function directoryFrom(adapter: DirectoryAdapter): DeviceDirectory {
  return async access => adapter.parse(await adapter.read(access));
}

// Only the display fields cross the browser boundary. IDs stay server-side.
export async function readDirectory(directory: DeviceDirectory, access: string) {
  const entries = await directory(access);
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "Gateway") {
      const id = entry.gatewayId;
      if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new Error("Invalid gateway");
      ids.add(id);
    }
  }
  const label = (value: string) => ids.has(value.trim()) ? "" : value.trim().slice(0, 100);
  const devices: Device[] = entries.map(({ name, kind, room, home }) =>
    ({ name: label(name), kind, room: label(room), home: label(home) }));
  return { devices, gatewayIds: [...ids] };
}
