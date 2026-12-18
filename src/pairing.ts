// Private development flow. Invitations reference an existing grant, never a password.
import { hash, row, type Store, type Clock, type Vault, type ProviderTokens, type PriorLink } from "./store.js";
import { inventory } from "./inventory.js";
import { codePage, reviewPage, homePage } from "./pairing-page.js";
import { InvalidGrant } from "./broker.js";
import type { Language } from "./web/i18n.js";
import { DEVICE_NOTICE } from "./http.js";

export class DevelopmentPairing {
  readonly homePage = homePage;
  readonly pairingPage = codePage;
  constructor(private store: Store, private vault: Vault, private now: Clock, private read = inventory) {}

  async start() { return "/oauth/callback"; }

  private async tokens(prior: PriorLink) {
    const current = await this.store.read("link", prior.link);
    if (!current || current.version !== prior.version || current.expiresAt <= this.now() ||
        current.data.refreshingUntil) throw new InvalidGrant();
    const pair: ProviderTokens = JSON.parse(await this.vault.open("provider", prior.link, current.data.sealed));
    if (pair.expires <= this.now() + 60) throw new InvalidGrant();
    return { ...pair, prior };
  }

  async review(language: Language, state: string, code: string, expiresAt: number, invite?: string) {
    if (!["review", "confirm"].includes(code)) throw new InvalidGrant();
    const id = hash(state);
    let entry = await this.store.read("pairing", id);
    if (!entry) {
      if (invite === undefined) return codePage(language, state);
      const digits = invite.replaceAll(" ", "");
      const ticket = /^[0-9]{16}$/.test(digits) && await this.store.read("invite", hash(digits));
      if (!ticket || ticket.expiresAt <= this.now()) return codePage(language, state, true);
      const after = row("pairing", id, expiresAt, { prior: ticket.data, reviewed: false, notice: DEVICE_NOTICE });
      if (!await this.store.commit({ before: ticket }, { after })) return codePage(language, state, true);
      entry = after;
    }
    if (entry.expiresAt <= this.now() || entry.data.notice !== DEVICE_NOTICE) throw new InvalidGrant();
    if (code === "confirm" && entry.data.reviewed) return undefined;
    let result;
    try {
      const { access } = await this.tokens(entry.data.prior);
      result = await this.read(access);
    } catch {
      return reviewPage(language, state);
    }
    const { devices, gatewayIds } = result;
    if (entry.expiresAt <= this.now()) throw new InvalidGrant();
    const reviewed = gatewayIds.length > 0;
    if (entry.data.reviewed !== reviewed) {
      const after = row("pairing", id, entry.expiresAt, { ...entry.data, reviewed });
      if (!await this.store.commit({ before: entry, after })) throw new InvalidGrant();
    }
    console.info("dev.review", devices.length, gatewayIds.length);
    return reviewPage(language, state, devices);
  }

  async exchange(query: URLSearchParams, state: string) {
    const before = await this.store.read("pairing", hash(state));
    if (query.get("code") !== "confirm" || !before?.data.reviewed || before.data.notice !== DEVICE_NOTICE ||
        before.expiresAt <= this.now() ||
        !await this.store.commit({ before })) throw new InvalidGrant();
    return this.tokens(before.data.prior);
  }
}
