import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Change, Kind, Purpose, Row, Store, Vault } from "../src/store.js";

// Test doubles only. Each test process gets its own unrecoverable key.
export class EphemeralVault implements Vault {
  #key = randomBytes(32);
  async seal(purpose: Purpose, id: string, value: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    cipher.setAAD(Buffer.from(purpose + "/" + id));
    return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }
  async open(purpose: Purpose, id: string, value: string) {
    const bytes = Buffer.from(value, "base64");
    const cipher = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(purpose + "/" + id));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString();
  }
}

export class MemoryStore implements Store {
  rows = new Map<string, Row>();
  async read<K extends Kind>(kind: K, id: string) {
    return structuredClone(this.rows.get(kind + "#" + id)) as Row<K> | undefined;
  }
  async commit(...changes: Change[]) {
    for (const { before, after } of changes) {
      if (this.rows.get((before ?? after!).pk)?.version !== before?.version) return false;
    }
    for (const { before, after } of changes) {
      if (after) this.rows.set(after.pk, structuredClone(after));
      else this.rows.delete(before!.pk);
    }
    return true;
  }
}
