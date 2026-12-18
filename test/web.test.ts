import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Linking, DEVICE_NOTICE } from "../src/http.js";
import { DevelopmentPairing } from "../src/pairing.js";
import { codePage, homePage, reviewPage, retryPage, signInPage, signInUnavailablePage } from "../src/pairing-page.js";
import { languageFor } from "../src/web/i18n.js";
import en from "../src/web/locales/en.json" with { type: "json" };
import de from "../src/web/locales/de.json" with { type: "json" };
import * as templates from "../src/web/templates.js";
import { config, fixture, origin } from "./fixture.js";
import { MemoryStore } from "./local.js";

test("language selection respects regional tags, weights and order, with English as fallback", () => {
  for (const [header, expected] of [
    [null, "en"], ["", "en"], ["fr-CA, es", "en"], ["*", "en"], ["en-US", "en"],
    ["de-AT", "de"], ["DE-ch", "de"], ["de-DE, en;q=0.7", "de"],
    ["de;q=0.5, en-GB;q=0.8", "en"], ["fr, de;q=0.6, en;q=0.6", "de"],
    ["de;q=0", "en"], ["de;q=bogus", "en"], ["den", "en"],
  ] as const) assert.equal(languageFor(header), expected, String(header));
});

test("both catalogs cover the same messages, interpolation parameters and template keys", () => {
  function parameters(catalog: object): unknown {
    return Object.fromEntries(Object.entries(catalog).map(([key, value]) => {
      if (typeof value !== "string") return [key, parameters(value)];
      assert(value.trim(), key);
      return [key, (value.match(/{{\w+}}/g) ?? []).sort()];
    }));
  }
  assert.deepEqual(parameters(de), parameters(en));
  for (const template of Object.values(templates)) {
    assert.doesNotMatch(template, /{{[{&]/, "use escaped Mustache fields");
    for (const [, key] of template.matchAll(/{{t\.(\w+)}}/g)) assert(Object.hasOwn(en, key!), key);
  }
});

test("concurrent hosted and private requests use their own language on the same URLs", async () => {
  const store = new MemoryStore();
  const { app, broker, params, vault } = fixture(store);
  const privateApp = new Linking(config.alexa, broker, new DevelopmentPairing(store, vault, broker.now));
  const authorize = origin + "/oauth/authorize?" + params;
  for (const [routes, url, english, german] of [
    [app, authorize, /Sign in to VELUX/, /Bei VELUX anmelden/],
    [privateApp, authorize, /One-time test code/, /Einmaliger Testcode/],
    [privateApp, origin, /Link your account to Alexa/, /Dein Konto mit Alexa verbinden/],
  ] as const) {
    await Promise.all(["de-AT", "", "en-US", "fr-FR", "de-DE"].map(async preference => {
      const language = preference.startsWith("de") ? "de" : "en";
      const response = await routes.handle(new Request(url, {
        headers: preference ? { "accept-language": preference } : {},
      }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-language"), language);
      assert.equal(response.headers.get("vary"), "Accept-Language");
      assert.equal(response.headers.get("cache-control"), "no-store");
      const html = await response.text();
      assert(html.includes('<html lang="' + language + '">'));
      assert.match(html, language === "en" ? english : german);
      assert.doesNotMatch(html, language === "en" ? german : english);
      assert.doesNotMatch(html, /<script|{{/);
    }));
  }
});

test("English setup, errors and retry pages preserve the form contract", () => {
  const brand = "VELUX Anmeldung Staging";
  const signIn = signInPage("en", brand, "state", "/cancel", "credentials");
  const code = codePage("en", "state", true);
  assert.match(signIn, /VELUX Sign-In \(Staging\)/);
  assert.match(signIn, /email address or password is incorrect/);
  assert.match(code, /has already been used/);
  for (const form of [code, signIn]) {
    assert(form.includes('name="notice" value="' + DEVICE_NOTICE + '" required'));
    assert.match(form, /VELUX terms of use/);
    assert.match(form, /Section 13\.2/);
    assert.doesNotMatch(form, / checked|Anmelden|Abbrechen/);
  }
  assert.match(homePage("en"), /never ask for your VELUX password/);
  assert.match(signInUnavailablePage("en", brand, "/cancel"), /Back to Alexa/);
  for (const reason of ["empty", "unavailable"] as const) {
    const html = retryPage("en", brand, "state", reason);
    assert.match(html, reason === "empty" ? /No gateway found/ : /couldn’t load your devices/);
    assert.match(html, /Try again/);
    assert.match(html, /value="cancel">Cancel/);
    assert.doesNotMatch(html, /value="confirm"|name="proof"/);
  }
});

test("translate counts, device kinds and unnamed homes, preserving and escaping actual names", () => {
  const gateway = { kind: "Gateway", name: "", room: "", home: 2 } as const;
  const window = { kind: "Dachfenster", name: "<Fenster>", room: "Süd & West", home: "Zuhause 2" } as const;
  assert.match(reviewPage("en", "state"), /Devices unavailable/);
  assert.match(reviewPage("en", "state", []), /No devices found/);
  assert.match(reviewPage("en", "state", [gateway]), /1 device found/);
  assert.match(reviewPage("de", "state", [gateway]), /1 Gerät gefunden/);
  const devices = [gateway, gateway, window];
  const html = reviewPage("en", "state", devices, { brand: 'A "name" <b>', proof: "proof" });
  assert.match(html, /3 devices found/);
  assert.match(html, /individual roller shutters. The gateway stays hidden/);
  assert.match(reviewPage("en", "state", devices), /only the gateways/);
  assert.match(reviewPage("de", "state", devices, { brand: "Test", proof: "proof" }),
    /die einzelnen Rollläden. Das Gateway bleibt im Hintergrund/);
  assert.match(html, /Home 2/);
  assert.match(html, /Süd &amp; West · Zuhause 2 · Roof window/);
  assert.match(html, /&lt;Fenster&gt;/);
  assert.match(html, /A &quot;name&quot; &lt;b&gt;/);
  assert.match(html, /name="proof" value="proof"/);
  assert.match(html, /Link account[\s\S]*<ul>/);
  assert.doesNotMatch(html, /<Fenster>|Dachfenster|verknüpfen/);
  const german = reviewPage("de", "state", devices);
  assert.match(german, /3 Geräte gefunden/);
  assert.match(german, /nur die Gateways/);
  assert.match(german, /Zuhause 2 · Dachfenster/);
});
