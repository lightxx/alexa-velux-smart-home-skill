import { setTimeout as sleep } from "node:timers/promises";
import { equal, hash, random, row, type Clock, type Kind, type PriorLink, type ProviderTokens, type Row, type Store, type Vault } from "./store.js";
import { Provider, Relink } from "./provider.js";
import type { Language } from "./web/i18n.js";

// Discover directives carry no setup locale. Keep it with the encrypted grant.
export type LinkedGrant = ProviderTokens & { language?: Language; sceneTarget?: string; shutterSet?: string };

export const ACCESS_SECONDS = 3600;
const INACTIVE = 365 * 86400;
const opaque = /^[A-Za-z0-9_-]{43}$/;
export class InvalidGrant extends Error {}
export class TemporarilyUnavailable extends Error {}

export class Broker {
  constructor(
    readonly store: Store, readonly vault: Vault, readonly provider: Pick<Provider, "refresh">, readonly now: Clock,
  ) {}

  async read<K extends Exclude<Kind, "identity">>(kind: K, id: string) {
    const item = await this.store.read(kind, id);
    if (!item || item.expiresAt <= this.now()) throw new InvalidGrant();
    return item;
  }

  async issueCode(redirect: string, challenge: string, tokens: LinkedGrant & { prior?: PriorLink },
                  pending?: Row<"consent">) {
    const code = random();
    const link = random();
    const { prior, ...pair } = tokens;
    const sealed = await this.vault.seal("provider", link, JSON.stringify(pair));
    const after = row("code", hash(code), this.now() + 120, { link, redirect, challenge, sealed,
      ...(prior && { prior }) });
    if (pending) {
      // Exactly one of confirmation and cancellation can consume this review.
      if (pending.expiresAt <= this.now() || !await this.store.commit({ before: pending }, { after }))
        throw new InvalidGrant();
    } else if (!await this.store.commit({ after })) throw new TemporarilyUnavailable();
    return code;
  }

  private access(link: string) {
    const token = random();
    return {
      after: row("access", hash(token), this.now() + ACCESS_SECONDS, { link }),
      reply: { access_token: token, token_type: "Bearer", expires_in: ACCESS_SECONDS, scope: "devices" },
    };
  }

  async redeem(code: string, redirect: string, verifier: string) {
    if (!opaque.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new InvalidGrant();
    const before = await this.read("code", hash(code));
    const { link, sealed, challenge, prior } = before.data;
    if (redirect !== before.data.redirect || !equal(hash(verifier), challenge)) throw new InvalidGrant();
    // Move the existing test grant only on redemption. Cancellation, a stale invitation
    // or a concurrent unlink must never duplicate or resurrect an authorization.
    const previous = prior && await this.read("link", prior.link);
    if (previous && (previous.version !== prior!.version || previous.data.refreshingUntil)) throw new InvalidGrant();
    const refresh = random();
    const { after, reply } = this.access(link);
    const expires = this.now() + INACTIVE;
    const committed = await this.store.commit(
      { before }, { after }, ...(previous ? [{ before: previous }] : []),
      { after: row("refresh", hash(refresh), expires, { link }) },
      { after: row("link", link, expires + ACCESS_SECONDS, { sealed }) },
    );
    if (!committed) throw new InvalidGrant();
    return { ...reply, refresh_token: refresh };
  }

  // Alexa authenticates as a confidential client. Keep its refresh token stable
  // across lost replies. Provider token rotation is handled independently below.
  async renew(refresh: string) {
    if (!opaque.test(refresh)) throw new InvalidGrant();
    for (let attempt = 0; attempt < 4; attempt++) {
      const current = await this.read("refresh", hash(refresh));
      const { link } = current.data;
      const before = await this.read("link", link);
      if (before.data.refreshingUntil) {
        if (before.data.refreshingUntil <= this.now()) throw new InvalidGrant();
        throw new TemporarilyUnavailable();
      }
      const { after, reply } = this.access(link);
      const expires = this.now() + INACTIVE;
      if (await this.store.commit(
        { before: current, after: row("refresh", hash(refresh), expires, { link }) },
        { before, after: row("link", link, expires + ACCESS_SECONDS, before.data) }, { after },
      )) return { ...reply, refresh_token: refresh };
      await sleep(20 * (attempt + 1));
    }
    throw new TemporarilyUnavailable();
  }

  async revoke(token: string) {
    if (!opaque.test(token)) return;
    const ref = await this.store.read("refresh", hash(token)) ?? await this.store.read("access", hash(token));
    if (!ref) return;
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = await this.store.read("link", ref.data.link);
      if (!before) return;
      if (await this.store.commit({ before })) return;
      await sleep(20 * (attempt + 1));
    }
    throw new TemporarilyUnavailable();
  }

  // Internal skill code only. Never return the provider bearer to an HTTP caller.
  async withAccess<T>(token: string,
    use: (link: string, bearer: string, language: Language, sceneTarget?: string, shutterSet?: string) => Promise<T>): Promise<T> {
    if (!opaque.test(token)) throw new InvalidGrant();
    const { data: { link }, expiresAt } = await this.read("access", hash(token));
    for (let attempt = 0; attempt < 40; attempt++) {
      const before = await this.read("link", link);
      if (expiresAt <= this.now()) throw new InvalidGrant();
      if (before.data.refreshingUntil) {
        // An interrupted refresh may already have consumed its single-use token.
        if (before.data.refreshingUntil <= this.now()) {
          if (await this.store.commit({ before })) throw new InvalidGrant();
          continue;
        }
        await sleep(100);
        continue;
      }
      const { sealed } = before.data;
      const current: LinkedGrant = JSON.parse(await this.vault.open("provider", link, sealed));
      const language = current.language ?? "en";
      const { sceneTarget, shutterSet } = current;
      if (current.expires > this.now() + 60) {
        // Decrypt may have raced an unlink or a concurrent refresh.
        if ((await this.read("link", link)).version !== before.version) continue;
        if (expiresAt <= this.now()) throw new InvalidGrant();
        return use(link, current.access, language, sceneTarget, shutterSet);
      }

      const lock = row("link", link, before.expiresAt, { sealed, refreshingUntil: this.now() + 15 });
      if (!await this.store.commit({ before, after: lock })) continue;
      let next: ProviderTokens;
      try {
        next = await this.provider.refresh(current.refresh);
      } catch (error) {
        if (error instanceof Relink) {
          await this.store.commit({ before: lock });
          throw new InvalidGrant();
        }
        await this.store.commit({ before: lock, after: row("link", link, before.expiresAt, { sealed }) });
        throw new TemporarilyUnavailable();
      }
      const encrypted = await this.vault.seal("provider", link, JSON.stringify({ ...next, language, sceneTarget, shutterSet }));
      if (!await this.store.commit({
        before: lock, after: row("link", link, before.expiresAt, { sealed: encrypted }),
      })) throw new InvalidGrant();
      if (expiresAt <= this.now()) throw new InvalidGrant();
      return use(link, next.access, language, sceneTarget, shutterSet);
    }
    throw new TemporarilyUnavailable();
  }
}
