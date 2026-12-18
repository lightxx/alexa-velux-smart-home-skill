import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

export const random = () => randomBytes(32).toString("base64url");
export const hash = (text: string) => createHash("sha256").update(text).digest("base64url");
export const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
export type Clock = () => number;
export const nowSeconds: Clock = () => Math.floor(Date.now() / 1000);

export interface ProviderTokens {
  access: string;
  refresh: string;
  expires: number;
}
export interface PriorLink { link: string; version: string }
export interface Flow {
  state: string;
  redirect: string;
  challenge: string;
  browser: string;
  verifier: string;
}
// Website setup has no incoming Alexa redirect, state or PKCE challenge.
export interface WebsiteFlow { website: true; browser: string }
interface Records {
  invite: PriorLink;
  pairing: { prior: PriorLink; reviewed: boolean; notice: string };
  // Only completed rejections count. The row version identifies the sole active request.
  flow: { sealed: string; attempts?: number; inFlight?: true };
  consent: { flow: string; sealed: string; notice: string; proofHash?: string; sceneTarget?: string; shutterSet?: string };
  amazon: { sealed: string; grant?: string };
  dashboard: { sealed: string };
  customer: { link: string };
  code: { redirect: string; challenge: string; link: string; sealed: string; prior?: PriorLink };
  link: { sealed: string; refreshingUntil?: number };
  simulation: { values: number[] };
  activation: { acceptedAt?: string };
  movement: { command: string; accepted?: { value: number; time: string } };
  motorLock: Record<string, never>;
  // A persistent naming seed, separate from revocable Alexa grants.
  identity: { seed: string };
  access: { link: string };
  refresh: { link: string };
}
export type Kind = keyof Records;
export type Row<K extends Kind = Kind> = {
  pk: string;
  version: string;
  expiresAt: K extends "identity" ? null : number;
  data: Records[K];
};
export function row<K extends Kind>(kind: K, id: string, expiresAt: Row<K>["expiresAt"], data: Records[K]): Row<K> {
  return { pk: kind + "#" + id, expiresAt, version: random(), data };
}

// Each key can appear just once per transaction. A missing before means insert-only.
export type Change = { before: Row; after?: Row } | { before?: never; after: Row };
export interface Store {
  read<K extends Kind>(kind: K, id: string): Promise<Row<K> | undefined>;
  commit(...changes: Change[]): Promise<boolean>;
}
export type Purpose = "flow" | "consent" | "provider" | "amazon" | "dashboard";
export interface Vault {
  seal(purpose: Purpose, id: string, value: string): Promise<string>;
  open(purpose: Purpose, id: string, sealed: string): Promise<string>;
}
