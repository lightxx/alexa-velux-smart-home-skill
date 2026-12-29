import { strict as assert } from "node:assert";
import { KMSClient, EncryptCommand, DecryptCommand } from "@aws-sdk/client-kms";
import { KmsVault } from "../src/aws.js";
import { after, test } from "node:test";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { fixture, testStore, dynamo, config, basic, redirect, origin, account } from "./fixture.js";
import { Broker, InvalidGrant, TemporarilyUnavailable } from "../src/broker.js";
import { hash, random, row } from "../src/store.js";
import { handler } from "../src/lambda.js";
import { service } from "../src/service.js";
import { MemoryStore } from "./local.js";
import { DevelopmentPairing } from "../src/pairing.js";
import { DEVICE_NOTICE, Linking } from "../src/http.js";
import { discover, gateways } from "../src/development.js";
import { inventory } from "../src/inventory.js";
import { Provider, Relink, SignInRejected, UnusableGrant } from "../src/provider.js";

const { store, close } = await testStore();
after(close);
console.log("Auth storage:", dynamo ? "DynamoDB Local" : "memory");
const inspect = async (id: string, access: string) => ({ id, access });

const homes = [{ name: "Home A", rooms: [{ id: "room-id", name: "Küche & Bad", module_ids: ["shade-id"] }],
  modules: [
    { type: "NXG", id: "hub-id", name: "VELUX Gateway" },
    { type: "NXO", id: "window-id", name: "<Fenster>", room_id: "room-id", velux_type: "window" },
    { type: "NXO", id: "shade-id", name: "Süd", velux_type: "shutter" },
    { type: "NXO", id: "shade-id", name: "Duplicate" },
    { type: "NXO", id: "other-id", name: "other-id" },
    { type: "NXS", id: "sensor-id" }, { type: "NXD", id: "switch-id" },
    { type: "NATherm1", id: "thermostat-id", name: "Exclude me" },
  ] }];

async function inviteFixture() {
  const { broker, vault, params, stats, link } = fixture(store);
  const old = await link();
  const prior = await broker.withAccess(old.access_token, inspect);
  const oldRow = await broker.read("link", prior.id);
  const digits = BigInt("0x" + Buffer.from(random(), "base64url").toString("hex")).toString().slice(-16);
  const ticket = row("invite", hash(digits), stats.time + 600, { link: prior.id, version: oldRow.version });
  assert(await store.commit({ after: ticket }));
  const result = { status: 200, homes, reads: 0 };
  const pair = new DevelopmentPairing(store, vault, broker.now, access => inventory(access, async (_, options) => {
    result.reads++;
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + stats.access);
    return Response.json({ body: { homes: result.homes } }, { status: result.status });
  }));
  const linking = new Linking(config.alexa, broker, pair);
  const origin = config.alexa.origin;
  const verifier = random();
  params.set("code_challenge", hash(verifier));
  const language = { "accept-language": "de-AT" };
  const open = async () => {
    const page = await linking.handle(new Request(origin + "/oauth/authorize?" + params, { headers: language }));
    assert.equal(page.headers.get("referrer-policy"), "strict-origin");
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const html = await page.text();
    const state = /name="state" value="([^"]+)"/.exec(html)![1]!;
    assert.doesNotMatch(html, /type="password"|Konto verknüpfen|Küche|Süd|Mac|Computer|<details>/);
    assert.equal((html.match(/<input /g) ?? []).length, 3);
    assert.match(html, /VELUX-Nutzungsbedingungen/);
    const form = (body: URLSearchParams, override = {}) => linking.handle(new Request(origin + "/oauth/callback", {
      method: "POST", headers: { cookie, origin, ...language, "content-type": "application/x-www-form-urlencoded", ...override },
      body,
    }));
    const submit = (invite = digits, override = {}, extra = {}) =>
      form(new URLSearchParams({ state, invite, notice: DEVICE_NOTICE, ...extra }), override);
    const visit = (action = "code=confirm") => linking.handle(new Request(
      origin + "/oauth/callback?state=" + state + "&" + action, { headers: { cookie, ...language } }));
    return { submit, visit, form, state };
  };
  return { old, digits, broker, stats, result, verifier, open, ...await open() };
}

test("the device notice is mandatory before claiming an invite, reading devices or linking", async () => {
  const { digits, form, state, result, visit, submit } = await inviteFixture();
  for (const values of [[], [""], ["false"], ["device-list-v1"], ["device-list-v3"], [DEVICE_NOTICE, DEVICE_NOTICE]]) {
    const body = new URLSearchParams({ state, invite: digits });
    for (const value of values) body.append("notice", value);
    const response = await form(body);
    assert.equal(response.status, 400);
    assert(!response.headers.has("location"));
    assert(!(await response.text()).includes(digits));
  }
  assert.doesNotMatch(await (await visit()).text(), /Konto verknüpfen/);
  assert.equal(result.reads, 0);
  assert(await store.read("invite", hash(digits)));
  assert.match(await (await submit()).text(), /6 Geräte gefunden/);
  assert.equal(result.reads, 1);
  const pairing = await store.read("pairing", hash(state));
  assert.equal(pairing?.data.notice, DEVICE_NOTICE);
  assert(await store.commit({ before: pairing!, after: row("pairing", hash(state), pairing!.expiresAt,
    { ...pairing!.data, notice: "outdated" }) }));
  assert.equal((await visit()).status, 400);
  assert.equal(result.reads, 1);
});

test("canceling before acknowledgment leaves the invite and the existing link intact", async () => {
  const { digits, result, visit, broker, old, stats } = await inviteFixture();
  const cancel = await visit("error=access_denied");
  assert.equal(cancel.status, 302);
  assert.equal(new URL(cancel.headers.get("location")!).searchParams.get("error"), "access_denied");
  assert.equal(result.reads, 0);
  assert(await store.read("invite", hash(digits)));
  assert.equal((await broker.withAccess(old.access_token, inspect)).access, stats.access);
});

test("single-use relink shows the action before escaped VELUX devices, then transfers one grant at PKCE redemption", async () => {
  const { submit, visit, open, old, broker, digits, stats, verifier, result } = await inviteFixture();
  assert.equal((await submit(digits, { origin: "https://wrong.example" })).status, 400);
  assert.equal((await submit(digits, { origin: "null" })).status, 400);
  assert.equal((await submit(digits, { cookie: "__Host-link=" + random() })).status, 400);
  assert.equal((await submit(digits, {}, { password: "no" })).status, 400);
  assert.match(await (await submit("wrong")).text(), /ungültig/);
  assert.doesNotMatch(await (await visit()).text(), /Konto verknüpfen/);
  assert.equal(result.reads, 0);
  const response = await submit(digits.match(/.{4}/g)!.join(" "));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "strict-origin");
  const html = await response.text();
  assert.match(html, /6 Geräte gefunden/);
  assert.match(html, /Konto verknüpfen[\s\S]*<ul>/);
  assert.match(html, /&lt;Fenster&gt;/);
  assert.match(html, /Küche &amp; Bad · Dachfenster/);
  assert.match(html, /Küche &amp; Bad · Rollladen/);
  assert.match(html, /Antrieb/);
  assert.match(html, /Abwesenheitsschalter/);
  assert.match(html, /Raumklimasensor/);
  assert.doesNotMatch(html, /-id|Exclude me|Duplicate|<Fenster>|vendor-|Home A/);
  assert(!html.includes(digits));
  assert.match(await (await (await open()).submit()).text(), /bereits verwendet/);
  assert.equal(result.reads, 1);
  const location = new URL((await visit()).headers.get("location")!);
  assert.equal((await visit()).status, 400);
  const code = location.searchParams.get("code")!;
  await assert.rejects(broker.redeem(code, redirect, random()), InvalidGrant);
  assert.equal((await broker.withAccess(old.access_token, inspect)).access, stats.access);
  const grant = await broker.redeem(code, redirect, verifier);
  await assert.rejects(broker.renew(old.refresh_token), InvalidGrant);
  await assert.rejects(broker.withAccess(old.access_token, inspect), InvalidGrant);
  assert.equal((await broker.withAccess(grant.access_token, inspect)).access, stats.access);
  assert.equal(stats.login, 1);
  await broker.revoke(grant.refresh_token);
});

test("errors and missing gateways allow retry, cancellation keeps the original authorization", async () => {
  const { submit, visit, result, old, stats, broker } = await inviteFixture();
  result.status = 503;
  assert.match(await (await submit()).text(), /Erneut versuchen/);
  result.status = 200;
  result.homes = [];
  const empty = await (await visit()).text();
  assert.match(empty, /Keine Geräte gefunden/);
  assert.doesNotMatch(empty, /Konto verknüpfen/);
  result.homes = homes;
  assert.match(await (await visit("code=review")).text(), /6 Geräte gefunden/);
  const response = await visit("error=access_denied");
  assert.equal(new URL(response.headers.get("location")!).searchParams.get("error"), "access_denied");
  assert.equal((await visit()).status, 400);
  assert.equal((await broker.withAccess(old.access_token, inspect)).access, stats.access);
});

test("only one phone can claim a test code, even when requests arrive together", async () => {
  const { open, submit, result } = await inviteFixture();
  const second = await open();
  const responses = await Promise.all([submit(), second.submit()]);
  const views = await Promise.all(responses.map(r => r.text()));
  assert.equal(views.filter(s => s.includes("Konto verknüpfen")).length, 1);
  assert.equal(views.filter(s => s.includes("bereits verwendet")).length, 1);
  assert.equal(result.reads, 1);
});

test("an expired invite cannot be used with a fresh browser session", async () => {
  const { open, stats, result } = await inviteFixture();
  stats.time += 600;
  assert.match(await (await (await open()).submit()).text(), /abgelaufen/);
  assert.equal(result.reads, 0);
});

test("revocation during a test transfer cannot restore a previous authorization", async () => {
  const { submit, visit, broker, old, verifier } = await inviteFixture();
  await submit();
  const code = new URL((await visit()).headers.get("location")!).searchParams.get("code")!;
  await broker.revoke(old.refresh_token);
  await assert.rejects(broker.redeem(code, redirect, verifier), InvalidGrant);
});

test("discovery returns only an opaque gateway identifier and never moves a device", async () => {
  const { broker, link, stats } = fixture(store);
  const grant = await link();
  let requests = 0;
  const read = (id: string, token: string) => gateways(id, token, async (url, options) => {
    requests++;
    assert.equal(url, "https://api.netatmo.com/api/homesdata");
    assert.equal(options?.redirect, "error");
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + stats.access);
    return Response.json({ body: { homes: [{ modules: [{ id: "private-hub", type: "NXG" },
      { id: "private-shutter", type: "NXO", velux_type: "shutter" }] }] } });
  });
  const header = { namespace: "Alexa.Discovery", name: "Discover", payloadVersion: "3" };
  const payload = { scope: { type: "BearerToken", token: grant.access_token } };
  const result = await discover({ header, payload }, broker, read);
  assert.equal(result.event.header.name, "Discover.Response");
  assert.deepEqual((result.event.payload as { endpoints: { displayCategories: string[] }[] })
    .endpoints.map(e => e.displayCategories), [["HUB"]]);
  assert.doesNotMatch(JSON.stringify(result), /private-|vendor-access/);
  assert(!JSON.stringify(result).includes(grant.access_token));
  await discover({ header: { ...header, name: "TurnOn" }, payload }, broker, read);
  await broker.revoke(grant.access_token);
  assert.equal((await discover({ header, payload }, broker, read)).event.header.name, "ErrorResponse");
  assert.equal(requests, 1);
});

test("complete OAuth round trip, no provider grants in Alexa response or storage plaintext", async () => {
  const { link, stats, broker } = fixture(store);
  const grant = await link();
  assert.equal(grant.expires_in, 3600);
  assert.notEqual(grant.access_token, stats.access);
  assert.notEqual(grant.refresh_token, stats.refreshValue);
  const { id, access } = await broker.withAccess(grant.access_token, inspect);
  assert.equal(access, stats.access);
  assert.equal(stats.login, 1);
  const data = store instanceof MemoryStore ? [...store.rows.values()] :
    [await store.read("link", id), await store.read("access", hash(grant.access_token)),
      await store.read("refresh", hash(grant.refresh_token))];
  for (const secret of [grant.access_token, grant.refresh_token, stats.access, stats.refreshValue])
    assert(!JSON.stringify(data).includes(secret));
});

test("reject unregistered redirects, missing state, duplicate fields, unknown clients and weak PKCE", async () => {
  for (const [k,v] of Object.entries({ redirect_uri: redirect + "/other", response_type: "token", scope: "all",
    state: "", code_challenge_method: "plain", code_challenge: "short", client_id: "other" })) {
    const { authorize, params } = fixture(store);
    params.set(k, v);
    const response = await authorize();
    assert.equal(response.status, 400);
    assert(!response.headers.has("location"));
  }
  const { authorize, params } = fixture(store);
  params.append("redirect_uri", redirect);
  assert.equal((await authorize()).status, 400);
});

test("the HTTP service refuses missing or mixed account review modes", () => {
  const { broker, provider, consent, vault } = fixture(store);
  const pairing = new DevelopmentPairing(store, vault, broker.now);
  assert.throws(() => service(config, broker, provider), /account review/);
  assert.throws(() => service(config, broker, pairing, consent), /account review/);
});

test("sign-in binds the browser cookie, separate state and one-use session", async () => {
  const { begin, stats } = fixture(store);
  const { signIn } = await begin();
  assert.equal((await signIn(undefined, "")).status, 400);
  assert.equal((await signIn(undefined, "__Host-link=" + random())).status, 400);
  assert.equal((await signIn({ email: account.email, password: account.password,
    notice: DEVICE_NOTICE, state: random() })).status, 400);
  assert.equal(stats.login, 0);
  const result = await signIn();
  assert.equal(result.status, 303);
  assert.equal(new URL(result.headers.get("location")!, origin).pathname, "/oauth/consent");
  assert.equal((await signIn()).status, 400);
  assert.equal(stats.login, 1);
});

test("cancellation at the setup page returns only the original state and denial", async () => {
  const { begin, stats, params, app } = fixture(store);
  const { key, cookie } = await begin();
  const query = new URLSearchParams({ state: key, error: "access_denied", error_description: "sensitive" });
  const result = await app.handle(new Request(origin + "/oauth/callback?" + query, { headers: { cookie } }));
  const location = new URL(result.headers.get("location")!);
  assert.deepEqual(Object.fromEntries(location.searchParams), { state: params.get("state"), error: "access_denied" });
  assert.equal(stats.login, 0);
});

test("token endpoint authenticates client, enforces verifier, redirect, and single redemption under contention", async () => {
  const { grant, post } = fixture(store);
  const data = await grant();
  assert.equal((await post(data, "Basic fake")).status, 401);
  assert.equal((await post({ ...data, code_verifier: random() })).status, 400);
  assert.equal((await post({ ...data, redirect_uri: redirect + "bad" })).status, 400);
  const codes = await Promise.all([post(data), post(data), post(data)]);
  assert.deepEqual(codes.map(r => r.status).sort(), [200, 400, 400]);
  assert.equal((await post(data)).status, 400);
  assert.equal((await post({ grant_type: "password", password: "example" })).status, 400);
});

test("explicit expiry even if DynamoDB TTL has not deleted the record", async () => {
  const { begin, grant, post, link, broker, stats } = fixture(store);
  const { signIn } = await begin();
  stats.time += 600;
  assert.equal((await signIn()).status, 400);
  const expired = await grant();
  stats.time += 120;
  assert.equal((await post(expired)).status, 400);
  const tokens = await link();
  stats.time += tokens.expires_in;
  await assert.rejects(broker.withAccess(tokens.access_token, inspect), InvalidGrant);
  const renewal = { grant_type: "refresh_token", refresh_token: tokens.refresh_token };
  assert.equal((await post(renewal)).status, 200);
  stats.time += 365 * 86400;
  assert.equal((await post(renewal)).status, 400);
});

test("fresh brokers can read the original and rotated provider grant from encrypted storage", async () => {
  const { link, vault, provider, stats, initial } = fixture(store);
  const fresh = () => new Broker(store, vault, provider, () => stats.time);
  let alexa = await link();
  const { id } = await fresh().withAccess(alexa.access_token, inspect);
  for (let generation = 0; generation <= 2; generation++) {
    if (generation) {
      stats.time += 10800;
      alexa = await fresh().renew(alexa.refresh_token);
    }
    const current = await fresh().withAccess(alexa.access_token, inspect);
    assert.equal(current.id, id);
    assert.equal(current.access, stats.access);
    assert.equal(stats.refresh, generation);
    if (generation) assert.notEqual(stats.refreshValue, initial);
    const saved = await fresh().read("link", id);
    for (const secret of [initial, stats.access, stats.refreshValue, alexa.access_token, alexa.refresh_token])
      assert(!JSON.stringify(saved).includes(secret));
    assert.deepEqual(JSON.parse(await vault.open("provider", id, saved.data.sealed)), {
      access: stats.access, refresh: stats.refreshValue, expires: stats.time + 10800, language: "en",
    });
  }
});

for (const rotate of [true, false]) {
  test("parallel commands share one provider refresh, rotation=" + rotate, async () => {
    const { stats, broker, link, initial } = fixture(store);
    stats.rotate = rotate;
    const tokens = await link();
    stats.time += 10750;
    const grant = await broker.renew(tokens.refresh_token);
    const calls = await Promise.all(Array.from({ length: 5 }, () => broker.withAccess(grant.access_token, inspect)));
    assert.equal(stats.refresh, 1);
    assert.equal(stats.refreshValue !== initial, rotate);
    assert(calls.every(c => c.access === stats.access));
    stats.time += 10750;
    const second = await broker.renew(grant.refresh_token);
    assert.equal((await broker.withAccess(second.access_token, inspect)).access, stats.access);
    assert.equal(stats.refresh, 2);
  });
}

test("revoke removes one encrypted grant and invalidates every token in its family", async () => {
  const a = fixture(store), b = fixture(store);
  const left = await a.link(), right = await b.link();
  const next = await a.broker.renew(left.refresh_token);
  const { id } = await a.broker.withAccess(left.access_token, inspect);
  assert.notEqual(id, (await b.broker.withAccess(right.access_token, inspect)).id);
  for (let i = 0; i < 2; i++)
    assert.equal((await a.post({ token: left.refresh_token }, basic, "revoke")).status, 200);
  assert.equal(await store.read("link", id), undefined);
  for (const token of [left.access_token, next.access_token])
    await assert.rejects(a.broker.withAccess(token, inspect), InvalidGrant);
  await assert.rejects(a.broker.renew(left.refresh_token), InvalidGrant);
  assert.equal((await b.broker.withAccess(right.access_token, inspect)).access, b.stats.access);
});

test("permanent rejection unlinks, explicit service outage keeps the grant", async () => {
  const { stats, broker, link } = fixture(store);
  const pair = await link();
  stats.time += 10750;
  const { access_token } = await broker.renew(pair.refresh_token);
  stats.error = "temporarily_unavailable";
  await assert.rejects(broker.withAccess(access_token, inspect), TemporarilyUnavailable);
  stats.error = "invalid_grant";
  await assert.rejects(broker.withAccess(access_token, inspect), InvalidGrant);
  await assert.rejects(broker.renew(pair.refresh_token), InvalidGrant);
});

test("provider-specific form fields reach the token endpoint only when configured", async () => {
  const bodies: URLSearchParams[] = [];
  const transport: typeof fetch = async (_target, options) => {
    bodies.push(new URLSearchParams(String(options?.body)));
    return Response.json({ token_type: "Bearer", access_token: "vendor-access-" + random(), expires_in: 3600,
      refresh_token: "vendor-refresh-" + random() });
  };
  const now = () => 1_000;
  const extended = new Provider({ ...config.provider, userPrefix: "vendor", appVersion: "1234" }, now, transport);
  await extended.refresh((await extended.signIn(account.email, account.password)).refresh);
  const [signIn, renewal] = bodies;
  assert.equal(signIn!.get("grant_type"), "password");
  assert.equal(signIn!.get("user_prefix"), "vendor");
  assert.equal(signIn!.get("app_version"), "1234");
  assert.equal(signIn!.get("client_secret"), config.provider.clientSecret);
  assert.equal(renewal!.get("grant_type"), "refresh_token");
  assert.equal(renewal!.get("app_version"), "1234");
  assert(!renewal!.has("user_prefix"));

  bodies.length = 0;
  for (const settings of [config.provider, { ...config.provider, userPrefix: "", appVersion: "" }]) {
    const plain = new Provider(settings, now, transport);
    await plain.refresh((await plain.signIn(account.email, account.password)).refresh);
  }
  assert.equal(bodies.length, 4);
  for (const body of bodies) assert(!body.has("user_prefix") && !body.has("app_version"));

  for (const value of [" ", "a&b=c", "x".repeat(65), 7])
    assert.throws(() => new Provider({ ...config.provider, appVersion: value as string }, now, transport),
      /Invalid provider form field/);
});

test("Netatmo-style token responses yield a grant; unusable ones fail and log no values", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.join(" ")); });
  let reply = () => Response.json({});
  const provider = new Provider(config.provider, () => 1_000, async () => reply());
  const access = "vendor-access-" + random(), refresh = "vendor-refresh-" + random();

  // Netatmo omits token_type, returns scope as an array and sends both lifetime names.
  reply = () => Response.json({ access_token: access, refresh_token: refresh, scope: [config.provider.scope],
    expires_in: 10800, expire_in: 10800 });
  assert.deepEqual(await provider.signIn(account.email, account.password), { access, refresh, expires: 11_800 });
  // Only expire_in, as a string; a renewal without a refresh token keeps the previous one.
  reply = () => Response.json({ access_token: access, token_type: "bearer", expire_in: "600" });
  assert.deepEqual(await provider.refresh(refresh), { access, refresh, expires: 1_600 });
  assert.equal(warnings.length, 0);

  const unusable: [Record<string, unknown>, string][] = [
    [{ access_token: access, refresh_token: refresh, expires_in: 60, token_type: "MAC" }, "token_type"],
    [{ refresh_token: refresh, expires_in: 60 }, "access_token"],
    [{ access_token: access, refresh_token: refresh, expires_in: "soon" }, "expires_in"],
    [{ access_token: access, refresh_token: refresh, expires_in: 0 }, "expires_in"],
    [{ access_token: access, expires_in: 60 }, "refresh_token"],
    [{ access_token: access, refresh_token: refresh, expires_in: 60, scope: ["write"] }, "scope"],
    [{ access_token: access, refresh_token: refresh, expires_in: 60, scope: [7] }, "scope"],
  ];
  for (const [body, reason] of unusable) {
    reply = () => Response.json(body);
    await assert.rejects(provider.signIn(account.email, account.password),
      (error: unknown) => error instanceof UnusableGrant && error.reason === reason);
  }
  // An unusable renewal ends the link.
  reply = () => Response.json({ access_token: access, expires_in: 60, token_type: "MAC" });
  await assert.rejects(provider.refresh(refresh), Relink);
  // invalid_grant means wrong credentials or a revoked grant, and is not logged.
  reply = () => Response.json({ error: "invalid_grant", error_description: "confidential" }, { status: 400 });
  await assert.rejects(provider.signIn(account.email, account.password), SignInRejected);
  await assert.rejects(provider.refresh(refresh), Relink);
  // Other OAuth errors and unreadable bodies are temporary, even on renewal.
  reply = () => Response.json({ error: "invalid_client", error_description: "confidential" }, { status: 400 });
  await assert.rejects(provider.refresh(refresh), (error: unknown) => !(error instanceof Relink));
  reply = () => new Response("<html>maintenance</html>", { status: 200 });
  await assert.rejects(provider.refresh(refresh), (error: unknown) => !(error instanceof Relink));

  assert.equal(warnings.length, unusable.length + 3);
  const log = warnings.join("\n");
  for (const secret of [access, refresh, account.email, account.password, "confidential", "maintenance"])
    assert(!log.includes(secret));
  assert.match(log, /"reason":"scope".*"scope":\["write"\]/);
  assert.match(log, /"access_token":"string"/);
  assert.match(log, /"status":400,"reason":"response".*"error":"invalid_client"/);
  assert.match(log, /"body":"unreadable"/);
});

test("unlink while provider is refreshing cannot restore the link", async () => {
  const { stats, provider, broker, link } = fixture(store);
  const pair = await link();
  stats.time += 10750;
  const { access_token } = await broker.renew(pair.refresh_token);
  const refresh = provider.refresh.bind(provider);
  provider.refresh = async (old) => {
    await broker.revoke(access_token);
    return refresh(old);
  };
  await assert.rejects(broker.withAccess(access_token, inspect), InvalidGrant);
  await assert.rejects(broker.renew(pair.refresh_token), InvalidGrant);
});

test("encrypted contents cannot move between links or purposes", async () => {
  const { vault } = fixture(store);
  const sealed = await vault.seal("provider", "one", "test");
  await assert.rejects(vault.open("provider", "two", sealed));
  await assert.rejects(vault.open("flow", "one", sealed));
});

test("KMS adapter binds both operations to the same stage, purpose, link and key", async t => {
  const client = new KMSClient({ region: "eu-west-1", credentials: { accessKeyId: "test", secretAccessKey: "test" } });
  t.after(() => client.destroy());
  const operations: string[] = [];
  t.mock.method(client, "send", async (command: EncryptCommand | DecryptCommand) => {
    assert.deepEqual(command.input.EncryptionContext, { stage: "dev", purpose: "provider", id: "opaque" });
    assert.equal(command.input.KeyId, "test-key");
    if (command instanceof EncryptCommand) {
      operations.push("encrypt");
      assert.equal(Buffer.from(command.input.Plaintext!).toString(), "example");
      return { CiphertextBlob: Buffer.from("sealed") };
    }
    operations.push("decrypt");
    assert.equal(Buffer.from(command.input.CiphertextBlob!).toString(), "sealed");
    return { Plaintext: Buffer.from("example") };
  });
  const vault = new KmsVault(client, "test-key", "dev");
  const sealed = await vault.seal("provider", "opaque", "example");
  assert.equal(await vault.open("provider", "opaque", sealed), "example");
  await assert.rejects(vault.seal("provider", "opaque", "x".repeat(4097)));
  assert.deepEqual(operations, ["encrypt", "decrypt"]);
});

test("a stale refresh lease does not replay the previous provider token", async () => {
  const { link, broker, stats } = fixture(store);
  const grant = await link();
  const { id } = await broker.withAccess(grant.access_token, inspect);
  const before = await broker.read("link", id);
  const after = row("link", id, before.expiresAt, { ...before.data, refreshingUntil: stats.time + 15 });
  assert(await store.commit({ before, after }));
  await assert.rejects(broker.renew(grant.refresh_token), TemporarilyUnavailable);
  stats.time += 16;
  await assert.rejects(broker.withAccess(grant.access_token, inspect), InvalidGrant);
  assert.equal(stats.refresh, 0);
  assert.equal(await store.read("link", id), undefined);
});

test("a revoked link cannot authorize a request that was waiting for decryption", async () => {
  const { vault, link, broker } = fixture(store);
  const grant = await link();
  const open = vault.open.bind(vault);
  vault.open = async (...args) => {
    await broker.revoke(grant.refresh_token);
    return open(...args);
  };
  await assert.rejects(broker.withAccess(grant.access_token, inspect), InvalidGrant);
});

test("two accounts sharing a broker keep different provider grants", async () => {
  const { broker, stats, link } = fixture(store);
  const left = await link();
  const first = stats.access;
  stats.access = random();
  stats.refreshValue = random();
  const right = await link();
  assert.equal((await broker.withAccess(left.access_token, inspect)).access, first);
  assert.equal((await broker.withAccess(right.access_token, inspect)).access, stats.access);
  await assert.rejects(broker.withAccess(left.refresh_token, inspect), InvalidGrant);
  await assert.rejects(broker.renew(right.access_token), InvalidGrant);
});

test("Lambda cannot serve an unconfigured endpoint or echo an event on error", async t => {
  const previous = process.env.LINKING_SECRET_ARN;
  delete process.env.LINKING_SECRET_ARN;
  t.after(() => { if (previous !== undefined) process.env.LINKING_SECRET_ARN = previous; });
  const response = await handler({ body: "private-body" } as APIGatewayProxyEventV2);
  assert.equal(response.statusCode, 503);
  assert(!JSON.stringify(response).includes("private-body"));
});

test("API Gateway v2 carries secure cookies and base64 form bodies, rejects wrong host", async () => {
  const { broker, provider, consent, params, grant } = fixture(store);
  const handler = service(config, broker, provider, consent);
  const event: APIGatewayProxyEventV2 = { version: "2.0", routeKey: "GET /oauth/authorize", isBase64Encoded: false,
    headers: { host: "link.example" }, rawPath: "/oauth/authorize", rawQueryString: params.toString(),
    requestContext: { accountId: "test", apiId: "test", domainName: "link.example", domainPrefix: "link",
      http: { method: "GET", path: "/oauth/authorize", protocol: "HTTP/2", sourceIp: "127.0.0.1", userAgent: "test" },
      routeKey: "GET /oauth/authorize", requestId: "test", stage: "$default", time: "test", timeEpoch: 0 }
  };
  const result = await handler(event);
  assert.equal(result.statusCode, 200);
  assert.match(result.cookies![0]!, /^__Host-link=/);
  assert.equal((await handler({ ...event, headers: { host: "wrong.example" } })).statusCode, 400);
  event.rawPath = "/oauth/token";
  event.requestContext.http.method = "POST";
  event.rawQueryString = "";
  event.headers.authorization = basic;
  event.headers["content-type"] = "application/x-www-form-urlencoded";
  event.isBase64Encoded = true;
  event.body = Buffer.from(new URLSearchParams(await grant()).toString()).toString("base64");
  assert.equal((await handler(event)).statusCode, 200);
});
