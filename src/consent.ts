import { Broker, InvalidGrant } from "./broker.js";
import { BadRequest, browserCookie, destination, DEVICE_NOTICE, fields, returnToAlexa } from "./forms.js";
import type { AlexaConfig } from "./http.js";
import { SignInRejected } from "./provider.js";
import { retryPage, reviewPage, signInPage } from "./pairing-page.js";
import { equal, hash, random, row, type Flow, type ProviderTokens } from "./store.js";
import { readDirectory, type DeviceDirectory } from "./velux-directory.js";

// Exchanges the VELUX username and password for a provider grant.
export type SignIn = (username: string, password: string) => Promise<ProviderTokens>;

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const opaque = /^[\w-]{43}$/;
// Cap the sign-in attempts on one session so it cannot be used to guess passwords.
const MAX_ATTEMPTS = 5;
type ReturnFlow = Omit<Flow, "verifier">;

async function submission(request: Request, url: URL, origin: string, limit = 256) {
  if (request.method !== "POST" || request.headers.get("origin") !== origin || url.search ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
    throw new BadRequest();
  const body = await request.text();
  if (body.length > limit) throw new BadRequest();
  const params = new URLSearchParams(body);
  fields(params); // Reject duplicate fields before checking the form's exact shape.
  return params;
}

function browserSession(request: Request, params: URLSearchParams) {
  const key = params.get("state") ?? "";
  const browser = browserCookie(request.headers.get("cookie") ?? "");
  if (!browser || !opaque.test(key)) throw new BadRequest();
  return { key, browser, id: hash(key) };
}

export class HostedConsent {
  constructor(private config: AlexaConfig, private broker: Broker, private directory: DeviceDirectory,
              private signIn: SignIn) {}

  landing(state: string, cancel: string) {
    return signInPage(this.config.brand, state, cancel);
  }

  async accept(request: Request, url: URL) {
    const params = await submission(request, url, this.config.origin, 1024);
    if (params.size !== 4 || params.get("notice") !== DEVICE_NOTICE) throw new BadRequest();
    const email = (params.get("email") ?? "").trim();
    const password = params.get("password") ?? "";
    if (!email || email.length > 254 || /\s/.test(email) ||
        !password || password.length > 256 || /[\0\r\n]/.test(password)) throw new BadRequest();
    const { key, browser, id } = browserSession(request, params);
    const before = await this.broker.read("flow", id);
    const flow: Flow = JSON.parse(await this.broker.vault.open("flow", id, before.data.sealed));
    if (!equal(flow.browser, hash(browser))) throw new BadRequest();
    const cancel = destination(this.config.origin + "/oauth/callback", key, "error", "access_denied");
    const denied = () => returnToAlexa(destination(flow.redirect, flow.state, "error", "access_denied"), 303);

    const used = before.data.attempts ?? 0;
    if (used >= MAX_ATTEMPTS) {
      // This session already spent its sign-in attempts. End it instead of trying again.
      await this.broker.store.commit({ before });
      return denied();
    }
    // Reserve this attempt before contacting VELUX so the number of sign-in requests one
    // session can make stays capped even when a request hangs, and so two submissions
    // reading the same state cannot both reach the provider.
    const reserved = row("flow", id, before.expiresAt, { sealed: before.data.sealed, attempts: used + 1 });
    if (before.expiresAt <= this.broker.now() || !await this.broker.store.commit({ before, after: reserved }))
      throw new InvalidGrant();

    let tokens: ProviderTokens;
    try {
      tokens = await this.signIn(email, password);
    } catch (error) {
      if (!(error instanceof SignInRejected)) {
        // A VELUX outage, throttling or misconfiguration is not a wrong password. Give the
        // attempt back and show a neutral availability message that leaks no provider detail.
        await this.broker.store.commit({ before: reserved,
          after: row("flow", id, before.expiresAt, { sealed: before.data.sealed, ...(used && { attempts: used }) }) });
        return html(signInPage(this.config.brand, key, cancel, "unavailable"));
      }
      // Wrong email or password. Never echo the provider's message.
      if (used + 1 >= MAX_ATTEMPTS) {
        // The final attempt failed. End the session rather than invite a retry we would refuse.
        await this.broker.store.commit({ before: reserved });
        return denied();
      }
      return html(signInPage(this.config.brand, key, cancel, "credentials"));
    }
    // The credentials are not needed again and are never persisted or logged.
    return this.begin(flow, tokens, before.expiresAt, id);
  }

  async begin({ state, challenge, browser, redirect }: Flow, tokens: ProviderTokens,
              deadline: number, consume: string) {
    const key = random(), id = hash(key);
    const expiresAt = Math.min(deadline, tokens.expires - 60);
    if (expiresAt <= this.broker.now()) throw new InvalidGrant();
    const [flow, sealed] = await Promise.all([
      this.broker.vault.seal("flow", id, JSON.stringify({ state, challenge, browser, redirect })),
      this.broker.vault.seal("consent", id, JSON.stringify(tokens)),
    ]);
    const after = row("consent", id, expiresAt, { flow, sealed, notice: DEVICE_NOTICE });
    // Open the review and consume the sign-in session in one transaction. Re-read the
    // current flow each try so a concurrent attempt that only bumped the counter (a
    // second, rejected submission) cannot discard this successful sign-in.
    for (let attempt = 0; attempt <= MAX_ATTEMPTS; attempt++) {
      const current = await this.broker.store.read("flow", consume);
      if (!current) throw new InvalidGrant(); // already consumed by another successful sign-in
      if (await this.broker.store.commit({ before: current }, { after }))
        return new Response(null, { status: 303, headers: { location: "/oauth/consent?state=" + key } });
    }
    throw new InvalidGrant();
  }

  async handle(request: Request, url: URL) {
    const preview = request.method === "GET";
    const params = preview ? url.searchParams : await submission(request, url, this.config.origin);
    const { key, browser, id } = browserSession(request, params);
    const action = params.get("action");
    if (preview ? params.size !== 1 : !(
      (action === "cancel" && params.size === 2) ||
      (action === "confirm" && params.size === 3 && opaque.test(params.get("proof") ?? ""))
    )) throw new BadRequest();
    const before = await this.broker.read("consent", id);
    const { flow, sealed, notice, proofHash } = before.data;
    const target: ReturnFlow = JSON.parse(await this.broker.vault.open("flow", id, flow));
    if (!equal(target.browser, hash(browser))) throw new BadRequest();
    if (action === "cancel") {
      if (!await this.broker.store.commit({ before })) throw new InvalidGrant();
      return returnToAlexa(destination(target.redirect, target.state, "error", "access_denied"), 303);
    }
    if (notice !== DEVICE_NOTICE) throw new BadRequest();
    if (action === "confirm" && (!proofHash || !equal(hash(params.get("proof")!), proofHash)))
      throw new BadRequest();
    const tokens: ProviderTokens = JSON.parse(await this.broker.vault.open("consent", id, sealed));
    if (before.expiresAt <= this.broker.now()) throw new InvalidGrant();
    if (action === "confirm") {
      const code = await this.broker.issueCode(target.redirect, target.challenge, tokens, before);
      return returnToAlexa(destination(target.redirect, target.state, "code", code), 303);
    }

    // Only the most recent successful preview may be confirmed. Store no device names.
    const result = await readDirectory(this.directory, tokens.access).catch(() => undefined);
    const proof = result?.gatewayIds.length ? random() : undefined;
    const after = row("consent", id, before.expiresAt, {
      flow, sealed, notice, ...(proof && { proofHash: hash(proof) }),
    });
    if (before.expiresAt <= this.broker.now() || !await this.broker.store.commit({ before, after }))
      throw new InvalidGrant();
    if (!result || !proof) return html(retryPage(this.config.brand, key, result ? "empty" : "unavailable"));
    return html(reviewPage(key, result.devices, { brand: this.config.brand, proof }));
  }
}
