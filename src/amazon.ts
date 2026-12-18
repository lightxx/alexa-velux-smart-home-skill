import { hash } from "./store.js";

export interface AmazonConfig {
  skillId: string;
  stage: "development" | "live";
  clientId: string;
  clientSecret: string;
}

const scope = "alexa::skills:account_linking";
const hosts = ["api.amazonalexa.com", "api.eu.amazonalexa.com", "api.fe.amazonalexa.com"];
export type Connection =
  | { status: "linked"; customer: string }
  | { status: "unlinked" | "pending" | "otherStage" };

function invalid(): never { throw new Error("Unexpected Alexa response"); }

// Customer API, not the developer's SMAPI. Never follow redirects with credentials
// or forward a bearer to an arbitrary host supplied in an endpoint response.
export class Amazon {
  readonly callback: string;
  readonly audience: string;
  constructor(private config: AmazonConfig, origin: string, private transport: typeof fetch = fetch) {
    if (!/^amzn1\.ask\.skill\.[a-f\d-]{36}$/.test(config.skillId) ||
        !["development", "live"].includes(config.stage) ||
        !/^amzn1\.application-oa2?-client[.-][A-Za-z0-9_-]+$/.test(config.clientId) ||
        typeof config.clientSecret !== "string" || !config.clientSecret.trim()) {
      throw new Error("Invalid Amazon linking configuration");
    }
    this.callback = origin + "/portal/amazon";
    this.audience = hash(JSON.stringify([config.skillId, config.stage, config.clientId, this.callback]));
  }

  authorization(state: string, verifier: string) {
    const params = new URLSearchParams({
      client_id: this.config.clientId, scope, response_type: "code", redirect_uri: this.callback,
      state, code_challenge_method: "S256", code_challenge: hash(verifier),
    });
    return "https://www.amazon.com/ap/oa?" + params;
  }

  async exchange(code: string, verifier: string, signal: AbortSignal) {
    const response = await this.transport("https://api.amazon.com/auth/o2/token", {
      method: "POST", redirect: "error", signal,
      body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier,
        client_id: this.config.clientId, client_secret: this.config.clientSecret, redirect_uri: this.callback }),
    });
    if (response.status !== 200) invalid();
    const data = await response.json();
    const lifetime = typeof data?.expires_in === "string" && /^\d{1,8}$/.test(data.expires_in)
      ? Number(data.expires_in) : data?.expires_in;
    if (typeof data?.access_token !== "string" || !/^\S+$/.test(data.access_token) ||
        !/^bearer$/i.test(data.token_type) || !Number.isSafeInteger(lifetime) || lifetime <= 0 ||
        (data.scope !== undefined && data.scope !== scope)) invalid();
    // Discard any LWA refresh token. Management always requires fresh approval
    // after the brief browser session expires.
    return { token: data.access_token as string, lifetime: lifetime as number };
  }

  private connection(data: {
    status?: string; skill?: { id?: string; stage?: string }; user?: { id?: string }; accountLink?: { status?: string };
  }): Connection {
    if (data?.status === "NO_ASSOCIATION" && !data.skill) return { status: "unlinked" };
    if (data?.skill?.id !== this.config.skillId || !["live", "development"].includes(data.skill.stage ?? "")) invalid();
    if (data.skill.stage !== this.config.stage) return { status: "otherStage" };
    if (data.status === "NO_ASSOCIATION" || data.status === "DISABLED" ||
        (data.status === "ENABLED" && data.accountLink?.status === "NOT_LINKED"))
      return { status: "unlinked" };
    if (data.status === "ENABLING" || data.status === "DISABLING") return { status: "pending" };
    if (data.status === "ENABLED" && data.accountLink?.status === "LINKED" &&
        typeof data.user?.id === "string" && data.user.id)
      return { status: "linked", customer: hash(JSON.stringify([data.skill.id, data.skill.stage, data.user.id])) };
    return invalid();
  }

  private request(host: string, token: string, method: string, signal: AbortSignal, body?: string) {
    if (!hosts.includes(host)) invalid();
    return this.transport("https://" + host + "/v1/users/~current/skills/" + this.config.skillId + "/enablement", {
      method, signal, redirect: "error", body,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", accept: "application/json" },
    });
  }

  async status(host: string, token: string, signal: AbortSignal) {
    const response = await this.request(host, token, "GET", signal);
    if (response.status === 404) return { status: "unlinked" } as const;
    if (response.status === 400 && (await response.json())?.code === "incorrectEndpoint") return undefined;
    if (response.status !== 200) invalid();
    return this.connection(await response.json());
  }

  async locate(token: string, signal: AbortSignal) {
    const response = await this.transport("https://api.amazonalexa.com/v1/alexaApiEndpoint", {
      headers: { authorization: "Bearer " + token, accept: "application/json" }, signal, redirect: "error",
    });
    const endpoints = response.status === 200 ? (await response.json())?.endpoints :
      response.status >= 500 ? hosts : undefined;
    if (!Array.isArray(endpoints) || !endpoints.length || endpoints.some(host => !hosts.includes(host))) invalid();
    for (const host of new Set<string>(endpoints)) {
      const connection = await this.status(host, token, signal);
      if (connection) return { host, connection };
    }
    return invalid();
  }

  async enable(host: string, token: string, code: string, verifier: string, signal: AbortSignal) {
    const response = await this.request(host, token, "POST", signal, JSON.stringify({
      stage: this.config.stage,
      accountLinkRequest: { type: "AUTH_CODE", authCode: code, authCodeVerifier: verifier, redirectUri: this.callback },
    }));
    if (response.status !== 201) invalid();
    return this.connection(await response.json());
  }

  async disable(host: string, token: string, signal: AbortSignal) {
    const response = await this.request(host, token, "DELETE", signal);
    if (response.status !== 200) invalid();
  }
}
