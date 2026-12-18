import { Broker, InvalidGrant } from "./broker.js";
import { BadRequest, browserCookie, destination, DEVICE_NOTICE, fields, returnToAlexa } from "./forms.js";
import type { Language } from "./web/i18n.js";
import type { AlexaConfig } from "./http.js";
import { SignInRejected } from "./provider.js";
import { retryPage, reviewPage, signInPage, signInUnavailablePage } from "./pairing-page.js";
import { equal, hash, random, row, type Flow, type ProviderTokens, type Row } from "./store.js";
import type { DeviceDirectory } from "./velux-directory.js";
import { projectInventory } from "./inventory.js";
import { sceneTarget } from "./scenes.js";

// Exchanges the VELUX username and password for a provider grant.
export type SignIn = (username: string, password: string) => Promise<ProviderTokens>;

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const opaque = /^[\w-]{43}$/;
// Count completed rejections only. A duplicate cannot spend the last attempt.
const MAX_ATTEMPTS = 5;
const SCENE_NOTICE = "velux-scenes-v1";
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
              private signIn: SignIn, private scenesEnabled = false) {}

  landing(language: Language, state: string, cancel: string) {
    return signInPage(language, this.config.brand, state, cancel);
  }

  private async session(request: Request, params: URLSearchParams) {
    const { key, browser, id } = browserSession(request, params);
    const before = await this.broker.read("flow", id);
    const flow: Flow = JSON.parse(await this.broker.vault.open("flow", id, before.data.sealed));
    if (!equal(flow.browser, hash(browser))) throw new BadRequest();
    if (before.expiresAt <= this.broker.now() || before.data.inFlight) throw new InvalidGrant();
    const cancel = destination(this.config.origin + "/oauth/callback", key, "error", "access_denied");
    return { key, id, before, flow, cancel };
  }

  async unavailable(language: Language, request: Request, url: URL) {
    if (url.searchParams.size !== 1) throw new BadRequest();
    const { cancel } = await this.session(request, url.searchParams);
    return html(signInUnavailablePage(language, this.config.brand, cancel));
  }

  async accept(language: Language, request: Request, url: URL) {
    const params = await submission(request, url, this.config.origin, 1024);
    if (params.size !== 4 || params.get("notice") !== DEVICE_NOTICE) throw new BadRequest();
    const email = (params.get("email") ?? "").trim();
    const password = params.get("password") ?? "";
    if (!email || email.length > 254 || /\s/.test(email) ||
        !password || password.length > 256 || /[\0\r\n]/.test(password)) throw new BadRequest();
    const { key, id, before, flow, cancel } = await this.session(request, params);
    const denied = () => returnToAlexa(destination(flow.redirect, flow.state, "error", "access_denied"), 303);

    const used = before.data.attempts ?? 0;
    if (used >= MAX_ATTEMPTS) {
      if (!await this.broker.store.commit({ before })) throw new InvalidGrant();
      return denied();
    }
    // A conditional write excludes overlapping requests across Lambda instances.
    // Only the owner of this version may finish. Cancellation deletes the row.
    const reserved = row("flow", id, before.expiresAt, { ...before.data, inFlight: true });
    if (!await this.broker.store.commit({ before, after: reserved })) throw new InvalidGrant();

    let tokens: ProviderTokens;
    try {
      tokens = await this.signIn(email, password);
    } catch (error) {
      if (reserved.expiresAt <= this.broker.now()) throw new InvalidGrant();
      const rejected = error instanceof SignInRejected;
      if (rejected && used + 1 >= MAX_ATTEMPTS) {
        if (!await this.broker.store.commit({ before: reserved })) throw new InvalidGrant();
        return denied();
      }
      // On an outage, restore the original counter and deadline with a fresh version.
      const data = rejected ? { ...before.data, attempts: used + 1 } : before.data;
      const after = row("flow", id, before.expiresAt, data);
      if (!await this.broker.store.commit({ before: reserved, after })) throw new InvalidGrant();
      if (rejected) return html(signInPage(language, this.config.brand, key, cancel, "credentials"));
      // Reloading the notice must never resubmit a sensitive POST.
      return new Response(null, { status: 303, headers: { location: "/oauth/unavailable?state=" + key } });
    }
    // The credentials are not needed again and are never persisted or logged.
    return this.begin(flow, tokens, reserved);
  }

  private async begin({ state, challenge, browser, redirect }: Flow, tokens: ProviderTokens,
                      reserved: Row<"flow">) {
    const key = random(), id = hash(key);
    const expiresAt = Math.min(reserved.expiresAt, tokens.expires - 60);
    if (expiresAt <= this.broker.now()) throw new InvalidGrant();
    const [flow, sealed] = await Promise.all([
      this.broker.vault.seal("flow", id, JSON.stringify({ state, challenge, browser, redirect })),
      this.broker.vault.seal("consent", id, JSON.stringify(tokens)),
    ]);
    const after = row("consent", id, expiresAt, { flow, sealed, notice: DEVICE_NOTICE });
    if (expiresAt <= this.broker.now() || !await this.broker.store.commit({ before: reserved }, { after }))
      throw new InvalidGrant();
    return new Response(null, { status: 303, headers: { location: "/oauth/consent?state=" + key } });
  }

  async handle(language: Language, request: Request, url: URL) {
    const preview = request.method === "GET";
    const params = preview ? url.searchParams : await submission(request, url, this.config.origin);
    const { key, browser, id } = browserSession(request, params);
    const action = params.get("action");
    const optIn = params.get("scenes") === SCENE_NOTICE;
    if (preview ? params.size !== 1 : !(
      (action === "cancel" && params.size === 2) ||
      (action === "confirm" && params.size === (optIn ? 4 : 3) && opaque.test(params.get("proof") ?? ""))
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
      if (optIn && (!this.scenesEnabled || !before.data.sceneTarget)) throw new BadRequest();
      const code = await this.broker.issueCode(target.redirect, target.challenge,
        { ...tokens, language, ...(optIn && { sceneTarget: before.data.sceneTarget }) }, before);
      return returnToAlexa(destination(target.redirect, target.state, "code", code), 303);
    }

    // Only the most recent successful preview may be confirmed. Store no device names.
    const result = await this.directory(tokens.access).then(entries => ({
      ...projectInventory(entries), target: this.scenesEnabled ? sceneTarget(entries) : undefined,
    })).catch(() => undefined);
    const proof = result?.gatewayIds.length ? random() : undefined;
    const after = row("consent", id, before.expiresAt, {
      flow, sealed, notice, ...(proof && { proofHash: hash(proof) }),
      ...(result?.target && { sceneTarget: result.target.fingerprint }),
    });
    if (before.expiresAt <= this.broker.now() || !await this.broker.store.commit({ before, after }))
      throw new InvalidGrant();
    if (!result || !proof) return html(retryPage(language, this.config.brand, key, result ? "empty" : "unavailable"));
    return html(reviewPage(language, key, result.devices, {
      brand: this.config.brand, proof, scenes: result.target && SCENE_NOTICE,
    }));
  }
}
