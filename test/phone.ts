import { strict as assert } from "node:assert";
import { test, type TestContext } from "node:test";
import { chromium, type Page } from "playwright-core";
import { account, config, fixture, origin, redirect } from "./fixture.js";
import { website } from "./portal-fixture.js";
import { MemoryStore } from "./local.js";
import { Linking } from "../src/http.js";
import { HostedConsent } from "../src/consent.js";
import { createVeluxDirectory } from "../src/velux-directory.js";
import { DevelopmentPairing } from "../src/pairing.js";
import { hash, row } from "../src/store.js";
import { createServer, type Server } from "node:https";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

async function checkDisclaimer(page: Page, english: boolean) {
  const acknowledgment = english ? "I've read and understood the disclaimer below."
    : "Ich habe den unten stehenden Hinweis gelesen und verstanden.";
  const checkbox = page.getByRole("checkbox", { name: acknowledgment });
  const checked = await checkbox.isChecked();
  const url = new URL(page.url());
  const link = page.getByRole("link", { name: acknowledgment, exact: true });
  await link.click();
  url.hash = "disclaimer";
  assert.equal(page.url(), url.href);
  const section = page.getByRole("region", { name: english ? "Disclaimer" : "Persönlicher Hinweis" });
  assert(await section.evaluate(el => {
    const top = el.getBoundingClientRect().top;
    return window.scrollY > 0 && top >= 0 && top < window.innerHeight;
  }));
  const text = await section.innerText();
  assert.match(text, english ? /unique password for your VELUX account.*Never use that password for any other service/
    : /für dein VELUX-Konto ein eigenes Passwort.*Nutze dieses Passwort bei keinem anderen Dienst/);
  assert.match(text, english ? /free of charge/ : /immer kostenlos/);
  assert.equal(await section.getByRole("link", { name: "t-h@t-h.cc" }).getAttribute("href"), "mailto:t-h@t-h.cc");
  assert.equal(await checkbox.isChecked(), checked);
  await section.locator('a[href="#notice"]').click();
  assert(await checkbox.evaluate(el => document.activeElement === el));
  assert.equal(await checkbox.isChecked(), checked);
}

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
  const page = await browser.newPage({ locale: "de-AT", viewport: { width: 320, height: 480 }, isMobile: true, hasTouch: true });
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
  await checkDisclaimer(page, false);
  assert.equal(await page.getByLabel("Einmaliger Testcode").inputValue(), digits);
  assert.deepEqual(posts, []);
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

for (const locale of ["de-AT", "en-US"] as const) {
  test(locale + " setup requires the checkbox and confirms above the device list", t => hostedSetup(t, locale));
}

async function hostedSetup(t: TestContext, locale: "de-AT" | "en-US") {
  const en = locale === "en-US";
  const labels = en ? {
    email: "VELUX email address", password: "VELUX password", terms: /VELUX terms of use/, submit: "Sign in",
    devices: "5 devices found", link: "Link account", cancel: "Cancel",
    unavailable: "Sign-in is temporarily unavailable", back: "Back to Alexa",
  } : {
    email: "VELUX E-Mail-Adresse", password: "VELUX Passwort", terms: /VELUX-Nutzungsbedingungen/, submit: "Anmelden",
    devices: "5 Geräte gefunden", link: "Konto verknüpfen", cancel: "Abbrechen",
    unavailable: "Anmeldung derzeit nicht möglich", back: "Zurück zu Alexa",
  };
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
    return Response.json({ body: { homes: [{ id: "home", timezone: "Europe/Vienna", rooms, modules }] } });
  });
  const consent = new HostedConsent(alexa, broker, directory, (u, p) => provider.signIn(u, p), true);
  const app = new Linking(alexa, broker, provider, consent);
  // A real browser enforces form-action across the redirect back to Alexa. Serve the skill
  // and a stand-in Alexa callback from one local TLS server on two real origins, and map
  // both hostnames onto it so the browser performs genuine cross-origin navigation.
  const tls = localCertificate(t);
  const posts: string[] = [];
  const callbacks: URL[] = [];
  const callbackOrigin = new URL(redirect).origin, callbackPath = new URL(redirect).pathname;
  const server: Server = createServer(
    tls,
    (req, res) => void (async () => {
      if (("https://" + (req.headers.host ?? "")).startsWith(callbackOrigin)) {
        // The browser followed the account-linking redirect to Alexa's own callback origin.
        const url = new URL(req.url ?? "/", callbackOrigin);
        if (url.pathname === callbackPath) callbacks.push(url); // ignore a favicon probe
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<h1>Zurück zu Alexa</h1>");
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.method === "POST") posts.push(req.headers.origin ?? "missing");
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(key, value);
      const result = await app.handle(new Request(origin + req.url, {
        method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
      }));
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(Buffer.from(await result.arrayBuffer()));
    })().catch(error => { res.writeHead(500); res.end(String(error)); }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));

  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: [`--host-resolver-rules=MAP link.example 127.0.0.1:${port}, MAP alexa.example 127.0.0.1:${port}`,
      "--proxy-server=direct://"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale, viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true, ignoreHTTPSErrors: true });
  page.setDefaultTimeout(5000);
  const capture = async (name: string) => {
    assert.equal(await page.locator("html").getAttribute("lang"), locale.slice(0, 2));
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      const background = await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor);
      assert.equal(background, colorScheme === "light" ? "rgb(244, 247, 247)" : "rgb(13, 25, 30)");
      await page.screenshot({ path: `.local/hosted-flow/${locale}-${colorScheme}-${name}.png`, fullPage: name !== "2-compact" });
    }
  };
  const submitSetup = async () => {
    await page.goto(origin + "/oauth/authorize?" + params);
    await page.getByLabel(labels.email).fill(account.email);
    await page.getByLabel(labels.password).fill(account.password);
    await page.getByRole("checkbox", { name: labels.terms }).check();
    await page.getByRole("button", { name: labels.submit }).click();
  };

  await page.goto(origin + "/oauth/authorize?" + params);
  // Only the VELUX email and password are visible text inputs; the state stays hidden.
  assert.equal(await page.locator('input:not([type="hidden"]):not([type="checkbox"])').count(), 2);
  const notice = page.getByRole("checkbox", { name: labels.terms });
  assert.equal(await notice.isChecked(), false);
  await capture("1-acceptance");
  await page.getByLabel(labels.email).fill(account.email);
  await page.getByLabel(labels.password).fill(account.password);
  await checkDisclaimer(page, en);
  assert.equal(await page.getByLabel(labels.email).inputValue(), account.email);
  assert.equal(await page.getByLabel(labels.password).inputValue(), account.password);
  const submit = page.getByRole("button", { name: labels.submit });
  await submit.click();
  // The acknowledgment is still required, so nothing is submitted and no device is read yet.
  assert(await notice.evaluate(el => el.matches(":invalid")));
  assert.deepEqual(posts, []);
  assert.equal(reads, 0);
  await notice.check();
  await submit.click();
  await page.getByRole("heading", { name: labels.devices }).waitFor();
  assert.deepEqual(posts, [origin]);
  assert.equal(reads, 1);
  const scenes = page.getByRole("checkbox", { name: en ? /Morgenlicht.*Abendruhe.*windows/ : /Morgenlicht.*Abendruhe.*Fenster/ });
  const shutters = page.getByRole("checkbox", { name: en ? /roller shutter.*position/ : /Rollladen.*Position/ });
  assert.equal(await shutters.isChecked(), false);
  assert.equal(await shutters.evaluate(el => el.hasAttribute("required")), false);
  assert.equal(await scenes.isChecked(), false);
  assert.equal(await scenes.evaluate(el => el.hasAttribute("required")), false);
  assert.equal(await page.locator('input[type="password"]').count(), 0);
  assert.equal(await page.getByRole("listitem").count(), 5);
  await capture("2-devices");
  await shutters.check();
  assert.equal(await scenes.isChecked(), false);
  await scenes.check();
  await page.setViewportSize({ width: 320, height: 480 });
  await capture("2-compact");
  const confirm = page.getByRole("button", { name: labels.link });
  const box = await confirm.boundingBox();
  assert(box && box.y > 0 && box.y + box.height < 480);
  // Confirming submits same-origin and is redirected on to Alexa. Chromium enforces
  // form-action across that cross-origin redirect, so the separate-origin callback must
  // receive exactly the original state and one code.
  await confirm.click();
  await page.getByText("Zurück zu Alexa").waitFor();
  assert.deepEqual(posts, [origin, origin]);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0]!.origin + callbacks[0]!.pathname, redirect);
  assert.equal(callbacks[0]!.searchParams.get("state"), params.get("state"));
  assert(callbacks[0]!.searchParams.has("code") && !callbacks[0]!.searchParams.has("error"));

  // Cancelling on the review page is also a cross-origin form submission: it must reach
  // Alexa with a denial and the original state, and never a code.
  posts.length = 0; callbacks.length = 0;
  await submitSetup();
  await page.getByRole("heading", { name: labels.devices }).waitFor();
  await page.getByRole("button", { name: labels.cancel }).click();
  await page.getByText("Zurück zu Alexa").waitFor();
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0]!.origin + callbacks[0]!.pathname, redirect);
  assert.equal(callbacks[0]!.searchParams.get("state"), params.get("state"));
  assert.equal(callbacks[0]!.searchParams.get("error"), "access_denied");
  assert(!callbacks[0]!.searchParams.has("code"));

  // An outage must leave only a way back to Alexa, with no credential prompt or replay.
  posts.length = 0; callbacks.length = 0;
  stats.error = "server_error";
  const calls = stats.signInCalls;
  await submitSetup();
  await page.getByRole("heading", { name: labels.unavailable }).waitFor();
  const reload = await page.reload();
  assert.equal(reload?.request().method(), "GET");
  assert.equal(reload?.status(), 200);
  assert.equal(await page.locator("form,input").count(), 0);
  assert.equal(callbacks.length, 0);
  await page.getByRole("link", { name: labels.back }).click();
  await page.getByRole("heading", { name: "Zurück zu Alexa" }).waitFor();
  assert.deepEqual(posts, [origin]);
  assert.equal(stats.signInCalls, calls + 1);
  assert.equal(callbacks.length, 1);
  assert.equal(callbacks[0]!.origin + callbacks[0]!.pathname, redirect);
  assert.deepEqual(Object.fromEntries(callbacks[0]!.searchParams),
    { state: params.get("state"), error: "access_denied" });
}

function localCertificate(t: TestContext) {
  const certDir = mkdtempSync(join(tmpdir(), "velux-tls-"));
  t.after(() => rmSync(certDir, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-days", "2", "-nodes",
    "-keyout", join(certDir, "key.pem"), "-out", join(certDir, "cert.pem"),
    "-subj", "/CN=link.example", "-addext", "subjectAltName=DNS:link.example,DNS:alexa.example"],
    { stdio: "ignore" });
  return { key: readFileSync(join(certDir, "key.pem")), cert: readFileSync(join(certDir, "cert.pem")) };
}

test("website setup and management navigate across origins with secure cookies and no skill login", async t => {
  const app = website(new MemoryStore());
  const server = createServer(localCertificate(t), (req, res) => void (async () => {
    const url = new URL(req.url!, "https://" + req.headers.host);
    if (url.pathname === "/favicon.ico") return res.writeHead(204).end();
    if (url.host === "www.amazon.com") {
      // Only a local stand-in acknowledgement. The browser has no route to real Amazon.
      assert.equal(url.pathname, "/ap/oa");
      assert(!req.headers.cookie);
      app.api.challenge = url.searchParams.get("code_challenge")!;
      const state = url.searchParams.get("state")!;
      assert.match(state, /^[\w-]{43}$/);
      return res.writeHead(302, { location: "https://na.account.amazon.com/ap/signin?state=" + state }).end();
    }
    if (url.host === "na.account.amazon.com") {
      assert(!req.headers.cookie);
      const state = url.searchParams.get("state")!;
      assert.match(state, /^[\w-]{43}$/);
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<a href="${origin}/portal/amazon?state=${state}&amp;code=amazon-code">Approve</a>`);
    }
    assert.equal(url.origin, origin);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = req.method === "POST" ?
      Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString())) : undefined;
    const result = await app.send(url.href, req.headers.cookie, body, {
      origin: req.headers.origin ?? "", "accept-language": req.headers["accept-language"] ?? "",
      "content-type": req.headers["content-type"] ?? "",
    });
    res.writeHead(result.status, { ...result.headers, "set-cookie": result.cookies });
    res.end(result.body);
  })().catch(() => res.writeHead(500).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: [`--host-resolver-rules=MAP link.example 127.0.0.1:${port}, MAP www.amazon.com 127.0.0.1:${port}, MAP na.account.amazon.com 127.0.0.1:${port}, MAP * ~NOTFOUND`,
      "--proxy-server=direct://"],
  });
  t.after(() => browser.close());
  for (const locale of ["en-US", "de-AT"]) {
    const en = locale === "en-US";
    const page = await browser.newPage({ locale, ignoreHTTPSErrors: true });
    page.setDefaultTimeout(5000);
    await page.goto(origin);
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: width === 768 || width === 320 ? "dark" : "light" });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      const hero = await page.locator(".hero").boundingBox();
      assert(hero && hero.width > width * .8);
      // Capture in one viewport so Chrome doesn't stitch stale tiles across resizes.
      const height = await page.evaluate(() => document.documentElement.scrollHeight);
      await page.setViewportSize({ width, height });
      assert.equal(await page.locator("header").count(), 1);
      await page.screenshot({ path: `.local/portal/${locale}-${width}.png` });
    }
    await page.setViewportSize({ width: en ? 1280 : 390, height: 844 });
    assert.equal(app.stats.signInCalls, en ? 0 : 1);
    await page.locator('a[href="/portal/start"]').click();
    await page.locator("#email").fill(account.email);
    await page.locator("#password").fill(account.password);
    await page.locator("#notice").check();
    await page.getByRole("button", { name: en ? "Sign in" : "Anmelden" }).click();
    assert.equal(await page.locator("#scenes").isChecked(), false);
    assert.equal(await page.locator("#shutters").isChecked(), false);
    await page.locator("#shutters").check();
    await page.getByRole("button", { name: en ? "Continue to Amazon" : "Weiter zu Amazon" }).click();
    const approve = async () => {
      await page.getByRole("link", { name: "Approve" }).click();
      await page.getByRole("heading", { name: en ? "Alexa is connected" : "Alexa ist verbunden" }).waitFor();
      assert.equal(page.url(), origin + "/portal/status");
    };
    await approve();
    await page.screenshot({ path: `.local/portal/${locale}-linked.png`, fullPage: true });
    await page.locator('button[value="end"]').click();
    await page.locator('button[value="manage"]').click();
    await approve();
    await page.locator('button[value="review"]').click();
    assert.equal(app.api.linked, true);
    await page.locator('button[value="disable"]').click();
    await page.getByRole("heading", { name: en ? "Alexa disconnected" : "Alexa wurde getrennt" }).waitFor();
    assert.equal(app.stats.signInCalls, en ? 1 : 2);
    assert.equal(app.api.linked, false);
    await page.close();
  }
});
