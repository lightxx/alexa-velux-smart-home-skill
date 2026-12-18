import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { InvalidGrant } from "../src/broker.js";
import { DEVICE_NOTICE } from "../src/forms.js";
import { hash, random } from "../src/store.js";
import { account, origin, testStore } from "./fixture.js";
import { portal, website } from "./portal-fixture.js";
import { MemoryStore } from "./local.js";
import en from "../src/web/locales/portal-en.json" with { type: "json" };
import de from "../src/web/locales/portal-de.json" with { type: "json" };

const { store, close } = await testStore();
after(close);
const hidden = (body: string, name: string) => {
  const value = new RegExp('name="' + name + '" value="([a-zA-Z0-9_-]{43})"').exec(body)?.[1];
  assert(value, name);
  return value;
};
const credentials = { ...account, notice: DEVICE_NOTICE };
const manage = { action: "manage" };
const status = "/portal/status";

async function setup(app = website(store)) {
  const { send } = app;
  const start = await send("/portal/start");
  assert.equal(start.status, 200);
  assert.doesNotMatch(String(start.headers["content-security-policy"]), /amazon\.com/);
  assert.match(start.cookies[0]!, /__Host-portal=.*HttpOnly; Secure; SameSite=Lax/);
  const { cookie } = start, state = hidden(start.body, "state");
  const signIn = () => send("/portal/authorize", cookie, { state, ...credentials });
  return { ...app, cookie, state, signIn };
}
async function preview(app = website(store)) {
  const start = await setup(app);
  const { send, cookie } = start;
  const login = await start.signIn();
  assert.equal(login.status, 303);
  const state = new URL(login.location, origin).searchParams.get("state")!;
  const review = await send(login.location, cookie);
  assert.match(review.body, /Continue to Amazon/);
  assert.doesNotMatch(review.body, / checked|amazon-code/);
  assert.match(String(review.headers["content-security-policy"]), /form-action 'self'.*https:\/\/www.amazon.com/);
  const confirm = (extras = {}) => send("/portal/consent", cookie,
    { action: "confirm", proof: hidden(review.body, "proof"), state, ...extras });
  return { ...start, confirm, state, path: login.location };
}

async function consent(app = website(store), mode: "scene" | "shutters" | "discover" | "manage" = "discover") {
  const start = mode === "manage" ? undefined : await preview(app);
  const result = start ? await start.confirm(mode === "scene" ? { scenes: "velux-scenes-v1" } :
    mode === "shutters" ? { shutters: "velux-shutters-v1" } : {}) :
    await app.send("/portal/manage", "", manage);
  const cookie = start?.cookie ?? result.cookie;
  assert.equal(result.status, 303);
  const url = new URL(result.location);
  assert.equal(url.origin + url.pathname, "https://www.amazon.com/ap/oa");
  const q = url.searchParams;
  assert.equal(q.get("scope"), "alexa::skills:account_linking");
  assert.equal(q.get("client_id"), portal.clientId);
  assert.equal(q.get("redirect_uri"), origin + "/portal/amazon");
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.equal(q.get("response_type"), "code");
  assert(!url.href.includes(portal.clientSecret) && !url.href.includes(app.stats.access));
  app.api.challenge = q.get("code_challenge")!;
  const state = q.get("state")!;
  const path = "/portal/amazon?state=" + state;
  const finish = (session = cookie) => app.send(path + "&code=amazon-code", session);
  return { ...app, cookie, state, path, finish };
}

test("public EN/DE setup and Alexa app entry require no portal account or login", async () => {
  assert.deepEqual(Object.keys(en), Object.keys(de));
  assert.deepEqual(Object.keys(en.messages), Object.keys(de.messages));
  const { send, stats, api, params } = website(store);
  for (const language of ["en", "de"]) {
    const page = await send("/", "", undefined, { "accept-language": language });
    assert.equal(page.status, 200);
    assert.deepEqual(page.cookies, []);
    assert.equal(page.headers["content-language"], language);
    assert.equal(page.headers["cache-control"], "no-store");
    assert.match(page.body, language === "en" ? /Connect with Alexa/ : /Mit Alexa verbinden/);
    assert.doesNotMatch(page.body, /type="password"|<script|{{/);
  }
  const alexa = await send("/oauth/authorize?" + params);
  assert.match(alexa.cookie, /^__Host-link=/);
  assert.doesNotMatch(alexa.body, /oauth\/manage|oauth\/start/);
  assert.equal(api.calls.length + stats.signInCalls, 0);
  const inactive = website(store, false);
  assert.equal((await inactive.send("/")).status, 404);
  assert.equal((await inactive.send("/portal/start")).status, 404);
  assert.equal((await inactive.send("/oauth/authorize?" + params)).status, 200);
});

for (const mode of ["discover", "scene", "shutters"] as const) {
  test("website " + mode + " approval, Alexa redemption and confirmation-bound disconnect", async () => {
    const { send, api, broker, finish, cookie, stats } = await consent(website(store), mode);
    api.fail = "regional";
    const result = await finish();
    assert.equal(result.location, status);
    assert.notEqual(result.cookie, cookie);
    assert.equal(stats.signInCalls, 1);
    assert.equal(await broker.withAccess(api.access, async (_, bearer, language, scenes, shutters) => {
      assert.equal(bearer, stats.access);
      assert.equal(language, "en");
      assert.equal(!!shutters, mode === "shutters");
      return !!scenes;
    }), mode === "scene");
    const page = await send(status, result.cookie);
    assert.match(page.body, /Alexa is connected/);
    assert.doesNotMatch(page.body, /amazon-code|private-message|type="password"/);
    assert(!page.body.includes(api.token) && !page.body.includes(api.customer));
    const proof = hidden(page.body, "proof");
    assert.equal((await send(status, result.cookie, { action: "disable", proof })).status, 400);
    const review = await send(status, result.cookie, { action: "review", proof });
    assert.match(review.body, /Disable skill and disconnect/);
    assert.equal(api.linked, true);
    const form = { action: "disable", proof: hidden(review.body, "proof") };
    assert.equal((await send(status, result.cookie, form, { origin: "https://other.example" })).status, 400);
    const disabled = await send(status, result.cookie, form);
    assert.match(disabled.body, /Alexa disconnected/);
    assert.equal(api.linked, false);
    await send(status, result.cookie, form);
    assert.equal(api.calls.filter(c => c.startsWith("DELETE ")).length, 1);
    await assert.rejects(broker.renew(api.refresh), InvalidGrant);
    await assert.rejects(broker.withAccess(api.access, async () => true), InvalidGrant);
  });
}

test("management uses Amazon alone, cannot enable a skill and ending a session leaves a link intact", async () => {
  for (const linked of [true, false]) {
    const app = await consent(website(store), "manage");
    const { send, api } = app;
    api.linked = linked;
    const { cookie } = await app.finish();
    const page = await send(status, cookie);
    assert.match(page.body, linked ? /Alexa is connected/ : /No active connection/);
    assert.equal(api.calls.filter(c => c.startsWith("POST ")).length, 1);
    assert.equal(app.stats.signInCalls, 0);
    const proof = hidden(page.body.split('class="logout"')[1]!, "proof");
    assert.equal((await send(status, cookie, { action: "end", proof })).location, "/");
    assert.match((await send(status, cookie)).body, /Session expired/);
    assert.equal(api.linked, linked);
  }
});

test("approval will not replace a link, disable a different customer or touch a different skill stage", async () => {
  for (const stage of ["development", "live"]) {
    const { send, api, finish } = await consent();
    api.linked = true;
    api.stage = stage;
    const { cookie } = await finish();
    const page = await send(status, cookie);
    if (stage === "live") {
      assert.match(page.body, /Another version is active/);
      assert.doesNotMatch(page.body, /value="review"/);
    } else {
      assert.match(page.body, /already had a connection/);
      const review = await send(status, cookie, { action: "review", proof: hidden(page.body, "proof") });
      api.customer = random();
      assert.equal((await send(status, cookie, { action: "disable", proof: hidden(review.body, "proof") })).status, 400);
    }
    assert(!api.calls.some(c => /^(POST|DELETE) api.eu/.test(c)));
  }
});

test("one browser, one callback, one code exchange even with overlapping requests", async () => {
  const app = await consent();
  const { path, cookie, api, send, finish } = app;
  assert.equal((await finish("__Host-portal=" + random())).status, 400);
  assert.match((await finish("")).body, /Session expired/);
  assert.equal((await send(path + "&code=foo&error=access_denied", cookie)).status, 400);
  assert.equal((await send(path + "&code=foo&code=bar", cookie)).status, 400);
  assert.equal(api.calls.length, 0);
  const answers = await Promise.all([finish(), finish()]);
  assert.equal(answers.filter(x => x.location === status).length, 1);
  assert.equal(api.exchanges, 1);
  app.stats.time += 601;
  assert.match((await send(status, answers.find(x => x.location === status)!.cookie)).body, /Session expired/);
});

test("denial, timeout and hostile endpoints fail closed without credentials in the response", async () => {
  const app = await consent();
  const denied = await app.send(app.path + "&error=access_denied", app.cookie);
  assert.equal(denied.location, "/portal/cancelled");
  assert.match((await app.finish()).body, /Session expired/);
  assert.equal(app.api.calls.length, 0);
  const stale = await consent();
  stale.stats.time += 301;
  assert.match((await stale.finish()).body, /Session expired/);
  assert.equal(stale.api.calls.length, 0);
  for (const fail of ["GET", "POST", "host", "skipRedeem"]) {
    const { api, finish, send } = await consent();
    api.fail = fail;
    if (fail === "host") api.endpoints = ["customer.invalid"];
    const result = await finish();
    assert.equal(result.location, "/portal/problem");
    assert.doesNotMatch((await send(result.location)).body, /private-message|amazon-code|Alexa is connected/);
    assert(!api.calls.some(c => c.includes("customer.invalid")));
    if (api.requestCode) assert.equal(await store.read("code", hash(api.requestCode)), undefined);
  }
});

test("website review requires current proof and consent, without a gateway it cannot proceed", async () => {
  const { send, state, api, cookie, path, confirm } = await preview();
  assert.equal((await confirm({ proof: random() })).status, 400);
  api.shutters = false;
  const unsupported = await send(path, cookie);
  assert.match(unsupported.body, /no compatible roller shutters/);
  assert.doesNotMatch(unsupported.body, /value="confirm"/);
  api.gateway = false;
  const empty = await send(path, cookie);
  assert.match(empty.body, /No gateway found/);
  assert.doesNotMatch(empty.body, /value="confirm"/);
  assert.equal((await confirm()).status, 400);
  assert.equal((await send("/portal/consent", cookie, { state, action: "cancel" })).location, "/");
  assert.equal(api.calls.length, 0);
});

test("website and Alexa browser state stay separate, with no plaintext secrets in storage", async () => {
  const memory = new MemoryStore();
  const app = website(memory);
  const alexa = await app.send("/oauth/authorize?" + app.params);
  const start = await setup(app);
  assert.equal((await app.send("/portal/authorize", alexa.cookie, { ...credentials, state: start.state })).status, 400);
  assert.equal((await app.send("/portal/leave?state=" + start.state, start.cookie)).location, "/");
  assert.equal((await start.signIn()).status, 400);
  const pending = await consent(app);
  const safe = () => {
    const data = JSON.stringify([...memory.rows.values()]);
    for (const value of [app.stats.access, app.stats.refreshValue, account.email, account.password, app.api.token,
      portal.clientSecret, app.api.customer, pending.state, "amazon-code", "unused"])
      assert(!data.includes(value));
  };
  safe();
  assert.equal((await pending.finish()).location, status);
  safe();
});

test("later management disconnects a renewed website link without another VELUX sign-in", async () => {
  const app = website(store);
  const first = await consent(app);
  const { api, broker, stats, send } = app;
  assert.equal((await first.finish()).location, status);
  const id = await broker.withAccess(api.access, async id => id);
  const customer = hash(JSON.stringify([portal.skillId, portal.stage, api.customer]));
  assert.equal((await broker.read("customer", customer)).data.link, id);
  stats.time += 11000;
  const renewal = await broker.renew(api.refresh);
  await broker.withAccess(renewal.access_token, async () => true);
  assert.equal(stats.refresh, 1);
  const later = await consent(app, "manage");
  const { cookie } = await later.finish();
  const page = await send(status, cookie);
  const review = await send(status, cookie, { action: "review", proof: hidden(page.body, "proof") });
  const reply = await send(status, cookie, { action: "disable", proof: hidden(review.body, "proof") });
  assert.match(reply.body, /Alexa disconnected/);
  assert.equal(stats.signInCalls, 1);
  assert.equal(await store.read("customer", customer), undefined);
  await assert.rejects(broker.renew(api.refresh), InvalidGrant);
});

test("Amazon failure is never shown as a successful disconnect", async () => {
  const { api, finish, send, broker } = await consent();
  const { cookie } = await finish();
  const page = await send(status, cookie);
  const review = await send(status, cookie, { action: "review", proof: hidden(page.body, "proof") });
  api.fail = "DELETE";
  const failed = await send(status, cookie, { action: "disable", proof: hidden(review.body, "proof") });
  assert.equal(failed.location, "/portal/problem");
  assert.equal(api.linked, true);
  assert(await broker.withAccess(api.access, async () => true));
});

test("Amazon approval can be pending without connecting, and an unavailable provider returns to the portal", async () => {
  const app = await consent();
  app.api.fail = "pending";
  app.api.linked = true;
  const { cookie } = await app.finish();
  assert.match((await app.send(status, cookie)).body, /Amazon is updating/);
  assert(!app.api.requestCode);
  const start = await setup();
  start.stats.error = "server_error";
  const result = await start.signIn();
  const message = await start.send(result.location, start.cookie);
  assert.match(message.body, /VELUX sign-in unavailable/);
  assert.doesNotMatch(message.body, /Back to Alexa|type="password"/);
});

test("Alexa app entry still completes with both cookies and portal configuration present", async () => {
  const app = await setup();
  const landing = await app.send("/oauth/authorize?" + app.params);
  const cookies = app.cookie + "; " + landing.cookie;
  const signIn = await app.send("/oauth/authorize", cookies, { ...credentials, state: hidden(landing.body, "state") });
  const review = await app.send(signIn.location, cookies);
  assert.match(review.body, /Link account/);
  assert.doesNotMatch(review.body, /Continue to Amazon/);
  const reply = await app.send("/oauth/consent", cookies, { action: "confirm",
    state: hidden(review.body, "state"), proof: hidden(review.body, "proof") });
  const location = new URL(reply.location);
  assert.equal(location.origin + location.pathname, app.params.get("redirect_uri"));
  assert.equal(location.searchParams.get("state"), app.params.get("state"));
  assert(location.searchParams.has("code"));
  assert.equal(app.api.calls.length, 0);
});
