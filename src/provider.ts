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

  private tokens(result: oauth.TokenEndpointResponse, previous?: string): ProviderTokens {
    const refresh = result.refresh_token ?? previous;
    const scopes = result.scope?.split(" ");
    if (scopes && this.config.scope.split(" ").some(s => !scopes.includes(s))) throw new Relink();
    if (result.token_type.toLowerCase() !== "bearer" || !refresh || !result.access_token ||
        !Number.isSafeInteger(result.expires_in) || result.expires_in! <= 0) throw new Relink();
    return { access: result.access_token, refresh, expires: this.now() + result.expires_in! };
  }

  // Exchange the VELUX username and password for a provider grant. The caller
  // discards the credentials immediately; only the normalized grant is kept.
  async signIn(username: string, password: string) {
    try {
      const response = await oauth.genericTokenEndpointRequest(
        this.server, this.client, this.auth, "password",
        { username, password, scope: this.config.scope,
          ...(this.config.userPrefix ? { user_prefix: this.config.userPrefix } : {}), ...this.common() },
        this.options(),
      );
      return this.tokens(await oauth.processGenericTokenEndpointResponse(this.server, this.client, response));
    } catch (error) {
      // A wrong email or password is reported as invalid_grant. Any other OAuth error
      // (client or scope misconfiguration, throttling) or transport failure is a
      // service problem, not a credential problem: let the caller show a neutral
      // availability message instead of blaming the user's password.
      if (error instanceof oauth.ResponseBodyError && error.error === "invalid_grant") throw new SignInRejected();
      throw error;
    }
  }

  async refresh(previous: string) {
    try {
      const response = await oauth.refreshTokenGrantRequest(
        this.server, this.client, this.auth, previous,
        { ...this.options(), additionalParameters: this.common() },
      );
      return this.tokens(await oauth.processRefreshTokenResponse(this.server, this.client, response), previous);
    } catch (error) {
      if (error instanceof oauth.ResponseBodyError && error.error === "invalid_grant") throw new Relink();
      throw error;
    }
  }
}
