import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { DEVICE_NOTICE } from "../src/forms.js";
import { handler, hostedService } from "../src/lambda.js";
import { createSceneSender, type SceneSender } from "../src/scenes.js";
import { hash, random } from "../src/store.js";
import { createVeluxDirectory } from "../src/velux-directory.js";
import { account, basic, config, fixture, origin, redirect, testStore } from "./fixture.js";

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

async function openForm(sendScene?: SceneSender, userId = random()) {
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
    return Response.json({ body: { user: { id: userId }, homes: [{ id: "private-home", timezone: "Europe/Vienna",
      modules, rooms: [{ id: "room-id", name: "Süd & West" }] }] } });
  });
  const routes = hostedService(config, broker, provider, directory, sendScene);

  async function send(path: string, cookie = "", body?: URLSearchParams, headers: Record<string, string> = {}) {
    const url = new URL(path, origin);
    const result = await routes.http({
      version: "2.0", routeKey: "$default",
      headers: { host: url.host, origin, "accept-language": "de-AT",
        "content-type": "application/x-www-form-urlencoded", ...headers },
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
  assert.match(landing.body, /Anmelden/);
  assert.match(landing.body, /type="password"/);
  assert.match(landing.body, /type="checkbox"[^>]+required/);
  assert.doesNotMatch(landing.body, / checked|Testcode|alexa\/opaque|vendor\.example|vendor-access|s3cret/i);
  const cookie = landing.cookie.split(";")[0]!;
  const key = /name="state" value="([\w-]{43})"/.exec(landing.body)![1]!;
  const credentials = { email: account.email, password: account.password, notice: DEVICE_NOTICE };
  const signIn = (values: Record<string, string> = credentials, session = cookie,
                  headers?: Record<string, string>) =>
    send(authorize, session, new URLSearchParams({ state: key, ...values }), headers);
  const callback = (suffix = "error=access_denied") => send("/oauth/callback?state=" + key + "&" + suffix, cookie);
  const token = (body: Record<string, string>, path = "/oauth/token") =>
    send(path, "", new URLSearchParams(body), { authorization: basic });
  const redeem = (code: string) => token({ code, grant_type: "authorization_code", code_verifier: verifier, redirect_uri: redirect });
  return { signIn, callback, cookie, key, landing, params, reads, routes, send, stats, verifier, token, redeem,
    setRead: (next: typeof read) => { read = next; } };
}

async function pending(sendScene?: SceneSender, userId?: string) {
  const app = await openForm(sendScene, userId);
  const reply = await app.signIn();
  assert.equal(reply.status, 303);
  assert.match(reply.location, /^\/oauth\/consent\?state=[\w-]{43}$/);
  const key = new URL(reply.location, origin).searchParams.get("state")!;
  assert.notEqual(key, app.key);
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

test("hosted login holds an encrypted grant until review and excludes roof windows from discovery", async () => {
  const app = await pending();
  assert.equal(app.stats.login, 1);
  assert.equal((await app.callback()).status, 400);
  assert.deepEqual(app.reads, []);
  const { page, confirm } = await app.review();
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.headers["referrer-policy"], "strict-origin");
  // The review page submits to this origin and is redirected on to Alexa, so form-action
  // must allow the Alexa origin or the browser blocks the return after confirm or cancel.
  assert.match(String(page.headers["content-security-policy"]), /form-action 'self' https:\/\/alexa\.example$/);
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
  assert.deepEqual(event.payload.endpoints, []);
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

test("an existing link discovers new shutters on the next request without relinking", async t => {
  const { broker, provider, stats } = fixture(store);
  const verifier = random();
  // Match a link created before the setup language was included in the sealed grant.
  const code = await broker.issueCode(redirect, hash(verifier), {
    access: stats.access, refresh: stats.refreshValue, expires: stats.time + 10800,
  });
  const grant = await broker.redeem(code, redirect, verifier);
  const modules: (typeof gateway | typeof window)[] = [
    gateway, window, { ...window, id: "private-blind", velux_type: "blind" },
  ];
  const directory = createVeluxDirectory(async (url, init) => {
    assert.equal(url, "https://api.netatmo.com/api/homesdata");
    assert.equal(init?.method, "POST");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + stats.access);
    return Response.json({ body: { homes: [{ id: "private-home", modules }] } });
  });
  const routes = hostedService(config, broker, provider, directory);
  const logs = t.mock.method(console, "info", () => {});
  const request = directive(grant.access_token);
  assert.deepEqual((await routes.discover(request)).event.payload, { endpoints: [] });
  modules.push({ ...window, id: "private-a", name: "West", velux_type: "shutter" },
    { ...window, id: "private-b", name: "", velux_type: "shutter" });
  const { event } = await routes.discover(request);
  assert.equal(event.header.name, "Discover.Response");
  assert("endpoints" in event.payload);
  const shutters = event.payload.endpoints;
  assert.deepEqual(shutters.map(e => e.friendlyName).sort(), ["Roller shutter", "West"]);
  for (const shutter of shutters) {
    assert.deepEqual(shutter.displayCategories, ["EXTERIOR_BLIND"]);
    assert.deepEqual(shutter.capabilities.map(c => c.interface), ["Alexa"]);
  }
  assert.doesNotMatch(JSON.stringify(event), /private-|vendor-|Fenster/);
  assert.deepEqual(logs.mock.calls.at(-1)?.arguments,
    ["hosted.discovery", JSON.stringify({ gateways: 0, shutters: 2, controllable: 0, inventoryGateways: 1, homesReusingIds: 0, unknownMotors: 0 })]);
  assert.deepEqual((await routes.discover(request)).event.payload, event.payload);
  assert.equal(stats.login, 0);
  assert.equal(stats.refresh, 0);
});

test("unnamed shutters keep the hosted confirmation language across refresh", async () => {
  const app = await pending();
  app.setRead(async () => [gateway, { ...window, velux_type: "shutter", name: "" }]);
  const { page, confirm } = await app.review();
  assert.match(page.body, /einzelnen Rollläden/);
  const result = await app.post(confirm);
  const tokens = JSON.parse((await app.redeem(new URL(result.location).searchParams.get("code")!)).body);
  const initial = await app.routes.discover(directive(tokens.access_token));
  assert("endpoints" in initial.event.payload);
  assert.equal(initial.event.payload.endpoints[0]?.friendlyName, "Rollladen");
  app.stats.time += 10800;
  const renewed = await app.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  const request = directive(JSON.parse(renewed.body).access_token);
  for (let i = 0; i < 2; i++)
    assert.deepEqual((await app.routes.discover(request)).event.payload, initial.event.payload);
  assert.equal(app.stats.refresh, 1);
});

test("the setup page enforces a current acknowledgment and credentials before sign-in", async () => {
  const app = await openForm();
  const { key, cookie, landing, signIn, send } = app;
  assert.equal(landing.headers["referrer-policy"], "strict-origin");
  assert.match(String(landing.headers["content-security-policy"]), /form-action 'self' https:\/\/alexa\.example$/);
  // A code at the callback belongs to the private pairing flow and is never exchanged here.
  assert.equal((await app.callback("code=vendor-code")).status, 400);
  const flow = await store.read("flow", hash(key));
  assert(flow && flow.data.attempts === undefined);
  assert.doesNotMatch(JSON.stringify(flow), /vendor\.example|opaque|code_challenge|s3cret|velux-user/);
  const creds = { email: account.email, password: account.password, notice: DEVICE_NOTICE };
  const invalid: Record<string, string>[] = [{}, { notice: DEVICE_NOTICE },
    { email: account.email, password: account.password }, { email: account.email, notice: DEVICE_NOTICE },
    { password: account.password, notice: DEVICE_NOTICE }, { ...creds, notice: "device-list-v2" },
    { ...creds, notice: "device-list-v3" },
    { ...creds, email: "has space" }, { ...creds, redirect_uri: redirect }];
  for (const values of invalid) assert.equal((await signIn(values)).status, 400);
  for (const browser of ["", "__Host-link=" + random()]) assert.equal((await signIn(creds, browser)).status, 400);
  for (const origin of ["null", "", "https://foreign.example"])
    assert.equal((await signIn(creds, cookie, { origin })).status, 400);
  assert.equal((await signIn(creds, cookie, { "content-type": "text/plain" })).status, 400);
  const duplicate = new URLSearchParams({ state: key, ...creds });
  duplicate.append("notice", DEVICE_NOTICE);
  assert.equal((await send(authorize, cookie, duplicate)).status, 400);
  assert.equal((await send(authorize + "?extra=1", cookie, new URLSearchParams({ state: key, ...creds }))).status, 400);
  assert.equal(app.stats.login, 0);
  const results = await Promise.all([signIn(), signIn()]);
  assert.deepEqual(results.map(r => r.status).sort(), [303, 400]);
  assert.match(results.find(r => r.status === 303)!.location, /^\/oauth\/consent\?state=[\w-]{43}$/);
  assert.equal(await store.read("flow", hash(key)), undefined);
  assert.equal((await signIn()).status, 400);
  assert.equal(app.stats.login, 1);
  assert.deepEqual(app.reads, []);
});

test("a rejected sign-in retries up to a limit, then ends the session instead of inviting more", async () => {
  const app = await openForm();
  app.stats.error = "invalid_grant"; // The provider rejects the credentials.
  // The first four rejections re-render the form so a typo can be corrected.
  for (let i = 0; i < 4; i++) {
    const failed = await app.signIn();
    assert.equal(failed.status, 200);
    assert.match(failed.body, /role="alert"/);
    assert.match(failed.body, /type="password"/);
    assert.doesNotMatch(failed.body, new RegExp(account.password + "|confidential|Konto verknüpfen"));
  }
  // The fifth rejection is the last allowed attempt: end the session, never offer a sixth form.
  const exhausted = await app.signIn();
  assert.equal(exhausted.status, 303);
  const url = new URL(exhausted.location);
  assert.equal(url.origin + url.pathname, redirect);
  assert.equal(url.searchParams.get("error"), "access_denied");
  assert(!url.searchParams.has("code"));
  assert.equal(app.stats.login, 0);
  // The session is over; a later submission is refused outright and never reaches VELUX.
  app.stats.error = "";
  assert.equal((await app.signIn()).status, 400);
  assert.equal(app.stats.login, 0);
});

test("a service failure shows no credential prompt and spends no attempts", async () => {
  const app = await openForm();
  // A client/scope misconfiguration (400), throttling (429) and an outage (503) must all
  // read as a service problem, not a wrong password, and must not leak the provider error.
  for (const [error, status] of [["invalid_client", 400], ["invalid_scope", 400], ["temporarily_unavailable", 429],
    ["server_error", 503]] as const) {
    app.stats.error = error;
    app.stats.status = status;
    const outage = await app.signIn();
    assert.equal(outage.status, 303);
    assert.equal(outage.location, "/oauth/unavailable?state=" + app.key);
    const result = await app.send(outage.location, app.cookie);
    assert.equal(result.status, 200);
    assert.match(result.body, /nicht möglich/);
    assert.doesNotMatch(result.body, /falsch|<form|<input|Zugangsdaten|Passwort|http-equiv/i);
    assert.match(result.body, /Zurück zu Alexa/);
    assert.doesNotMatch(result.body, new RegExp(error + "|confidential"));
    const flow = await store.read("flow", hash(app.key));
    assert(flow && flow.data.attempts === undefined);
  }
  assert.equal(app.stats.login, 0);
  // Once VELUX recovers, the same session signs in normally with no attempts spent.
  app.stats.error = "";
  app.stats.status = 0;
  assert.equal((await app.signIn()).status, 303);
  assert.equal(app.stats.login, 1);
});

test("the outage notice is a read-only page bound to the current browser and session", async () => {
  const app = await openForm();
  app.stats.error = "server_error";
  const { location } = await app.signIn();
  const before = await store.read("flow", hash(app.key));
  assert.equal((await app.send(location)).status, 400);
  assert.equal((await app.send(location, "__Host-link=" + random())).status, 400);
  assert.equal((await app.send(location + "&extra=1", app.cookie)).status, 400);
  assert.equal((await app.send(location, app.cookie, new URLSearchParams())).status, 404);
  const reload = await app.send(location, app.cookie);
  assert.equal(reload.status, 200);
  assert.equal(reload.headers["cache-control"], "no-store");
  assert.deepEqual(await store.read("flow", hash(app.key)), before);
  assert.equal((await app.callback()).status, 302);
  assert.equal((await app.send(location, app.cookie)).status, 400);
  assert.equal(app.stats.signInCalls, 1);
});

async function holdSubmission(app: Awaited<ReturnType<typeof openForm>>) {
  const arrived = new Promise<void>(resolve => { app.stats.onHold = resolve; });
  let release!: () => void;
  app.stats.hold = new Promise<void>(resolve => { release = resolve; });
  const pending = app.signIn();
  await arrived;
  return { pending, release };
}

test("duplicate submissions cannot spend the last attempt or cancel a pending success", async () => {
  for (const rejected of [0, 3, 4]) {
    const app = await openForm();
    app.stats.error = "invalid_grant";
    for (let i = 0; i < rejected; i++) assert.equal((await app.signIn()).status, 200);
    app.stats.error = "";
    const { pending, release } = await holdSubmission(app);
    app.stats.error = "invalid_grant";
    const before = await store.read("flow", hash(app.key));
    const duplicate = await app.signIn();
    release();
    const result = await pending;
    assert.equal(result.status, 303);
    assert.match(result.location, /^\/oauth\/consent\?state=[\w-]{43}$/);
    assert.equal(app.stats.signInCalls, rejected + 1);
    assert.equal(app.stats.login, 1);
    assert.equal(before?.data.attempts ?? 0, rejected);
    assert.equal(duplicate.status, 400);
    assert.equal(duplicate.cookie, "");
    assert.equal(duplicate.location, "");
    assert.doesNotMatch(duplicate.body, /<form|<input/);
    assert.equal(await store.read("flow", hash(app.key)), undefined);
  }
});

test("a delayed outage and a duplicate preserve the last attempt and the original deadline", async () => {
  const app = await openForm();
  app.stats.error = "invalid_grant";
  for (let i = 0; i < 4; i++) await app.signIn();
  const before = await store.read("flow", hash(app.key));
  assert.equal(before?.data.attempts, 4);
  app.stats.error = "server_error";
  const { pending, release } = await holdSubmission(app);
  app.stats.time += 2;
  app.stats.error = "invalid_grant";
  const duplicate = await app.signIn();
  release();
  const outage = await pending;
  assert.equal(outage.status, 303);
  assert.equal(outage.location, "/oauth/unavailable?state=" + app.key);
  const result = await app.send(outage.location, app.cookie);
  assert.match(result.body, /nicht möglich/);
  assert.doesNotMatch(result.body, /<input|<form|confidential/);
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.cookie, "");
  assert.equal(duplicate.location, "");
  assert.equal(app.stats.signInCalls, 5);
  const after = await store.read("flow", hash(app.key));
  assert.deepEqual(after?.data, before?.data);
  assert.equal(after?.expiresAt, before?.expiresAt);
  const rejected = await app.signIn();
  assert.equal(new URL(rejected.location).searchParams.get("error"), "access_denied");
  assert.equal(app.stats.signInCalls, 6);
  assert.equal(await store.read("flow", hash(app.key)), undefined);
});

test("cancellation and expiry supersede every kind of late sign-in result", async () => {
  for (const error of ["", "invalid_grant", "server_error"]) {
    for (const cancel of [true, false]) {
      const app = await openForm();
      app.stats.error = error;
      const { pending, release } = await holdSubmission(app);
      if (cancel) assert.equal((await app.callback()).status, 302);
      else app.stats.time += 600;
      release();
      const late = await pending;
      assert.equal(late.status, 400);
      assert.equal(late.location, "");
      assert.equal(late.cookie, "");
      assert.doesNotMatch(late.body, /<input|<form|confidential/);
      if (cancel) assert.equal(await store.read("flow", hash(app.key)), undefined);
      assert.equal((await app.signIn()).status, 400);
      assert.equal(app.stats.signInCalls, 1);
    }
  }
});

test("canceling or timing out at the setup page never starts a sign-in", async () => {
  const app = await openForm();
  const canceled = await app.callback("error=access_denied");
  assert.equal(canceled.status, 302);
  assert.equal(new URL(canceled.location).searchParams.get("state"), app.params.get("state"));
  assert.equal(new URL(canceled.location).searchParams.get("error"), "access_denied");
  assert.equal((await app.signIn()).status, 400);
  const expired = await openForm();
  expired.stats.time += 600;
  assert.equal((await expired.signIn()).status, 400);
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

test("cancel at sign-in or before preview returns Alexa state without a code or directory call", async () => {
  const first = await openForm(), second = await pending();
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

const activation = (token: string, endpointId: string) => ({
  header: { namespace: "Alexa.SceneController", name: "Activate", payloadVersion: "3",
    correlationToken: "a-correlation-token", messageId: random() },
  endpoint: { endpointId, scope: { type: "BearerToken", token } }, payload: {},
});
const shutters = Array.from({ length: 11 }, (_, i) =>
  ({ ...window, id: "private-shutter-" + i, velux_type: "shutter", name: "Rollo " + (i + 1) }));

test("consenting to native scenes adds two endpoints for 11 shutters and sends one gateway command per action", async t => {
  const calls: RequestInit[] = [];
  const send = createSceneSender("791304000", async (url, init) => {
    assert.equal(url, "https://app.velux-active.com/syncapi/v1/setstate");
    calls.push(init!);
    return Response.json({ status: "ok", body: { errors: [] } });
  });
  const app = await pending(send);
  app.setRead(async () => [gateway, ...shutters]);
  const { page, confirm } = await app.review();
  assert.match(page.body, /Morgenlicht.+Abendruhe.+Fenster/);
  assert.doesNotMatch(page.body, /private-| checked/);
  const scenes = /name="scenes" value="([^"]+)"/.exec(page.body)![1]!;
  assert.equal((await app.post({ ...confirm, scenes: "yes" })).status, 400);
  const ok = await app.post({ ...confirm, scenes });
  assert.equal(ok.status, 303);
  const tokens = JSON.parse((await app.redeem(new URL(ok.location).searchParams.get("code")!)).body);
  const logs = t.mock.method(console, "info", () => {});
  const discovery = await app.routes.discover(directive(tokens.access_token));
  assert("endpoints" in discovery.event.payload);
  const entries = discovery.event.payload.endpoints;
  assert.equal(entries.length, 13);
  assert(!entries.some(e => e.displayCategories.includes("HUB")));
  assert.equal(entries.filter(e => e.displayCategories.includes("EXTERIOR_BLIND")).length, 11);
  const actions = entries.filter(e => e.displayCategories.includes("SCENE_TRIGGER"));
  assert.deepEqual(actions.map(action => action.friendlyName), ["Morgenlicht", "Abendruhe"]);
  assert.deepEqual(actions[0]!.capabilities, [
    { type: "AlexaInterface", interface: "Alexa.SceneController", version: "3", supportsDeactivation: false },
    { type: "AlexaInterface", interface: "Alexa", version: "3" },
  ]);
  assert.doesNotMatch(JSON.stringify(discovery), /private-|wake_up|bedtime|vendor-|Europe/);
  assert.equal(calls.length, 0);
  assert.deepEqual(JSON.parse(logs.mock.calls.at(-1)!.arguments[1]),
    { gateways: 0, shutters: 11, controllable: 0, inventoryGateways: 1, homesReusingIds: 0,
      scenes: 2, scenesAvailable: true, unknownMotors: 0 });

  app.stats.time += 10800;
  const renewed = await app.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  const fresh = JSON.parse(renewed.body).access_token;
  for (const [i, action] of actions.entries()) {
    const request = activation(fresh, action.endpointId);
    const reply = await app.routes.activate(request);
    assert.equal(reply.event.header.name, "ActivationStarted");
    assert.equal(reply.event.header.namespace, request.header.namespace);
    assert.equal(reply.event.header.correlationToken, request.header.correlationToken);
    assert.deepEqual(reply.event.endpoint, { endpointId: action.endpointId });
    assert("timestamp" in reply.event.payload && Date.parse(reply.event.payload.timestamp));
    assert.deepEqual(reply.event.payload.cause, { type: "VOICE_INTERACTION" });
    assert.doesNotMatch(JSON.stringify(reply), /private-|BearerToken|vendor-|wake_up|bedtime/);
    const repeat = await app.routes.activate(request);
    assert.deepEqual(repeat.event.payload, reply.event.payload);
    assert.equal(calls.length, i + 1);
    const call = calls[i]!;
    assert.equal(call.redirect, "error");
    assert.equal(call.method, "POST");
    assert(call.signal instanceof AbortSignal);
    assert.equal(new Headers(call.headers).get("authorization"), "Bearer " + app.stats.access);
    assert.deepEqual(JSON.parse(String(call.body)), {
      app_type: "app_velux", app_version: "791304000", home: { id: "private-home",
        timezone: "Europe/Vienna", modules: [{ id: gateway.id, scenario: i ? "bedtime" : "wake_up" }] },
    });
  }
  assert.equal(app.stats.refresh, 1);
  assert.deepEqual((await app.routes.discover(directive(fresh))).event.payload, discovery.event.payload);
  app.setRead(async () => [{ ...gateway, id: "replacement" }, ...shutters]);
  const stale = activation(fresh, actions[0]!.endpointId);
  assert.equal((await app.routes.activate(stale)).event.header.name, "ErrorResponse");
  const after = await app.routes.discover(directive(fresh));
  assert("endpoints" in after.event.payload && after.event.payload.endpoints.length === 11);
  await app.token({ token: tokens.refresh_token }, "/oauth/revoke");
  app.setRead(async () => [gateway, ...shutters]);
  assert.equal((await app.routes.activate(stale)).event.header.name, "ErrorResponse");
  assert.doesNotMatch(JSON.stringify(logs.mock.calls.map(c => c.arguments)), /private-|BearerToken|vendor-|wake_up|bedtime/);
  assert.equal(calls.length, 2);
});

test("preview must offer native scenes and consent is optional even for an eligible account", async () => {
  let sends = 0;
  const app = await pending(async () => { sends++; });
  const original = await app.review();
  assert.doesNotMatch(original.page.body, /name="scenes"/);
  assert.equal((await app.post({ ...original.confirm, scenes: "velux-scenes-v1" })).status, 400);
  assert.equal((await app.post({ ...original.confirm, shutters: "velux-shutters-v1" })).status, 400);
  app.setRead(async () => [gateway, ...shutters]);
  const { confirm, page } = await app.review();
  assert.match(page.body, /name="scenes"/);
  const ok = await app.post(confirm);
  const tokens = JSON.parse((await app.redeem(new URL(ok.location).searchParams.get("code")!)).body);
  const discovery = await app.routes.discover(directive(tokens.access_token));
  assert("endpoints" in discovery.event.payload && discovery.event.payload.endpoints.length === 11);
  assert.equal((await app.routes.activate(activation(tokens.access_token, "scene-fake"))).event.header.name, "ErrorResponse");
  assert.equal(sends, 0);
});

test("the Alexa app grants independent shutter control only for the latest reviewed inventory", async () => {
  const accountId = random();
  let original: string[] | undefined;
  for (const controls of [false, true]) for (const scenes of [false, true]) {
    const app = await pending(async () => { assert.fail("unexpected scene"); }, accountId);
    app.setRead(async () => [gateway, ...shutters, window]);
    const { page, confirm } = await app.review();
    assert.match(page.body, /name="shutters" value="velux-shutters-v1"/);
    assert.doesNotMatch(page.body, / checked|private-/);
    assert.equal((await app.post({ ...confirm, shutters: "true" })).status, 400);
    const approved = await app.post({ ...confirm, ...(controls && { shutters: "velux-shutters-v1" }),
      ...(scenes && { scenes: "velux-scenes-v1" }) });
    assert.equal(approved.status, 303);
    const reply = await app.redeem(new URL(approved.location).searchParams.get("code")!);
    const inspect = async (sceneCount: number) => {
      const { event } = await app.routes.discover(directive(JSON.parse(reply.body).access_token));
      assert("endpoints" in event.payload);
      const devices = event.payload.endpoints.filter(e => e.displayCategories.includes("EXTERIOR_BLIND"));
      assert.equal(devices.length, 11);
      const controllable = devices.filter(d => d.capabilities.some(c => c.interface === "Alexa.RangeController")).length;
      assert.equal(event.payload.endpoints.length, 11 + sceneCount + (controllable ? 12 : 0));
      const ids = devices.map(d => d.endpointId);
      original ??= ids;
      assert.deepEqual(ids, original);
      return controllable;
    };
    assert.equal(await inspect(scenes ? 2 : 0), controls ? 11 : 0);
    app.setRead(async () => [{ ...gateway, id: "replacement" }, ...shutters]);
    assert.equal(await inspect(0), 0);
  }
});

test("relinking reuses all shutter and scene IDs but requires fresh consent and tokens", async t => {
  const accountId = random();
  const logs = t.mock.method(console, "info", () => {});
  const actions: string[] = [];
  async function connect(optIn: boolean, userId = accountId, language = "de-AT") {
    // Simulate cold starts with a new broker and provider, sharing only the table.
    const app = await pending(async (_access, _target, scenario) => { actions.push(scenario); }, userId);
    app.setRead(async () => [gateway, ...shutters]);
    const { page, confirm } = await app.review();
    assert(!page.body.includes(userId));
    const scenes = /name="scenes" value="([^"]+)"/.exec(page.body)![1]!;
    const ok = await app.post({ ...confirm, ...(optIn && { scenes }) }, app.cookie, { "accept-language": language });
    const tokens = JSON.parse((await app.redeem(new URL(ok.location).searchParams.get("code")!)).body);
    const discover = () => app.routes.discover(directive(tokens.access_token));
    const { event } = await discover();
    assert("endpoints" in event.payload);
    assert(!JSON.stringify(event.payload).includes(userId));
    const names = event.payload.endpoints.filter(e => e.displayCategories.includes("SCENE_TRIGGER")).map(e => e.friendlyName);
    assert.deepEqual(names, optIn ? ["Morgenlicht", "Abendruhe"] : []);
    const ids = event.payload.endpoints.map(e => e.endpointId);
    assert.equal(new Set(ids).size, optIn ? 13 : 11);
    assert(!ids.some(id => id.startsWith("gateway-")));
    return {
      ids, discover, tokens,
      activate: (id: string) => app.routes.activate(activation(tokens.access_token, id)),
      unlink: () => app.token({ token: tokens.refresh_token }, "/oauth/revoke"),
    };
  }
  const first = await connect(true);
  const morning = first.ids[11]!;
  assert.equal((await first.unlink()).status, 200);
  const readOnly = await connect(false);
  assert.deepEqual(readOnly.ids, first.ids.slice(0, 11));
  assert.equal((await readOnly.activate(morning)).event.header.name, "ErrorResponse");
  await readOnly.unlink();
  const relinked = await connect(true, accountId, "en-GB");
  assert.deepEqual(relinked.ids, first.ids);
  assert.notEqual(relinked.tokens.access_token, first.tokens.access_token);
  assert.notEqual(relinked.tokens.refresh_token, first.tokens.refresh_token);
  assert.equal(JSON.parse(logs.mock.calls.at(-1)!.arguments[1]).homesReusingIds, 1);
  assert.equal((await first.discover()).event.header.name, "ErrorResponse");
  assert.equal((await first.activate(morning)).event.header.name, "ErrorResponse");
  const other = await connect(true, random());
  assert(other.ids.every(id => !first.ids.includes(id)));
  assert.equal((await other.activate(morning)).event.header.name, "ErrorResponse");
  assert.deepEqual(actions, []);
  assert.equal((await relinked.activate(morning)).event.header.name, "ActivationStarted");
  assert.deepEqual(actions, ["wake_up"]);
});
