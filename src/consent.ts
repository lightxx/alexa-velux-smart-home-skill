import { Broker, InvalidGrant } from "./broker.js";
import { BadRequest, browserCookie, destination, DEVICE_NOTICE, fields, returnToAlexa } from "./forms.js";
import type { AlexaConfig } from "./http.js";
import { retryPage, reviewPage, signInPage } from "./pairing-page.js";
import { equal, hash, random, row, type Flow, type ProviderTokens } from "./store.js";
import { readDirectory, type DeviceDirectory } from "./velux-directory.js";

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const opaque = /^[\w-]{43}$/;
type ReturnFlow = Omit<Flow, "verifier">;

async function submission(request: Request, url: URL, origin: string) {
  if (request.method !== "POST" || request.headers.get("origin") !== origin || url.search ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
    throw new BadRequest();
  const body = await request.text();
  if (body.length > 256) throw new BadRequest();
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
  constructor(private config: AlexaConfig, private broker: Broker, private directory: DeviceDirectory) {}

  landing(state: string, cancel: string) {
    return signInPage(this.config.brand, state, cancel);
  }

  async accept(request: Request, url: URL) {
    const params = await submission(request, url, this.config.origin);
    if (params.size !== 2 || params.get("notice") !== DEVICE_NOTICE) throw new BadRequest();
    const { browser, id } = browserSession(request, params);
    const before = await this.broker.read("flow", id);
    const { pendingUrl, sealed } = before.data;
    if (!pendingUrl) throw new BadRequest();
    const flow: Flow = JSON.parse(await this.broker.vault.open("flow", id, sealed));
    if (!equal(flow.browser, hash(browser))) throw new BadRequest();
    const location = await this.broker.vault.open("authorization", id, pendingUrl);
    const after = row("flow", id, before.expiresAt, { sealed, notice: DEVICE_NOTICE });
    if (before.expiresAt <= this.broker.now() || !await this.broker.store.commit({ before, after }))
      throw new InvalidGrant();
    return new Response(null, { status: 303, headers: { location } });
  }

  async begin({ state, challenge, browser, redirect }: Flow, tokens: ProviderTokens, deadline: number) {
    const key = random(), id = hash(key);
    const expiresAt = Math.min(deadline, tokens.expires - 60);
    const [flow, sealed] = await Promise.all([
      this.broker.vault.seal("flow", id, JSON.stringify({ state, challenge, browser, redirect })),
      this.broker.vault.seal("consent", id, JSON.stringify(tokens)),
    ]);
    if (expiresAt <= this.broker.now()) throw new InvalidGrant();
    const after = row("consent", id, expiresAt, { flow, sealed, notice: DEVICE_NOTICE });
    if (!await this.broker.store.commit({ after })) throw new Error("Storage conflict");
    // Discard the provider callback URL before showing an interactive form.
    return new Response(null, { status: 303, headers: { location: "/oauth/consent?state=" + key } });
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
