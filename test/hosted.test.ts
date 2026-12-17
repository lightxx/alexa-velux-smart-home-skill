import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { DEVICE_NOTICE } from "../src/forms.js";
import { handler, hostedService } from "../src/lambda.js";
import { hash, random } from "../src/store.js";
import { createVeluxDirectory } from "../src/velux-directory.js";
import { basic, config, fixture, origin, redirect, testStore } from "./fixture.js";

const { store, close } = await testStore();
after(close);

const gateway = { type: "NXG", name: "Bridge", id: "private-hub-id" };
const window = { type: "NXO", velux_type: "window", name: "<Fenster>", room_id: "room-id", id: "private-window-id" };
const consent = "/oauth/consent";
const authorize = "/oauth/authorize";
const cancel = { action: "cancel" };
const directive = (token: string) => ({
  header: { namespace: "Alexa.Discovery", name: "Discover", payloadVersion: "3" },
  payload: { scope: { type: "BearerToken", token } },
});

async function openForm() {
  const { broker, provider, params, stats } = fixture(store);
  const verifier = random();
  params.set("code_challenge", hash(verifier));
  const reads: string[] = [];
  let read = async () => [gateway, window];
  const directory = createVeluxDirectory(async (url, options) => {
    assert.equal(url, "https://api.netatmo.com/api/homesdata");
    const authorization = new Headers(options?.headers).get("authorization");
    assert.equal(authorization, "Bearer " + stats.access);
    reads.push(stats.access);
    const modules = await read();
    return Response.json({ body: { homes: [{ modules, rooms: [{ id: "room-id", name: "Süd & West" }] }] } });
  });
  const routes = hostedService(config, broker, provider, directory);

  async function send(path: string, cookie = "", body?: URLSearchParams, headers: Record<string, string> = {}) {
    const url = new URL(path, origin);
    const result = await routes.http({
      version: "2.0", routeKey: "$default",
      headers: { host: url.host, origin, "content-type": "application/x-www-form-urlencoded", ...headers },
      requestContext: { http: { method: body ? "POST" : "GET", path: url.pathname, protocol: "HTTP/2",
        sourceIp: "127.0.0.1", userAgent: "test" }, accountId: "test", apiId: "test", domainName: url.host,
        domainPrefix: "link", routeKey: "$default", requestId: "test", stage: "$default", time: "test", timeEpoch: 0 },
      rawPath: url.pathname, rawQueryString: url.search.slice(1),
      cookies: [cookie], body: body?.toString(), isBase64Encoded: false,
    });
    return { status: result.statusCode, body: result.body ?? "", headers: result.headers ?? {},
      cookie: result.cookies?.[0] ?? "", location: String(result.headers?.location ?? "") };
  }
  const landing = await send("/oauth/authorize?" + params);
  assert.equal(landing.status, 200);
  assert.match(landing.body, /Weiter zu VELUX/);
  assert.match(landing.body, /type="checkbox"[^>]+required/);
  assert.doesNotMatch(landing.body, / checked|Testcode|alexa\/opaque|vendor\.example|password|username/i);
  const cookie = landing.cookie.split(";")[0]!;
  const key = /name="state" value="([\w-]{43})"/.exec(landing.body)![1]!;
  const accept = (values: Record<string, string> = { notice: DEVICE_NOTICE }, session = cookie,
                  headers?: Record<string, string>) =>
    send(authorize, session, new URLSearchParams({ state: key, ...values }), headers);
  const callback = (suffix = "code=vendor-code") => send("/oauth/callback?state=" + key + "&" + suffix, cookie);
  return { accept, callback, cookie, key, landing, params, reads, routes, send, stats, verifier,
    setRead: (next: typeof read) => { read = next; } };
}

async function start() {
  const app = await openForm();
  const { send, stats, params, verifier } = app;
  const accepted = await app.accept();
  assert.equal(accepted.status, 303);
  const url = new URL(accepted.location);
  assert.equal(url.origin, config.provider.issuer);
  const upstream = url.searchParams.get("state")!;
  stats.challenge = url.searchParams.get("code_challenge")!;
  assert.notEqual(stats.challenge, hash(verifier));
  assert.notEqual(upstream, params.get("state"));
  assert.equal(upstream, app.key);
  const token = (body: Record<string, string>, path = "/oauth/token") =>
    send(path, "", new URLSearchParams(body), { authorization: basic });
  const redeem = (code: string) => token({ code, grant_type: "authorization_code", code_verifier: verifier, redirect_uri: redirect });
  return { ...app, upstream, redeem, token };
}

async function pending() {
  const app = await start();
  const reply = await app.callback();
  assert.equal(reply.status, 303);
  assert.match(reply.location, /^\/oauth\/consent\?state=[\w-]{43}$/);
  const key = new URL(reply.location, origin).searchParams.get("state")!;
  assert.notEqual(key, app.upstream);
  const get = () => app.send(reply.location, app.cookie);
  const post = (values: Record<string, string>, cookie = app.cookie, headers?: Record<string, string>) =>
    app.send(consent, cookie, new URLSearchParams({ state: key, ...values }), headers);
  const review = async () => {
    const page = await get();
    assert.equal(page.status, 200);
    const proof = /name="proof" value="([\w-]{43})"/.exec(page.body)?.[1];
    assert(proof);
    return { page, confirm: { action: "confirm", proof } };
  };
  return { ...app, key, get, post, review, record: () => store.read("consent", hash(key)) };
}

test("unconfigured Lambda stops before sign-in and returns a generic discovery error", async t => {
  const previous = process.env.LINKING_SECRET_ARN;
  delete process.env.LINKING_SECRET_ARN;
  t.after(() => { if (previous !== undefined) process.env.LINKING_SECRET_ARN = previous; });
  const data = await handler({ directive: directive("private-bearer") });
  assert.equal(data.event.header.name, "ErrorResponse");
  assert.doesNotMatch(JSON.stringify(data), /private-bearer|VELUX directory/);
  const page = await handler({ requestContext: {}, rawPath: "/oauth/authorize" } as APIGatewayProxyEventV2);
  assert.equal(page.statusCode, 503);
  assert.equal(page.headers?.["cache-control"], "no-store");
  assert(!page.cookies && !page.headers?.location);
});

test("hosted login holds an encrypted grant until review, then discovers only opaque gateways", async () => {
  const app = await pending();
  assert.equal(app.stats.login, 1);
  assert.equal((await app.callback()).status, 400);
  assert.deepEqual(app.reads, []);
  const { page, confirm } = await app.review();
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.headers["referrer-policy"], "strict-origin");
  assert.match(String(page.headers["content-security-policy"]), /form-action 'self' https:\/\/alexa.example/);
  assert.doesNotMatch(page.body, /type="checkbox"|Testcode|vendor-code/);
  assert.match(page.body, /2 Geräte gefunden/);
  assert.match(page.body, /&lt;Fenster&gt;/);
  assert.match(page.body, /Süd &amp; West/);
  assert.doesNotMatch(page.body, /private-hub-id|private-window-id|room-id|<Fenster>|vendor-code/);
  assert(page.body.indexOf("Konto verknüpfen") < page.body.indexOf("<ul>"));
  assert.deepEqual(app.reads, [app.stats.access]);
  const row = await app.record();
  assert.equal(row?.data.notice, DEVICE_NOTICE);
  assert.equal(row?.data.proofHash, hash(confirm.proof));
  for (const secret of [app.stats.access, app.stats.refreshValue, app.params.get("state")!, app.cookie])
    assert(!(JSON.stringify(row) + page.body + app.landing.body).includes(secret));
  for (const value of ["Fenster", gateway.id, app.key, confirm.proof])
    assert(!JSON.stringify(row).includes(value));

  const replies = await Promise.all([app.post(confirm), app.post(confirm)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [303, 400]);
  const result = replies.find(r => r.status === 303)!;
  assert.match(result.cookie, /Max-Age=0/);
  assert.equal(await app.record(), undefined);
  const url = new URL(result.location);
  assert.equal(url.origin + url.pathname, redirect);
  assert.equal(url.searchParams.get("state"), app.params.get("state"));
  const code = url.searchParams.get("code")!;
  assert.notEqual(code, "vendor-code");
  const redeemed = await app.redeem(code);
  assert.equal(redeemed.status, 200);
  assert.equal((await app.redeem(code)).status, 400);
  const tokens = JSON.parse(redeemed.body);
  const { event } = await app.routes.discover(directive(tokens.access_token));
  assert.equal(event.header.name, "Discover.Response");
  assert("endpoints" in event.payload);
  assert.equal(event.payload.endpoints.length, 1);
  assert.deepEqual(event.payload.endpoints[0]?.displayCategories, ["HUB"]);
  assert.doesNotMatch(JSON.stringify(event), /private-hub-id|Bridge|Fenster|vendor-access/);

  app.stats.time += 10800;
  const renewed = await app.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(renewed.status, 200);
  assert.equal(app.stats.refresh, 0);
  const fresh = directive(JSON.parse(renewed.body).access_token);
  const after = await app.routes.discover(fresh);
  assert.deepEqual(after.event.payload, event.payload);
  assert.equal(app.stats.refresh, 1);
  assert.equal(app.reads.at(-1), app.stats.access);
  assert.equal((await app.token({ token: tokens.refresh_token }, "/oauth/revoke")).status, 200);
  assert.equal((await app.routes.discover(fresh)).event.header.name, "ErrorResponse");
  assert.equal(app.reads.length, 3);
});

test("the first page enforces one current acknowledgment before provider authorization", async () => {
  const app = await openForm();
  const { key, cookie, landing, accept, callback, send } = app;
  assert.equal(landing.headers["referrer-policy"], "strict-origin");
  assert.match(String(landing.headers["content-security-policy"]), /form-action 'self' https:\/\/vendor.example/);
  assert.equal((await callback()).status, 400);
  const pending = await store.read("flow", hash(key));
  assert(pending?.data.pendingUrl);
  assert.doesNotMatch(JSON.stringify(pending), /vendor\.example|opaque|code_challenge/);
  const valid = { notice: DEVICE_NOTICE };
  const invalid: Record<string, string>[] = [{}, { notice: "" }, { notice: "old" }, { ...valid, state: random() },
    { ...valid, password: "discard" }, { ...valid, username: "discard" }, { ...valid, redirect_uri: redirect }];
  for (const values of invalid) assert.equal((await accept(values)).status, 400);
  for (const browser of ["", "__Host-link=" + random()]) assert.equal((await accept(valid, browser)).status, 400);
  for (const origin of ["null", "", "https://foreign.example"])
    assert.equal((await accept(valid, cookie, { origin })).status, 400);
  assert.equal((await accept(valid, cookie, { "content-type": "text/plain" })).status, 400);
  const duplicate = new URLSearchParams({ state: key, ...valid });
  duplicate.append("notice", DEVICE_NOTICE);
  assert.equal((await send(authorize, cookie, duplicate)).status, 400);
  assert.equal((await send(authorize + "?extra=1", cookie, new URLSearchParams({ state: key, ...valid }))).status, 400);
  const results = await Promise.all([accept(), accept()]);
  assert.deepEqual(results.map(r => r.status).sort(), [303, 400]);
  assert.equal(new URL(results.find(r => r.status === 303)!.location).origin, config.provider.issuer);
  const after = await store.read("flow", hash(key));
  assert.equal(after?.data.pendingUrl, undefined);
  assert.equal(after?.data.notice, DEVICE_NOTICE);
  assert.equal(after?.expiresAt, pending.expiresAt);
  assert.equal((await accept()).status, 400);
  assert.equal(app.stats.login, 0);
  assert.deepEqual(app.reads, []);
});

test("canceling or timing out at the first page never starts a provider exchange", async () => {
  const app = await openForm();
  const canceled = await app.callback("error=access_denied");
  assert.equal(canceled.status, 302);
  assert.equal(new URL(canceled.location).searchParams.get("state"), app.params.get("state"));
  assert.equal(new URL(canceled.location).searchParams.get("error"), "access_denied");
  assert.equal((await app.accept()).status, 400);
  const expired = await openForm();
  expired.stats.time += 600;
  assert.equal((await expired.accept()).status, 400);
  assert.equal(app.stats.login + expired.stats.login, 0);
});

test("cross-origin submissions and early confirmation never read devices", async () => {
  const app = await pending();
  const other = "__Host-link=" + random();
  const invalid: Record<string, string>[] = [{ action: "preview" }, { ...cancel, password: "discard" },
    { action: "confirm", proof: random() }, { ...cancel, state: random() }, { action: "unknown" }];
  for (const input of invalid) assert.equal((await app.post(input)).status, 400);
  for (const cookie of ["", other]) {
    assert.equal((await app.send(consent + "?state=" + app.key, cookie)).status, 400);
    assert.equal((await app.post(cancel, cookie)).status, 400);
  }
  for (const origin of ["null", "", "https://foreign.example"])
    assert.equal((await app.post(cancel, app.cookie, { origin })).status, 400);
  assert.equal((await app.post(cancel, app.cookie, { "content-type": "text/plain" })).status, 400);
  assert.equal((await app.send(consent + "?state=" + app.key + "&action=confirm", app.cookie)).status, 400);
  const body = new URLSearchParams({ state: app.key, ...cancel });
  body.append("action", "cancel");
  assert.equal((await app.send(consent, app.cookie, body)).status, 400);
  assert.equal((await app.send(consent + "?state=x", app.cookie, body)).status, 400);
  assert.deepEqual(app.reads, []);
  const { confirm } = await app.review();
  assert.equal((await app.post(confirm, other)).status, 400);
  assert.equal((await app.post({ ...confirm, proof: random() })).status, 400);
  assert.equal((await app.post(cancel)).status, 303);
  assert.equal((await app.post(confirm)).status, 400);
  assert.equal(await app.record(), undefined);
});

test("cancel at provider or before preview returns Alexa state without a code or directory call", async () => {
  const first = await start(), second = await pending();
  for (const result of [await first.callback("error=access_denied"), await second.post(cancel)]) {
    const url = new URL(result.location);
    assert.equal(url.origin + url.pathname, redirect);
    assert.equal(url.searchParams.get("state"), first.params.get("state"));
    assert.equal(url.searchParams.get("error"), "access_denied");
    assert(!url.searchParams.has("code"));
  }
  assert.equal(first.stats.login, 0);
  assert.equal(await second.record(), undefined);
  assert.deepEqual(second.reads, []);
});

test("unavailable and empty results allow retry, invalidate old proofs and never issue a code", async () => {
  const app = await pending();
  const { confirm } = await app.review();
  app.setRead(async () => { throw new Error("sensitive-outage"); });
  const failure = await app.get();
  assert.match(failure.body, /role="alert"/);
  assert.doesNotMatch(failure.body, /sensitive-outage|Konto verknüpfen/);
  assert.equal((await app.post(confirm)).status, 400);
  app.setRead(async () => [window]);
  const empty = await app.get();
  assert.match(empty.body, /Kein Gateway/);
  assert.doesNotMatch(empty.body, /Konto verknüpfen/);
  app.setRead(async () => [gateway]);
  const latest = await app.review();
  assert.equal((await app.post(confirm)).status, 400);
  assert.equal((await app.post(latest.confirm)).status, 303);
  assert.equal(app.stats.login, 1);
});

test("the original deadline holds during a slow preview and after a successful review", async () => {
  const slow = await pending();
  slow.setRead(async () => { slow.stats.time += 600; return [gateway]; });
  assert.equal((await slow.get()).status, 400);
  const app = await pending();
  const { confirm } = await app.review();
  app.stats.time += 600;
  assert.equal((await app.post(confirm)).status, 400);
  assert.equal((await app.get()).status, 400);
});

test("cancellation during an in-flight lookup cannot restore the pending grant", async () => {
  const app = await pending();
  let cancellationStatus: number | undefined;
  app.setRead(async () => {
    cancellationStatus = (await app.post(cancel)).status;
    return [gateway];
  });
  const late = await app.get();
  assert.equal(cancellationStatus, 303);
  assert.equal(late.status, 400);
  assert.doesNotMatch(late.body, /Bridge|Konto verknüpfen/);
  assert.equal(await app.record(), undefined);
});
