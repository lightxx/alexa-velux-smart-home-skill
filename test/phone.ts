import { strict as assert } from "node:assert";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { config, fixture, origin, redirect } from "./fixture.js";
import { MemoryStore } from "./local.js";
import { Linking } from "../src/http.js";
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
