import { strict as assert } from "node:assert";
import type { DirectoryEntry } from "../src/inventory.js";
import { portalService } from "../src/portal-lambda.js";
import { hostedService } from "../src/lambda.js";
import { hash, random, type Store } from "../src/store.js";
import { basic, config, fixture, origin } from "./fixture.js";

export const portal = {
  skillId: "amzn1.ask.skill.12345678-1234-1234-1234-123456789012", stage: "development" as const,
  clientId: "amzn1.application-oa2-client.abc123", clientSecret: random(),
};

export function website(store: Store, enabled = true) {
  const { broker, provider, stats, params } = fixture(store);
  const api = { calls: [] as string[], linked: false, customer: random(), stage: "development",
    token: random(), challenge: "", access: "", refresh: "", fail: "", endpoints: ["api.eu.amazonalexa.com"],
    gateway: true, shutters: true, requestCode: "", exchanges: 0, pkce: "" };
  const transport: typeof fetch = async (target, options) => {
    const url = new URL(String(target)), method = options?.method ?? "GET";
    assert.equal(options?.redirect, "error");
    assert(options?.signal);
    api.calls.push(method + " " + url.host + url.pathname);
    if (url.href === "https://api.amazon.com/auth/o2/token") {
      api.exchanges++;
      assert.equal(method, "POST");
      const data = new URLSearchParams(String(options.body));
      assert.equal(data.get("client_secret"), portal.clientSecret);
      assert.equal(data.get("client_id"), portal.clientId);
      assert.equal(data.get("grant_type"), "authorization_code");
      assert.equal(data.get("redirect_uri"), origin + "/portal/amazon");
      assert.equal(data.get("code"), "amazon-code");
      api.pkce = data.get("code_verifier")!;
      assert.equal(hash(api.pkce), api.challenge);
      return Response.json({ access_token: api.token, token_type: "bearer", expires_in: "3600", refresh_token: "unused" });
    }
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + api.token);
    if (url.href === "https://api.amazonalexa.com/v1/alexaApiEndpoint") {
      return Response.json({ endpoints: api.endpoints }, { status: api.fail === "regional" ? 503 : 200 });
    }
    assert.equal(url.pathname, "/v1/users/~current/skills/" + portal.skillId + "/enablement");
    if (url.host === "api.amazonalexa.com") return Response.json({ code: "incorrectEndpoint" }, { status: 400 });
    assert.equal(url.host, "api.eu.amazonalexa.com");
    if (api.fail === method) return Response.json({ message: "private-message" }, { status: 503 });
    if (method === "DELETE") {
      api.linked = false;
      return new Response(null, { status: 200 });
    }
    if (method === "POST") {
      assert(!api.linked);
      const { stage, accountLinkRequest } = JSON.parse(String(options?.body));
      assert.equal(stage, portal.stage);
      const { type, redirectUri, authCode, authCodeVerifier } = accountLinkRequest;
      assert.equal(type, "AUTH_CODE");
      assert.equal(redirectUri, origin + "/portal/amazon");
      assert.notEqual(authCodeVerifier, api.pkce);
      api.requestCode = authCode;
      if (api.fail !== "skipRedeem") {
        // Alexa calls the real hosted HTTP token endpoint with the original
        // confidential-client credentials and the second PKCE verifier.
        const token = await send("/oauth/token", "", {
          grant_type: "authorization_code", code: authCode, redirect_uri: redirectUri, code_verifier: authCodeVerifier,
        }, { authorization: basic });
        assert.equal(token.status, 200);
        const body = JSON.parse(token.body);
        api.access = body.access_token;
        api.refresh = body.refresh_token;
        api.linked = true;
      }
    } else if (!api.linked) return new Response(null, { status: 404 });
    return Response.json({ skill: { id: portal.skillId, stage: api.stage }, user: { id: api.customer },
      accountLink: { status: "LINKED" }, status: api.fail === "pending" ? "ENABLING" : "ENABLED" },
    { status: method === "POST" ? 201 : 200 });
  };
  const identity = random();
  const directory = async (access: string) => {
    assert.equal(access, stats.access);
    const devices: DirectoryEntry[] = [
      { kind: "Gateway", name: "Bridge", home: "", room: "", gatewayId: "hub", homeId: "home",
        timezone: "Europe/Vienna", identity },
      { kind: "Rollladen", name: "West", room: "Bedroom", home: "", shutterId: "shade", identity,
        drive: { homeId: "home", bridgeId: "hub" } },
    ];
    return api.gateway ? devices.slice(0, api.shutters ? 2 : 1) : [];
  };
  const routes = hostedService(config, broker, provider, directory);
  const site = portalService({ ...config.alexa, brand: "Velux Smart Home Skill" }, portal, broker, provider,
    directory, true, transport);

  async function send(path: string, cookie = "", fields?: Record<string, string>, extra: Record<string, string> = {}) {
    const url = new URL(path, origin);
    const dispatch: typeof site = url.pathname.startsWith("/oauth/") ? routes.http : enabled ? site :
      async () => ({ statusCode: 404, headers: {}, cookies: [], body: "" });
    const response = await dispatch({
      version: "2.0", routeKey: "$default", isBase64Encoded: false,
      headers: { host: url.host, origin, "content-type": "application/x-www-form-urlencoded", ...extra },
      cookies: cookie ? [cookie] : [], rawPath: url.pathname, rawQueryString: url.search.slice(1),
      body: fields && new URLSearchParams(fields).toString(), requestContext: {
        http: { method: fields ? "POST" : "GET", path: url.pathname, protocol: "HTTP/2", sourceIp: "127.0.0.1",
          userAgent: "test" }, accountId: "test", apiId: "test", domainName: url.host, domainPrefix: "link",
        routeKey: "$default", requestId: "test", stage: "$default", time: "test", timeEpoch: 0,
      },
    });
    return { status: response.statusCode!, body: response.body ?? "", headers: response.headers ?? {},
      cookies: response.cookies ?? [], cookie: response.cookies?.[0]?.split(";")[0] ?? "",
      location: String(response.headers?.location ?? "") };
  }
  return { send, routes, broker, params, api, stats };
}
