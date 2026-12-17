import { Broker, InvalidGrant } from "./broker.js";
import { BadRequest, browserCookie, destination, DEVICE_NOTICE, fields, returnToAlexa } from "./forms.js";
import type { AlexaConfig } from "./http.js";
import { noticePage, reviewPage, signInPage } from "./pairing-page.js";
import { equal, hash, random, row, type Flow, type ProviderTokens } from "./store.js";
import { readDirectory, type DeviceDirectory } from "./velux-directory.js";

const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const opaque = /^[\w-]{43}$/;
type ReturnFlow = Omit<Flow, "verifier">;

async function submission(request: Request, url: URL, origin: string) {
  if (request.method === "GET" && url.searchParams.size === 1 && url.searchParams.has("state"))
    return url.searchParams;
  if (request.method !== "POST" || request.headers.get("origin") !== origin || url.search ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
    throw new BadRequest();
  const body = await request.text();
  if (body.length > 256) throw new BadRequest();
  const params = new URLSearchParams(body);
  const get = fields(params);
  const action = get("action");
  if (params.size === 2 && action === "cancel") return params;
  if (params.size === 3 && (
    (action === "preview" && get("notice") === DEVICE_NOTICE) ||
    (action === "confirm" && opaque.test(get("proof")))
  )) return params;
  throw new BadRequest();
}

export class HostedConsent {
  constructor(private config: AlexaConfig, private broker: Broker, private directory: DeviceDirectory) {}

  landing(url: string, cancel: string) {
    return signInPage(this.config.brand, url, cancel);
  }

  async begin({ state, challenge, browser, redirect }: Flow, tokens: ProviderTokens, deadline: number) {
    const key = random(), id = hash(key);
    const expiresAt = Math.min(deadline, tokens.expires - 60);
    const [flow, sealed] = await Promise.all([
      this.broker.vault.seal("flow", id, JSON.stringify({ state, challenge, browser, redirect })),
      this.broker.vault.seal("consent", id, JSON.stringify(tokens)),
    ]);
    if (expiresAt <= this.broker.now()) throw new InvalidGrant();
    const after = row("consent", id, expiresAt, { flow, sealed });
    if (!await this.broker.store.commit({ after })) throw new Error("Storage conflict");
    // Discard the provider callback URL before showing an interactive form.
    return new Response(null, { status: 303, headers: { location: "/oauth/consent?state=" + key } });
  }

  async handle(request: Request, url: URL) {
    const params = await submission(request, url, this.config.origin);
    const key = params.get("state") ?? "";
    const browser = browserCookie(request.headers.get("cookie") ?? "");
    if (!browser || !opaque.test(key)) throw new BadRequest();
    const id = hash(key);
    const before = await this.broker.read("consent", id);
    const { flow, sealed, notice, proofHash } = before.data;
    const target: ReturnFlow = JSON.parse(await this.broker.vault.open("flow", id, flow));
    if (!equal(target.browser, hash(browser))) throw new BadRequest();
    if (request.method === "GET") return html(noticePage(this.config.brand, key));
    const action = params.get("action");
    if (action === "cancel") {
      if (!await this.broker.store.commit({ before })) throw new InvalidGrant();
      return returnToAlexa(destination(target.redirect, target.state, "error", "access_denied"), 303);
    }
    if (action === "confirm" && (!proofHash || notice !== DEVICE_NOTICE ||
        !equal(hash(params.get("proof")!), proofHash))) throw new BadRequest();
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
      flow, sealed, notice: DEVICE_NOTICE, ...(proof && { proofHash: hash(proof) }),
    });
    if (before.expiresAt <= this.broker.now() || !await this.broker.store.commit({ before, after }))
      throw new InvalidGrant();
    if (!result || !proof) return html(noticePage(this.config.brand, key, result ? "empty" : "unavailable"));
    return html(reviewPage(key, result.devices, { brand: this.config.brand, proof }));
  }
}
