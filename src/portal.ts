import { Amazon } from "./amazon.js";
import { Broker, InvalidGrant, type LinkedGrant } from "./broker.js";
import { BadRequest, fields, portalCookie, submission } from "./forms.js";
import type { AlexaConfig } from "./http.js";
import { signInPage } from "./pairing-page.js";
import { portalPage, type Notice } from "./portal-page.js";
import { equal, hash, random, row, type Row, type WebsiteFlow } from "./store.js";
import type { Language } from "./web/i18n.js";

type Grant = LinkedGrant & { language: Language };
type Pending = { browser: string; verifier: string; audience: string };
type Dashboard = { token: string; host: string; audience: string; existing: boolean };
const opaque = /^[\w-]{43}$/;
const ttl = 600;
const cookie = (value: string, seconds = ttl) =>
  `__Host-portal=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;
const html = (body: string, session?: string) => new Response(body, {
  headers: { "content-type": "text/html; charset=utf-8", ...(session && { "set-cookie": session }) },
});
const redirect = (location: string, session?: string) => new Response(null, {
  status: 303, headers: { location, ...(session && { "set-cookie": session }) },
});

export class Portal {
  constructor(private config: AlexaConfig, private broker: Broker, private amazon: Amazon) {}

  async handle(language: Language, request: Request, url: URL) {
    const browser = portalCookie(request.headers.get("cookie") ?? "");
    const get = request.method === "GET", post = request.method === "POST";
    if (get && url.pathname === "/" && !url.search) {
      const dashboard = browser && await this.broker.store.read("dashboard", hash(browser));
      return html(portalPage(language, "home", { signedIn: !!dashboard && dashboard.expiresAt > this.broker.now() }));
    }
    if (get && !url.search) {
      if (url.pathname === "/portal/cancelled") return this.notice(language, "cancelled");
      if (url.pathname === "/portal/problem") return this.notice(language, "problem");
    }
    if (get && url.pathname === "/portal/start" && !url.search) return this.start(language);
    if (get && url.pathname === "/portal/leave" && browser) {
      const key = fields(url.searchParams)("state");
      if (url.searchParams.size !== 1 || !opaque.test(key)) throw new BadRequest();
      const id = hash(key);
      const before = await this.broker.read("flow", id);
      const flow = JSON.parse(await this.broker.vault.open("flow", id, before.data.sealed));
      if (!flow.website || !equal(flow.browser, hash(browser)) ||
          !await this.broker.store.commit({ before })) throw new BadRequest();
      return this.cancel();
    }
    if (post && url.pathname === "/portal/manage") {
      const params = await submission(request, url, this.config.origin);
      if (params.size !== 1 || params.get("action") !== "manage") throw new BadRequest();
      const session = random();
      return this.begin(hash(session), session);
    }
    if (get && url.pathname === "/portal/amazon") {
      if (!browser) return this.notice(language, "expired");
      return this.callback(language, browser, url.searchParams);
    }
    if ((get || post) && url.pathname === "/portal/status" && !url.search) {
      if (!browser) return this.notice(language, "expired");
      return this.dashboard(language, browser, post ? await submission(request, url, this.config.origin) : undefined);
    }
    return new Response(null, { status: 404 });
  }

  notice(language: Language, reason: Notice) {
    return html(portalPage(language, reason));
  }

  cancel() { return redirect("/", cookie("", 0)); }

  private async start(language: Language) {
    const state = random(), browser = random(), id = hash(state);
    const flow: WebsiteFlow = { website: true, browser: hash(browser) };
    const sealed = await this.broker.vault.seal("flow", id, JSON.stringify(flow));
    if (!await this.broker.store.commit({ after: row("flow", id, this.broker.now() + ttl, { sealed }) }))
      throw new InvalidGrant();
    return html(signInPage(language, this.config.brand, state, "/portal/leave?state=" + state, undefined, true),
      cookie(browser));
  }

  connect(browserHash: string, review: Row<"consent">, grant: Grant) {
    return this.begin(browserHash, undefined, { review, grant });
  }

  // Management needs Amazon approval only. Only a consumed device review can
  // supply a VELUX grant, and thus authorize skill enablement.
  private async begin(browser: string, session?: string, link?: { review: Row<"consent">; grant: Grant }) {
    const state = random(), id = hash(state), verifier = random();
    const pending: Pending = { browser, verifier, audience: this.amazon.audience };
    const sealed = await this.broker.vault.seal("amazon", id, JSON.stringify(pending));
    const grant = link && await this.broker.vault.seal("consent", id, JSON.stringify(link.grant));
    const expires = Math.min(this.broker.now() + 300, link?.review.expiresAt ?? Infinity);
    const after = row("amazon", id, expires, { sealed, ...(grant && { grant }) });
    if (expires <= this.broker.now() ||
        !await this.broker.store.commit(...(link ? [{ before: link.review }] : []), { after })) throw new InvalidGrant();
    return redirect(this.amazon.authorization(state, verifier), session && cookie(session));
  }

  private async callback(language: Language, browser: string, params: URLSearchParams) {
    const get = fields(params), state = get("state"), code = get("code");
    if (!opaque.test(state) || params.has("code") === params.has("error") ||
        (params.has("code") && (!code || code.length > 2048))) throw new BadRequest();
    const id = hash(state);
    const before = await this.broker.store.read("amazon", id);
    if (!before || before.expiresAt <= this.broker.now()) return this.notice(language, "expired");
    const pending: Pending = JSON.parse(await this.broker.vault.open("amazon", id, before.data.sealed));
    if (!equal(pending.browser, hash(browser)) || pending.audience !== this.amazon.audience) throw new BadRequest();
    // Burn state before network I/O, even on denial. No automatic retries of
    // either code exchange or an operation that might already have succeeded.
    if (!await this.broker.store.commit({ before })) return this.notice(language, "expired");
    if (params.has("error"))
      return redirect(get("error") === "access_denied" ? "/portal/cancelled" : "/portal/problem", cookie("", 0));

    const signal = AbortSignal.timeout(10500);
    try {
      const started = this.broker.now();
      const { token, lifetime } = await this.amazon.exchange(code, pending.verifier, signal);
      if (lifetime <= 15) throw new InvalidGrant();
      const { host, connection } = await this.amazon.locate(token, signal);
      if (before.data.grant && connection.status === "unlinked") {
        const grant: Grant = JSON.parse(await this.broker.vault.open("consent", id, before.data.grant));
        if (before.expiresAt <= this.broker.now() || grant.expires <= this.broker.now() + 30) throw new InvalidGrant();
        await this.enable(host, token, grant, signal);
      }
      const session = random(), key = hash(session), duration = Math.min(ttl, lifetime - 5);
      const data: Dashboard = { token, host, audience: this.amazon.audience,
        existing: !!before.data.grant && connection.status === "linked" };
      const sealed = await this.broker.vault.seal("dashboard", key, JSON.stringify(data));
      if (started + duration <= this.broker.now() ||
          !await this.broker.store.commit({ after: row("dashboard", key, started + duration, { sealed }) }))
        throw new InvalidGrant();
      return redirect("/portal/status", cookie(session, duration));
    } catch {
      return redirect("/portal/problem", cookie("", 0));
    }
  }

  private async enable(host: string, token: string, grant: Grant, signal: AbortSignal) {
    // Separate PKCE pairs for Amazon's authorization code and the skill's code.
    const verifier = random();
    const code = await this.broker.issueCode(this.amazon.callback, hash(verifier), grant);
    const issued = await this.broker.read("code", hash(code));
    try {
      const result = await this.amazon.enable(host, token, code, verifier, signal);
      if (result.status !== "linked") throw new InvalidGrant();
      const { link } = issued.data;
      // Alexa must have redeemed the code at our token endpoint.
      const current = await this.broker.read("link", link);
      const before = await this.broker.store.read("customer", result.customer);
      // The app's token handler is independent. This mapping never grants access
      // and only the website may delete a grant it originally issued.
      const after = row("customer", result.customer, current.expiresAt, { link });
      if (!await this.broker.store.commit(before ? { before, after } : { after })) throw new InvalidGrant();
    } catch (error) {
      // A conditional delete can't undo a redemption that already committed.
      await this.broker.store.commit({ before: issued });
      throw error;
    }
  }

  private async dashboard(language: Language, session: string, form?: URLSearchParams) {
    const id = hash(session);
    const before = await this.broker.store.read("dashboard", id);
    if (!before || before.expiresAt <= this.broker.now()) return this.notice(language, "expired");
    const data: Dashboard = JSON.parse(await this.broker.vault.open("dashboard", id, before.data.sealed));
    if (data.audience !== this.amazon.audience) throw new BadRequest();
    const action = form?.get("action");
    const proof = (operation: string, customer = "") => hash([operation, customer, session].join(":"));
    if (form && (form.size !== 2 || !form.has("proof") || !action || !["end", "review", "disable"].includes(action)))
      throw new BadRequest();
    if (action === "end") {
      if (!equal(form!.get("proof")!, proof("end")) ||
          !await this.broker.store.commit({ before })) throw new BadRequest();
      return this.cancel();
    }
    const signal = AbortSignal.timeout(8500);
    const current = await this.amazon.status(data.host, data.token, signal).catch(() => undefined);
    if (!current) return html(portalPage(language, "problem", { end: proof("end") }));
    if (before.expiresAt <= this.broker.now()) return this.notice(language, "expired");
    const customer = current.status === "linked" ? current.customer : undefined;
    if (action && (!customer || !equal(form!.get("proof")!, proof(action, customer)))) throw new BadRequest();
    if (action === "disable" && customer) {
      if (!await this.broker.store.commit({ before })) throw new InvalidGrant();
      try {
        const mapping = await this.broker.store.read("customer", customer);
        await this.amazon.disable(data.host, data.token, signal);
        if (mapping) await this.forget(customer, mapping.data.link);
        return html(portalPage(language, "disconnected"), cookie("", 0));
      } catch {
        return redirect("/portal/problem", cookie("", 0));
      }
    }
    const confirm = action === "review";
    return html(portalPage(language, confirm ? "confirm" : current.status, {
      existing: data.existing && !!customer && !confirm, end: proof("end"),
      proof: customer && proof(confirm ? "disable" : "review", customer),
    }));
  }

  // Only an exact customer mapping from a successful website link can identify
  // a local grant. Never guess based on a shared house, email or device IDs.
  private async forget(customer: string, linked: string) {
    for (let i = 0; i < 4; i++) {
      const mapping = await this.broker.store.read("customer", customer);
      if (!mapping || mapping.data.link !== linked) return;
      const link = await this.broker.store.read("link", linked);
      if (await this.broker.store.commit({ before: mapping }, ...(link ? [{ before: link }] : []))) return;
    }
    throw new InvalidGrant();
  }
}
