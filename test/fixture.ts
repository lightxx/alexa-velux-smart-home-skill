import { strict as assert } from "node:assert";
import { DynamoDBClient, CreateTableCommand } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { Broker } from "../src/broker.js";
import { DEVICE_NOTICE, Linking } from "../src/http.js";
import { HostedConsent } from "../src/consent.js";
import { Provider } from "../src/provider.js";
import { DynamoStore } from "../src/aws.js";
import { hash, nowSeconds, random, type Store } from "../src/store.js";
import { EphemeralVault, MemoryStore } from "./local.js";

export const config = {
  alexa: { origin: "https://link.example", brand: "Roof", clientId: "test-client",
    clientSecret: random(), redirects: ["https://alexa.example/callback"] },
  provider: { issuer: "https://vendor.example", authorize: "https://vendor.example/consent",
    token: "https://vendor.example/token", clientId: "vendor-client", clientSecret: random(), scope: "read" },
};
export const basic = "Basic " + Buffer.from(config.alexa.clientId + ":" + config.alexa.clientSecret).toString("base64");
export const origin = config.alexa.origin;
export const redirect = config.alexa.redirects[0]!;
export const dynamo = process.env.DYNAMO_TEST_ENDPOINT;
export async function testStore() {
  if (!dynamo) return { store: new MemoryStore(), close() {} };
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(dynamo)) throw new Error("Local DynamoDB only");
  const db = new DynamoDBClient({ endpoint: dynamo, region: "eu-west-1",
    credentials: { accessKeyId: "local", secretAccessKey: "local" } });
  const TableName = "link-test-" + random();
  await db.send(new CreateTableCommand({ TableName, BillingMode: "PAY_PER_REQUEST",
    KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }], AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }],
  }));
  return { store: new DynamoStore(DynamoDBDocumentClient.from(db), TableName), close() { db.destroy(); } };
}

export function fixture(store: Store) {
  const stats = { login: 0, refresh: 0, time: nowSeconds(), error: "", rotate: true, challenge: "",
    refreshValue: "vendor-refresh-" + random(), access: "vendor-access-" + random() };
  const initial = stats.refreshValue;
  const now = () => stats.time;
  const transport: typeof fetch = async (target, options) => {
    assert.equal(target, config.provider.token);
    assert.equal(options?.redirect, "manual");
    const body = new URLSearchParams(String(options?.body));
    assert.equal(body.get("client_secret"), config.provider.clientSecret);
    if (body.get("grant_type") === "authorization_code") {
      assert.equal(body.get("code"), "vendor-code");
      assert.equal(body.get("redirect_uri"), origin + "/oauth/callback");
      assert.equal(hash(body.get("code_verifier")!), stats.challenge);
      stats.login++;
    } else {
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), stats.refreshValue);
      stats.refresh++;
      if (stats.error) return Response.json({ error: stats.error, error_description: "confidential" },
        { status: stats.error === "invalid_grant" ? 400 : 503 });
      stats.access = "vendor-renewal-" + random();
      if (stats.rotate) stats.refreshValue = random();
    }
    return Response.json({ token_type: "Bearer", access_token: stats.access, expires_in: 10800,
      refresh_token: stats.refreshValue, scope: "read" });
  };
  const provider = new Provider(config.provider, now, transport);
  const vault = new EphemeralVault();
  const broker = new Broker(store, vault, provider, now);
  const consent = new HostedConsent(config.alexa, broker, async () => [
    { kind: "Gateway", name: "Test", gatewayId: "synthetic-hub", home: "", room: "" },
  ]);
  const app = new Linking(config.alexa, broker, provider, consent);
  const verifier = random();
  const params = new URLSearchParams({ client_id: config.alexa.clientId,
    redirect_uri: redirect, state: "alexa/opaque+state==", response_type: "code",
    code_challenge_method: "S256", code_challenge: hash(verifier), scope: "devices" });
  const authorize = () => app.handle(new Request(origin + "/oauth/authorize?" + params));
  async function begin() {
    const page = await authorize();
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const session = page.headers.get("set-cookie")!;
    assert.match(session, /HttpOnly; Secure; SameSite=Lax/);
    const html = await page.text();
    assert.doesNotMatch(html, /password|alexa\/opaque|vendor\.example/i);
    const cookie = session.split(";")[0]!;
    const key = /name="state" value="([\w-]{43})"/.exec(html)![1]!;
    const accepted = await app.handle(new Request(origin + "/oauth/authorize", {
      method: "POST", headers: { origin, cookie }, body: new URLSearchParams({ state: key, notice: DEVICE_NOTICE }),
    }));
    assert.equal(accepted.status, 303);
    const url = new URL(accepted.headers.get("location")!);
    assert.equal(url.origin, config.provider.issuer);
    const state = url.searchParams.get("state")!;
    assert.notEqual(state, params.get("state"));
    stats.challenge = url.searchParams.get("code_challenge")!;
    assert.notEqual(stats.challenge, hash(verifier));
    const query = new URLSearchParams({ state, code: "vendor-code" });
    const callback = (value = cookie) => app.handle(new Request(origin + "/oauth/callback?" + query,
      { headers: { cookie: value } }));
    return { callback, query, cookie };
  }
  async function grant() {
    const { callback, cookie } = await begin();
    const result = await callback();
    assert.equal(result.status, 303);
    const review = new URL(result.headers.get("location")!, origin);
    assert.equal(review.pathname, "/oauth/consent");
    const state = review.searchParams.get("state")!;
    const submit = (values: Record<string, string>) => app.handle(new Request(origin + review.pathname, {
      method: "POST", headers: { origin, cookie }, body: new URLSearchParams({ state, ...values }),
    }));
    const preview = await app.handle(new Request(review, { headers: { cookie } }));
    const proof = /name="proof" value="([\w-]{43})"/.exec(await preview.text())?.[1];
    assert(proof);
    const response = await submit({ action: "confirm", proof });
    assert.equal(response.status, 303);
    const location = new URL(response.headers.get("location")!);
    assert.equal(location.origin + location.pathname, redirect);
    assert.equal(location.searchParams.get("state"), params.get("state"));
    return { grant_type: "authorization_code", code: location.searchParams.get("code")!,
      redirect_uri: redirect, code_verifier: verifier };
  }
  const post = (body: Record<string, string>, auth = basic, route = "token") =>
    app.handle(new Request(origin + "/oauth/" + route, {
      method: "POST", headers: { authorization: auth }, body: new URLSearchParams(body),
    }));
  const link = async () => {
    const result = await post(await grant());
    assert.equal(result.status, 200);
    return await result.json() as { access_token: string; refresh_token: string; expires_in: number };
  };
  return { params, stats, initial, app, broker, provider, consent, begin, authorize, grant, post, link, vault };
}
