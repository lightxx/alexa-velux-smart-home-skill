import { parseHomesData, projectInventory, readHomesData, type DirectoryEntry } from "./inventory.js";

export type { DirectoryEntry } from "./inventory.js";
export type DeviceDirectory = (access: string, deadline?: AbortSignal) => Promise<readonly DirectoryEntry[]>;

export interface DirectoryAdapter {
  read(access: string, transport?: typeof fetch, deadline?: AbortSignal): Promise<unknown>;
  parse(payload: unknown): readonly DirectoryEntry[];
}

// Both linking paths read the same inventory with the provider's access token.
export const veluxAdapter: DirectoryAdapter = { read: readHomesData, parse: parseHomesData };

export function createVeluxDirectory(transport?: typeof fetch): DeviceDirectory {
  return directoryFrom(veluxAdapter, transport);
}

export function directoryFrom(adapter: DirectoryAdapter, transport?: typeof fetch): DeviceDirectory {
  return async (access, deadline) => adapter.parse(await adapter.read(access, transport, deadline));
}

export async function readDirectory(directory: DeviceDirectory, access: string) {
  return projectInventory(await directory(access));
}
