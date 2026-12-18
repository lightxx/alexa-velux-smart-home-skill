import { Broker, InvalidGrant } from "./broker.js";
import { equal, hash, random, row, type Flow, type ProviderTokens } from "./store.js";
import { https } from "./provider.js";
import { BadRequest, browserCookie, destination, DEVICE_NOTICE, fields, returnToAlexa } from "./forms.js";
import type { HostedConsent } from "./consent.js";
import { languageFor, type Language } from "./web/i18n.js";
export { DEVICE_NOTICE } from "./forms.js";

// The hosted flow collects credentials and uses `signIn`. The private pairing
// flow redeems an invitation and uses `exchange`. A provider supplies one of them.
export type LinkProvider = {
  exchange?: (query: URLSearchParams, state: string, callback: string, verifier: string) => Promise<ProviderTokens>;
  signIn?: (username: string, password: string) => Promise<ProviderTokens>;
  homePage?: (language: Language) => string;
  pairingPage?: (language: Language, state: string) => string;
  review?: (language: Language, state: string, code: string, expiresAt: number, invite?: string) => Promise<string | undefined>;
};

export interface AlexaConfig {
  origin: string;
  brand: string;
  clientId: string;
  clientSecret: string;
  redirects: string[];
}

export const securityHeaders = {
  "cache-control": "no-store",
  "pragma": "no-cache",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=31536000",
};

function fail(error: string, status = 400) {
  return Response.json({ error }, {
    status, headers: status === 401 ? { "www-authenticate": 'Basic realm="account-linking"' } : {},
  });
}

export class Linking {
  readonly callback: string;
  private basic: string;
  private formAction: string;
  constructor(private config: AlexaConfig, private broker: Broker, private provider: LinkProvider,
              private consent?: HostedConsent) {
    // A provider must have exactly one review flow. Missing setup cannot silently
    // turn the provider callback into an Alexa authorization code.
    if (consent ? provider.review || provider.pairingPage : !provider.review || !provider.pairingPage)
      throw new Error("Expected one account review flow");
    if (https(config.origin).origin !== config.origin || !config.brand ||
        !/^[a-zA-Z0-9._~-]+$/.test(config.clientId) || !/^[a-zA-Z0-9._~-]{32,}$/.test(config.clientSecret) ||
        !config.redirects.length) throw new Error("Invalid account linking configuration");
    for (const url of config.redirects) https(url);
    this.callback = config.origin + "/oauth/callback";
    this.basic = "Basic " + Buffer.from(config.clientId + ":" + config.clientSecret).toString("base64");
    // A form on these pages submits to this origin and is then redirected on to Alexa's
    // callback. Browsers enforce form-action across that redirect, so the Alexa origins
    // must be allowed or the return to Alexa after confirm or cancel is blocked.
    this.formAction = "form-action 'self' " + [...new Set(config.redirects.map(r => new URL(r).origin))].join(" ");
  }

  async handle(request: Request) {
    const language = languageFor(request.headers.get("accept-language"));
    let result: Response;
    try {
      const url = new URL(request.url);
      if (url.origin !== this.config.origin || url.search.length > 8192) throw new BadRequest();
      if (request.method === "GET" && url.pathname === "/" && this.provider.homePage) {
        result = new Response(this.provider.homePage(language), { headers: { "content-type": "text/html; charset=utf-8" } });
      } else if (request.method === "GET" && url.pathname === "/oauth/authorize") {
        result = await this.authorize(language, url.searchParams);
      } else if (this.consent && request.method === "POST" && url.pathname === "/oauth/authorize") {
        result = await this.consent.accept(language, request, url);
      } else if (this.consent && request.method === "GET" && url.pathname === "/oauth/unavailable") {
        result = await this.consent.unavailable(language, request, url);
      } else if (this.consent && url.pathname === "/oauth/consent") {
        result = await this.consent.handle(language, request, url);
      } else if (request.method === "GET" && url.pathname === "/oauth/callback") {
        result = await this.finish(language, url.searchParams, request.headers.get("cookie") ?? "");
      } else if (request.method === "POST" && url.pathname === "/oauth/callback" && this.provider.review) {
        if (url.search || request.headers.get("origin") !== this.config.origin ||
            request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
          throw new BadRequest();
        const body = await request.text();
        if (body.length > 256) throw new BadRequest();
        const params = new URLSearchParams(body);
        const get = fields(params);
        if (params.size !== 3 || !params.has("invite") || get("notice") !== DEVICE_NOTICE)
          throw new BadRequest();
        result = await this.finish(language, new URLSearchParams({ state: get("state"), code: "review" }),
          request.headers.get("cookie") ?? "", get("invite"));
      } else if (request.method === "POST" && ["/oauth/token", "/oauth/revoke"].includes(url.pathname)) {
        if (url.search) throw new BadRequest();
        result = await this.post(request, url.pathname);
      } else result = new Response(null, { status: 404 });
    } catch (error) {
      if (error instanceof InvalidGrant) result = fail("invalid_grant");
      else if (error instanceof BadRequest) result = fail("invalid_request");
      else result = fail("temporarily_unavailable", 503);
    }
    for (const [key, value] of Object.entries(securityHeaders)) result.headers.set(key, value);
    if (result.headers.get("content-type")?.startsWith("text/html")) {
      // no-referrer makes browsers send Origin: null on a form POST. Send only the
      // origin, never the OAuth query, while still requiring an exact Origin match.
      // Every form on these pages posts back to this origin, including the sign-in
      // form that carries the VELUX password.
      result.headers.set("content-language", language);
      result.headers.append("vary", "Accept-Language");
      result.headers.set("referrer-policy", "strict-origin");
      result.headers.set("content-security-policy", securityHeaders["content-security-policy"]
        .replace("form-action 'none'", this.formAction));
    }
    return result;
  }

  private async authorize(language: Language, query: URLSearchParams) {
    const get = fields(query);
    const redirect = get("redirect_uri"), state = get("state"), challenge = get("code_challenge");
    if (get("client_id") !== this.config.clientId || !this.config.redirects.includes(redirect) ||
        get("response_type") !== "code" || get("scope") !== "devices" ||
        get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge) ||
        !state || state.length > 1536) throw new BadRequest();

    const upstreamState = random(), browser = random(), verifier = random();
    const id = hash(upstreamState);
    const flow: Flow = { state, redirect, challenge, browser: hash(browser), verifier };
    const sealed = await this.broker.vault.seal("flow", id, JSON.stringify(flow));
    if (!await this.broker.store.commit({ after: row("flow", id, this.broker.now() + 600, { sealed }) }))
      throw new Error("Storage conflict");
    const cancel = destination(this.callback, upstreamState, "error", "access_denied");
    const body = this.consent ? this.consent.landing(language, upstreamState, cancel)
      : this.provider.pairingPage!(language, upstreamState);
    return new Response(body, { headers: {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": "__Host-link=" + browser + "; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax",
    } });
  }

  private async finish(language: Language, query: URLSearchParams, cookie: string, invite?: string) {
    const get = fields(query);
    const state = get("state"), browser = browserCookie(cookie);
    if (!browser || !/^[\w-]{43}$/.test(state) || !!get("error") === !!get("code")) throw new BadRequest();
    const id = hash(state);
    const before = await this.broker.read("flow", id);
    const flow: Flow = JSON.parse(await this.broker.vault.open("flow", id, before.data.sealed));
    if (!equal(flow.browser, hash(browser))) throw new BadRequest();
    // A hosted provider signs in on the setup page, so its callback only carries a
    // cancellation. A callback with a code belongs to the private pairing flow.
    if (this.consent && !get("error")) throw new BadRequest();
    if (!get("error") && this.provider.review) {
      const page = await this.provider.review(language, state, get("code"), before.expiresAt, invite);
      if (page !== undefined) return new Response(page, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (!await this.broker.store.commit({ before })) throw new BadRequest();
    let location = destination(flow.redirect, flow.state, "error", "access_denied");
    if (!get("error")) {
      // Only the private pairing flow redeems a code at the callback. The hosted
      // flow signs in on the setup page, so a code here is never exchanged.
      if (!this.provider.exchange) throw new BadRequest();
      const tokens = await this.provider.exchange(query, state, this.callback, flow.verifier);
      const code = await this.broker.issueCode(flow.redirect, flow.challenge, tokens);
      location = destination(flow.redirect, flow.state, "code", code);
    }
    return returnToAlexa(location);
  }

  private async post(request: Request, path: string) {
    if (!equal(request.headers.get("authorization") ?? "", this.basic)) return fail("invalid_client", 401);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "application/x-www-form-urlencoded") throw new BadRequest();
    const text = await request.text();
    if (text.length > 8192) throw new BadRequest();
    const params = new URLSearchParams(text);
    const get = fields(params);
    if (params.has("client_secret") || params.has("password") ||
        (params.has("client_id") && get("client_id") !== this.config.clientId)) throw new BadRequest();
    if (path === "/oauth/revoke") {
      if (!get("token")) throw new BadRequest();
      await this.broker.revoke(get("token"));
      return new Response(null, { status: 200 });
    }
    if (params.has("scope") && get("scope") !== "devices") return fail("invalid_scope");
    if (get("grant_type") === "authorization_code") {
      return Response.json(await this.broker.redeem(get("code"), get("redirect_uri"), get("code_verifier")));
    }
    if (get("grant_type") === "refresh_token") return Response.json(await this.broker.renew(get("refresh_token")));
    return fail("unsupported_grant_type");
  }
}
