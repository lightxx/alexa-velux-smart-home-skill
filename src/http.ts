import { Broker, InvalidGrant } from "./broker.js";
import { equal, hash, random, row, type Flow } from "./store.js";
import { https, type Provider } from "./provider.js";

// Change this value when the scope or wording of the device notice changes.
export const DEVICE_NOTICE = "device-list-v1";

export type LinkProvider = Pick<Provider, "start" | "exchange"> & {
  homePage?: () => string;
  pairingPage?: (state: string) => string;
  review?: (state: string, code: string, expiresAt: number, invite?: string) => Promise<string | undefined>;
};

export interface AlexaConfig {
  origin: string;
  brand: string;
  clientId: string;
  clientSecret: string;
  redirects: string[];
}

const securityHeaders = {
  "cache-control": "no-store",
  "pragma": "no-cache",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "strict-transport-security": "max-age=31536000",
};

export const escape = (v: string) => v.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
  .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function landing(brand: string, url: string, cancel: string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect your VELUX account</title>
  <style>
  body{margin:0;background:#f4f6f7;color:#10243b;font:17px/1.5 system-ui,sans-serif}
  main{box-sizing:border-box;max-width:29rem;margin:6vh auto;padding:2rem}
  header{font-weight:700;color:#12695d}h1{font-size:2rem;line-height:1.15;letter-spacing:-.04em}
  p{color:#395069}a{display:block;text-align:center;padding:.85rem;color:#164555;font-weight:600}
  a.primary{margin-top:2rem;text-decoration:none;background:#095e54;color:white;border-radius:.65rem}
  </style><main><header>${escape(brand)}</header>
  <h1>Connect VELUX ACTIVE to Alexa</h1>
  <p>Allow Alexa to discover your VELUX devices and request their status and controls.</p>
  <p>You’ll sign in with the provider. This skill stores encrypted access and refresh tokens so it can respond to your requests.</p>
  <a class="primary" href="${escape(url)}">Continue to sign in</a>
  <a href="${escape(cancel)}">Cancel</a></main></html>`;
}

class BadRequest extends Error {}
function fields(params: URLSearchParams) {
  const found = new Set<string>();
  for (const [k] of params) {
    if (found.has(k)) throw new BadRequest();
    found.add(k);
  }
  return (key: string) => params.get(key) ?? "";
}

function destination(redirect: string, state: string, key: "code" | "error", value: string) {
  const url = new URL(redirect);
  url.searchParams.set("state", state);
  url.searchParams.set(key, value);
  return url.href;
}

function fail(error: string, status = 400) {
  return Response.json({ error }, {
    status, headers: status === 401 ? { "www-authenticate": 'Basic realm="account-linking"' } : {},
  });
}

export class Linking {
  readonly callback: string;
  private basic: string;
  constructor(private config: AlexaConfig, private broker: Broker, private provider: LinkProvider) {
    if (https(config.origin).origin !== config.origin || !config.brand ||
        !/^[a-zA-Z0-9._~-]+$/.test(config.clientId) || !/^[a-zA-Z0-9._~-]{32,}$/.test(config.clientSecret) ||
        !config.redirects.length) throw new Error("Invalid account linking configuration");
    for (const url of config.redirects) https(url);
    this.callback = config.origin + "/oauth/callback";
    this.basic = "Basic " + Buffer.from(config.clientId + ":" + config.clientSecret).toString("base64");
  }

  async handle(request: Request) {
    let result: Response;
    try {
      const url = new URL(request.url);
      if (url.origin !== this.config.origin || url.search.length > 8192) throw new BadRequest();
      if (request.method === "GET" && url.pathname === "/" && this.provider.homePage) {
        result = new Response(this.provider.homePage(), { headers: { "content-type": "text/html; charset=utf-8" } });
      } else if (request.method === "GET" && url.pathname === "/oauth/authorize") {
        result = await this.authorize(url.searchParams);
      } else if (request.method === "GET" && url.pathname === "/oauth/callback") {
        result = await this.finish(url.searchParams, request.headers.get("cookie") ?? "");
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
        result = await this.finish(new URLSearchParams({ state: get("state"), code: "review" }),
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
    if (this.provider.review && result.headers.get("content-type")?.startsWith("text/html")) {
      // no-referrer makes browsers send Origin: null on a form POST. Send only the
      // origin, never the OAuth query, while still requiring an exact Origin match.
      result.headers.set("referrer-policy", "strict-origin");
      result.headers.set("content-security-policy", securityHeaders["content-security-policy"]
        .replace("form-action 'none'", "form-action 'self'"));
    }
    return result;
  }

  private async authorize(query: URLSearchParams) {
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
    const url = await this.provider.start(upstreamState, this.callback, verifier);
    if (!await this.broker.store.commit({ after: row("flow", id, this.broker.now() + 600, { sealed }) }))
      throw new Error("Storage conflict");
    const cancel = destination(this.callback, upstreamState, "error", "access_denied");
    const body = this.provider.pairingPage?.(upstreamState) ?? landing(this.config.brand, url, cancel);
    return new Response(body, { headers: {
      "content-type": "text/html; charset=utf-8",
      "set-cookie": "__Host-link=" + browser + "; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax",
    } });
  }

  private async finish(query: URLSearchParams, cookie: string, invite?: string) {
    const get = fields(query);
    const state = get("state"), browser = /(?:^|;\s*)__Host-link=([\w-]{43})(?:;|$)/.exec(cookie)?.[1];
    if (!browser || !/^[\w-]{43}$/.test(state) || !!get("error") === !!get("code")) throw new BadRequest();
    const id = hash(state);
    const before = await this.broker.read("flow", id);
    const flow: Flow = JSON.parse(await this.broker.vault.open("flow", id, before.data.sealed));
    if (!equal(flow.browser, hash(browser))) throw new BadRequest();
    if (!get("error") && this.provider.review) {
      const page = await this.provider.review(state, get("code"), before.expiresAt, invite);
      if (page !== undefined) return new Response(page, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (!await this.broker.store.commit({ before })) throw new BadRequest();
    let location = destination(flow.redirect, flow.state, "error", "access_denied");
    if (!get("error")) {
      const tokens = await this.provider.exchange(query, state, this.callback, flow.verifier);
      const code = await this.broker.issueCode(flow.redirect, flow.challenge, tokens);
      location = destination(flow.redirect, flow.state, "code", code);
    }
    return new Response(null, { status: 302, headers: {
      location, "set-cookie": "__Host-link=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    } });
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
