import * as oauth from "oauth4webapi";
import type { Clock, ProviderTokens } from "./store.js";

export type ProviderConfig = {
  issuer: string;
  token: string;
  clientId: string;
  clientSecret: string;
  scope: string;
  // Optional provider-specific form fields; omitted when unset or empty.
  // VELUX ACTIVE accounts on the Netatmo token endpoint sign in with a
  // user_prefix and identify the app release with app_version on every grant.
  userPrefix?: string;
  appVersion?: string;
};

const FIELD = /^[A-Za-z0-9._-]{1,64}$/;

export function https(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.hash || url.username || url.password || url.search)
    throw new Error("Expected an HTTPS URL without user info, query or fragment");
  return url;
}

export class Relink extends Error {}
// The provider rejected the supplied VELUX credentials. The user may retry.
export class SignInRejected extends Error {}
// The token endpoint returned success, but not a usable grant. `reason` names
// the failed check and never carries a response value.
export class UnusableGrant extends Error {
  constructor(readonly reason: string) { super("Unusable provider grant: " + reason); }
}
// invalid_grant from the token endpoint; signIn and refresh map it to their own error.
class GrantRefused extends Error {}

type Body = Record<string, unknown>;
const isBody = (value: unknown): value is Body => typeof value === "object" && value !== null && !Array.isArray(value);
const NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

// A value-free description of a token response for the log: field names, JSON
// types, an OAuth error code and granted scope names, never tokens or other values.
function describe(body: unknown) {
  if (!isBody(body)) return { body: body === undefined ? "unreadable" : Array.isArray(body) ? "array" : typeof body };
  const fields = Object.fromEntries(Object.entries(body).map(([key, value]) =>
    [NAME.test(key) ? key : "<other>", Array.isArray(value) ? "array" : value === null ? "null" : typeof value]));
  const error = typeof body.error === "string" && NAME.test(body.error) ? body.error : undefined;
  const scope = typeof body.scope === "string" ? body.scope.split(" ") : Array.isArray(body.scope) ? body.scope : [];
  return { fields, error, scope: scope.filter(s => typeof s === "string" && NAME.test(s)) };
}

export class Provider {
  private server: oauth.AuthorizationServer;
  private client: oauth.Client;
  private auth: oauth.ClientAuth;
  constructor(private config: ProviderConfig, private now: Clock, private transport: typeof fetch = fetch) {
    for (const url of [config.issuer, config.token]) https(url);
    if (!config.clientId || !config.clientSecret || !config.scope.trim()) throw new Error("Incomplete provider configuration");
    for (const value of [config.userPrefix, config.appVersion])
      if (value !== undefined && value !== "" && (typeof value !== "string" || !FIELD.test(value)))
        throw new Error("Invalid provider form field");
    this.server = { issuer: config.issuer, token_endpoint: config.token };
    this.client = { client_id: config.clientId };
    this.auth = oauth.ClientSecretPost(config.clientSecret);
  }

  private options() {
    return { [oauth.customFetch]: this.transport, signal: AbortSignal.timeout(4000) };
  }

  // Fields sent with every grant, sign-in and refresh alike.
  private common(): Record<string, string> {
    return this.config.appVersion ? { app_version: this.config.appVersion } : {};
  }

  // Netatmo's token endpoint departs from RFC 6749: it may omit token_type, return
  // scope as a JSON array or name the lifetime expire_in. oauth4webapi's
  // strict response checks reject that, so the grant is validated here instead.
  private tokens(body: Body, previous?: string): ProviderTokens {
    const { access_token: access, token_type: type, refresh_token: renewed } = body;
    if (type !== undefined && (typeof type !== "string" || type.toLowerCase() !== "bearer"))
      throw new UnusableGrant("token_type");
    if (typeof access !== "string" || !access) throw new UnusableGrant("access_token");
    const lifetime = body.expires_in ?? body.expire_in;
    const seconds = typeof lifetime === "number" ? lifetime :
      typeof lifetime === "string" && /^\d{1,9}$/.test(lifetime) ? Number(lifetime) : NaN;
    if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new UnusableGrant("expires_in");
    const refresh = renewed === undefined || renewed === null || renewed === "" ? previous : renewed;
    if (typeof refresh !== "string" || !refresh) throw new UnusableGrant("refresh_token");
    const granted = typeof body.scope === "string" ? body.scope.split(" ") : body.scope;
    if (granted !== undefined && (!Array.isArray(granted) || granted.some(s => typeof s !== "string")))
      throw new UnusableGrant("scope");
    if (granted && this.config.scope.split(" ").some(s => s && !granted.includes(s))) throw new UnusableGrant("scope");
    return { access, refresh, expires: this.now() + seconds };
  }

  // Sends one token request and returns the normalized grant. invalid_grant
  // becomes GrantRefused; any other failure is logged without response values.
  private async request(grant: string, send: () => Promise<Response>, previous?: string) {
    let response: Response | undefined, body: unknown;
    try {
      response = await send();
      body = await response.json().catch(() => undefined);
      if (!response.ok) {
        if (isBody(body) && body.error === "invalid_grant") throw new GrantRefused();
        throw new Error("Provider token endpoint returned HTTP " + response.status);
      }
      if (!isBody(body)) throw new Error("Provider token response is not a JSON object");
      return this.tokens(body, previous);
    } catch (error) {
      if (!(error instanceof GrantRefused))
        console.warn("provider.token.failed", JSON.stringify({ grant, status: response?.status,
          reason: error instanceof UnusableGrant ? error.reason : response ? "response" : (error as Error).name,
          ...(response && describe(body)) }));
      throw error;
    }
  }

  // Exchange the VELUX username and password for a provider grant. The caller
  // discards the credentials immediately; only the normalized grant is kept.
  async signIn(username: string, password: string) {
    try {
      return await this.request("password", () => oauth.genericTokenEndpointRequest(
        this.server, this.client, this.auth, "password",
        { username, password, scope: this.config.scope,
          ...(this.config.userPrefix ? { user_prefix: this.config.userPrefix } : {}), ...this.common() },
        this.options(),
      ));
    } catch (error) {
      // A wrong email or password is reported as invalid_grant. Any other OAuth error
      // (client or scope misconfiguration, throttling), an unusable grant or a
      // transport failure is a service problem, not a credential problem: let the
      // caller show a neutral availability message instead of blaming the password.
      if (error instanceof GrantRefused) throw new SignInRejected();
      throw error;
    }
  }

  async refresh(previous: string) {
    try {
      return await this.request("refresh_token", () => oauth.refreshTokenGrantRequest(
        this.server, this.client, this.auth, previous,
        { ...this.options(), additionalParameters: this.common() },
      ), previous);
    } catch (error) {
      // A refused or unusable renewal ends the link; anything else is temporary.
      if (error instanceof GrantRefused || error instanceof UnusableGrant) throw new Relink();
      throw error;
    }
  }
}
