import * as oauth from "oauth4webapi";
import type { Clock, ProviderTokens } from "./store.js";

export type ProviderConfig = {
  issuer: string;
  authorize: string;
  token: string;
  clientId: string;
  clientSecret: string;
  scope: string;
};

export function https(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.hash || url.username || url.password || url.search)
    throw new Error("Expected an HTTPS URL without user info, query or fragment");
  return url;
}

export class Relink extends Error {}
export class Provider {
  private server: oauth.AuthorizationServer;
  private client: oauth.Client;
  private auth: oauth.ClientAuth;
  constructor(private config: ProviderConfig, private now: Clock, private transport: typeof fetch = fetch) {
    for (const url of [config.issuer, config.authorize, config.token]) https(url);
    if (!config.clientId || !config.clientSecret || !config.scope.trim()) throw new Error("Incomplete provider configuration");
    this.server = { issuer: config.issuer, authorization_endpoint: config.authorize, token_endpoint: config.token };
    this.client = { client_id: config.clientId };
    this.auth = oauth.ClientSecretPost(config.clientSecret);
  }

  private options() {
    return { [oauth.customFetch]: this.transport, signal: AbortSignal.timeout(4000) };
  }

  async start(state: string, callback: string, verifier: string) {
    const url = new URL(this.config.authorize);
    url.search = new URLSearchParams({
      response_type: "code", client_id: this.config.clientId, redirect_uri: callback,
      state, scope: this.config.scope, code_challenge_method: "S256",
      code_challenge: await oauth.calculatePKCECodeChallenge(verifier),
    }).toString();
    return url.href;
  }

  private tokens(result: oauth.TokenEndpointResponse, previous?: string): ProviderTokens {
    const refresh = result.refresh_token ?? previous;
    const scopes = result.scope?.split(" ");
    if (scopes && this.config.scope.split(" ").some(s => !scopes.includes(s))) throw new Relink();
    if (result.token_type.toLowerCase() !== "bearer" || !refresh || !result.access_token ||
        !Number.isSafeInteger(result.expires_in) || result.expires_in! <= 0) throw new Relink();
    return { access: result.access_token, refresh, expires: this.now() + result.expires_in! };
  }

  async exchange(query: URLSearchParams, state: string, callback: string, verifier: string) {
    const params = oauth.validateAuthResponse(this.server, this.client, query, state);
    const response = await oauth.authorizationCodeGrantRequest(
      this.server, this.client, this.auth, params, callback, verifier, this.options(),
    );
    return this.tokens(await oauth.processAuthorizationCodeResponse(this.server, this.client, response));
  }

  async refresh(previous: string) {
    try {
      const response = await oauth.refreshTokenGrantRequest(
        this.server, this.client, this.auth, previous, this.options(),
      );
      return this.tokens(await oauth.processRefreshTokenResponse(this.server, this.client, response), previous);
    } catch (error) {
      if (error instanceof oauth.ResponseBodyError && error.error === "invalid_grant") throw new Relink();
      throw error;
    }
  }
}
