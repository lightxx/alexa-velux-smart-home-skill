import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { config, fixture, origin, redirect } from "./fixture.js";
import { MemoryStore } from "./local.js";
import { Linking } from "../src/http.js";
import { HostedConsent } from "../src/consent.js";
import { createVeluxDirectory } from "../src/velux-directory.js";
import { DevelopmentPairing } from "../src/pairing.js";
import { hash, row } from "../src/store.js";

// A real browser generates POST headers, enforces CSP and manages the secure cookie.
// Route the synthetic site in process and stop at the Alexa redirect.
test("mobile form keeps its origin and shows the consent action before a long device list", async t => {
  const store = new MemoryStore();
  const { broker, vault, params, link } = fixture(store);
  const old = await link();
  const id = await broker.withAccess(old.access_token, async link => link);
  const { version } = await broker.read("link", id);
  const digits = "1234567890123456";
  assert(await store.commit({ after: row("invite", hash(digits), broker.now() + 600, { link: id, version }) }));
  const pairing = new DevelopmentPairing(store, vault, broker.now, async () => ({
    gatewayIds: ["hub"],
    devices: [{ name: "Bridge", kind: "Gateway", room: "", home: "" },
      ...Array.from({ length: 32 }, (_, i) => ({
        name: "Fenster " + i, kind: "Dachfenster" as const, room: "Süd", home: "",
      }))],
  }));
  const linking = new Linking(config.alexa, broker, pairing);
  const browser = await chromium.launch(process.env.CHROME_BIN ?
    { executablePath: process.env.CHROME_BIN } : { channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 480 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(5000);
  const posts: string[] = [];
  let destination = "";
  await page.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const headers = await req.allHeaders();
    if (req.method() === "POST") posts.push(headers.origin ?? "missing");
    const result = await linking.handle(new Request(req.url(), {
      method: req.method(), headers, body: req.postData(),
    }));
    if (result.status === 302) {
      destination = result.headers.get("location") ?? "";
      return route.fulfill({ contentType: "text/plain", body: "Return to Alexa" });
    }
    await route.fulfill({ status: result.status, headers: Object.fromEntries(result.headers), body: await result.text() });
  });

  await page.goto(origin + "/oauth/authorize?" + params);
  const submit = async (value: string) => {
    await page.getByLabel("Einmaliger Testcode").fill(value);
    await page.getByRole("button", { name: "Geräte anzeigen" }).click();
  };
  const notice = page.getByRole("checkbox", { name: /VELUX-Nutzungsbedingungen/ });
  assert.equal(await notice.isChecked(), false);
  assert.equal(await notice.getAttribute("required"), "");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await submit(digits);
  assert.deepEqual(posts, []);
  assert(await notice.evaluate(el => el.matches(":invalid")));
  await page.locator('label[for="notice"]').click();
  assert(await notice.isChecked());
  await submit("0000000000000000");
  assert.deepEqual(posts, [origin]);
  await page.getByRole("alert").waitFor();
  assert.equal(await notice.isChecked(), false);
  await notice.check();
  await submit(digits);
  assert.deepEqual(posts, [origin, origin]);
  await page.getByRole("heading", { name: "33 Geräte gefunden" }).waitFor();
  assert.equal(await page.getByRole("listitem").count(), 33);
  for (const [width, height] of [[320, 480], [375, 667], [390, 844], [430, 932]] as const) {
    await page.setViewportSize({ width, height });
    const button = await page.getByRole("link", { name: "Konto verknüpfen" }).boundingBox();
    assert(button && button.y >= 0 && button.y + button.height < height);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  }
  await page.getByRole("link", { name: "Konto verknüpfen" }).click();
  const result = new URL(destination);
  assert.equal(result.origin + result.pathname, redirect);
  assert.equal(result.searchParams.get("state"), params.get("state"));
  assert(result.searchParams.has("code"));
});
test("Alexa setup requires the checkbox before sign-in and confirms above the device list", async t => {
  const { broker, provider, params, stats } = fixture(new MemoryStore());
  const alexa = { ...config.alexa, brand: "VELUX Verbindungstest" };
  let reads = 0;
  const directory = createVeluxDirectory(async (_, options) => {
    assert.equal(new Headers(options?.headers).get("authorization"), "Bearer " + stats.access);
    reads++;
    const rooms = [
      { id: "hall", name: "Flur", module_ids: ["hub"] },
      { id: "living", name: "Wohnzimmer", module_ids: ["window", "shutter"] },
      { id: "bed", name: "Schlafzimmer", module_ids: ["sensor", "blind"] },
    ];
    const modules = [
      { type: "NXG", id: "hub", name: "Gateway" },
      { type: "NXO", id: "window", velux_type: "window", name: "Fenster links" },
      { type: "NXO", id: "shutter", velux_type: "shutter", name: "Rollladen links" },
      { type: "NXS", id: "sensor", name: "Sensor" },
      { type: "NXO", id: "blind", velux_type: "blind", name: "Verdunkelung" },
    ];
    return Response.json({ body: { homes: [{ rooms, modules }] } });
  });
  const consent = new HostedConsent(alexa, broker, directory);
  const app = new Linking(alexa, broker, provider, consent);
  const browser = await chromium.launch(process.env.CHROME_BIN ?
    { executablePath: process.env.CHROME_BIN } : { channel: "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(5000);
  const posts: string[] = [];
  let providerURL = "", reviewURL = "", destination = "";
  await page.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    const headers = await req.allHeaders();
    if (url.origin === config.provider.issuer) {
      assert(!headers.cookie);
      stats.challenge = url.searchParams.get("code_challenge")!;
      const state = url.searchParams.get("state")!;
      assert.match(state, /^[\w-]{43}$/);
      return route.fulfill({ contentType: "text/html",
        body: `<a href="${origin}/oauth/callback?state=${state}&amp;code=vendor-code">Simulate approval</a>` });
    }
    if (url.origin !== origin) return route.abort();
    if (req.method() === "POST") posts.push(headers.origin ?? "missing");
    const result = await app.handle(new Request(req.url(), { method: req.method(), headers, body: req.postData() }));
    if (result.status === 303) {
      // Playwright routing cannot intercept each hop of a redirect chain.
      // Follow the internal hop explicitly and stop before sending anything to Alexa.
      const target = result.headers.get("location")!;
      if (target.startsWith("/oauth/consent?")) reviewURL = origin + target;
      else if (new URL(target).origin === config.provider.issuer) providerURL = target;
      else destination = target;
      return route.fulfill({ contentType: "text/plain", body: "Redirect" });
    }
    return route.fulfill({ status: result.status, headers: Object.fromEntries(result.headers), body: await result.text() });
  });
  const capture = async (name: string) => {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: ".local/hosted-flow/" + name + ".png", fullPage: true });
  };

  await page.goto(origin + "/oauth/authorize?" + params);
  assert.equal(await page.locator('input:not([type="hidden"]):not([type="checkbox"])').count(), 0);
  const notice = page.getByRole("checkbox", { name: /VELUX-Nutzungsbedingungen/ });
  assert.equal(await notice.isChecked(), false);
  await capture("1-acceptance");
  const submit = page.getByRole("button", { name: "Weiter zu VELUX" });
  await submit.click();
  assert(await notice.evaluate(el => el.matches(":invalid")));
  assert.deepEqual(posts, []);
  assert.equal(providerURL, "");
  await notice.check();
  await submit.click();
  await page.getByText("Redirect").waitFor();
  assert.deepEqual(posts, [origin]);
  assert.equal(new URL(providerURL).origin, config.provider.issuer);
  await page.goto(providerURL);
  await page.getByText("Simulate approval").click();
  await page.getByText("Redirect").waitFor();
  assert(reviewURL && !reviewURL.includes("vendor-code"));
  assert.equal(reads, 0);
  await page.goto(reviewURL);
  assert.equal(await page.getByRole("checkbox").count(), 0);
  await page.getByRole("heading", { name: "5 Geräte gefunden" }).waitFor();
  assert.equal(reads, 1);
  assert.equal(await page.getByRole("listitem").count(), 5);
  await capture("2-devices");
  await page.setViewportSize({ width: 320, height: 480 });
  const confirm = page.getByRole("button", { name: "Konto verknüpfen" });
  const box = await confirm.boundingBox();
  assert(box && box.y > 0 && box.y + box.height < 480);
  await confirm.click();
  await page.getByText("Redirect").waitFor();
  assert.deepEqual(posts, [origin, origin]);
  const result = new URL(destination);
  assert.equal(result.origin + result.pathname, redirect);
  assert.equal(result.searchParams.get("state"), params.get("state"));
  assert(result.searchParams.has("code"));
});
