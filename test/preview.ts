// Local walkthrough only. This file is never bundled into either Lambda.
// The test service supplies the devices and handles both external APIs in memory.
import { createServer } from "node:http";
import Mustache from "mustache";
import { DEVICE_NOTICE } from "../src/forms.js";
import { nowSeconds, random } from "../src/store.js";
import { languageFor, type Language } from "../src/web/i18n.js";
import { layout, style, icon } from "../src/web/templates.js";
import icons from "../src/web/icons.json" with { type: "json" };
import { account } from "./fixture.js";
import { MemoryStore } from "./local.js";
import { website } from "./portal-fixture.js";

const host = "127.0.0.1:4178", base = "http://" + host;
const sessions = new Map<string, {
  app: ReturnType<typeof website>; language: Language; cookie: string; approval?: string; touched: number;
}>();
const paths = new Set(["/", "/portal/start", "/portal/leave", "/portal/authorize", "/portal/consent", "/portal/manage",
  "/portal/status", "/portal/cancelled", "/portal/problem", "/preview/amazon"]);
const fields = new Set(["action", "state", "proof", "notice", "scenes", "shutters"]);
const copy = {
  en: {
    banner: "Local preview · Sample devices only", title: "Try a sample VELUX home",
    text: "The live version asks you to sign in to VELUX here. This preview uses a sample gateway and roller shutter.",
    notice: "Show me the sample devices.", next: "Show devices", cancel: "Cancel",
    approval: "Preview Amazon approval", approve: "Approve",
    detail: "Normally Amazon would ask you to approve access. This step only changes the sample connection on this Mac.",
  },
  de: {
    banner: "Lokale Vorschau · Nur Beispielgeräte", title: "VELUX mit Beispielgeräten testen",
    text: "Hier würdest du dich bei VELUX anmelden. Die Vorschau verwendet ein Beispiel-Gateway und einen Rollladen.",
    notice: "Zeig mir die Beispielgeräte.", next: "Geräte anzeigen", cancel: "Abbrechen",
    approval: "Amazon-Bestätigung testen", approve: "Bestätigen",
    detail: "Normalerweise bittet dich Amazon um deine Zustimmung. Hier änderst du nur die Beispielverbindung auf diesem Mac.",
  },
};
function sample(language: Language, state?: string) {
  const page = state ? `<h1>{{t.title}}</h1><p>{{t.text}}</p>
    <form action="/portal/authorize" method="post">
      <input type="hidden" name="state" value="{{state}}">
      <div class="notice"><input id="notice" type="checkbox" name="notice" value="{{notice}}" required>
        <label for="notice">{{t.notice}}</label></div>
      <button class="primary">{{t.next}}</button>
    </form><a href="/portal/leave?state={{state}}">{{t.cancel}}</a>` :
    `<h1>{{t.approval}}</h1><p>{{t.detail}}</p>
    <form action="/preview/amazon" method="post">
      <button class="primary" name="action" value="approve">{{t.approve}}</button>
      <button class="secondary" name="action" value="deny">{{t.cancel}}</button>
    </form>`;
  return Mustache.render(layout, { language, brand: "Velux Smart Home Skill", icons,
    t: copy[language], state, notice: DEVICE_NOTICE }, { page, icon, style });
}

createServer(async (req, res) => {
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'");
  res.setHeader("referrer-policy", "strict-origin");
  const back = (path: string) => res.writeHead(303, { location: path }).end();
  const fail = () => res.writeHead(400).end("Preview session ended. Open " + base + " to start again.");
  try {
    if (req.headers.host !== host || !req.url?.startsWith("/")) return fail();
    const url = new URL(req.url, base);
    if (url.origin !== base || !paths.has(url.pathname)) return res.writeHead(404).end();
    const post = req.method === "POST";
    if (post ? req.headers.origin !== base || req.headers["content-type"] !== "application/x-www-form-urlencoded" :
        req.method !== "GET") return fail();
    const now = nowSeconds();
    for (const [key, value] of sessions) if (now - value.touched > 1800) sessions.delete(key);
    const id = /(?:^|;\s*)preview=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
    let session = id && sessions.get(id);
    if (!session) {
      if (post || url.pathname !== "/") return back("/");
      const key = random();
      session = { app: website(new MemoryStore()), cookie: "", touched: now,
        language: languageFor(req.headers["accept-language"] ?? null) };
      sessions.set(key, session);
      res.setHeader("set-cookie", "preview=" + key + "; Path=/; HttpOnly; SameSite=Lax");
    }
    const lang = url.searchParams.get("lang");
    if (url.pathname === "/" && (lang === "en" || lang === "de")) {
      session.language = lang;
      return back("/");
    }
    session.touched = session.app.stats.time = now;
    const { language, app } = session;
    const show = (body: string) => {
      const banner = `<div style="background:#fff0d3;color:#603807;padding:.5rem;text-align:center;font-size:.85rem">
        ${copy[language].banner} · <a style="color:inherit;display:inline;padding:.2rem" href="/?lang=${language === "en" ? "de" : "en"}">${language === "en" ? "Deutsch" : "English"}</a></div>`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body.replace("<body>", "<body>" + banner));
    };
    let path = url.pathname + url.search, form: Record<string, string> | undefined;
    if (post) {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024) return fail();
      }
      const params = new URLSearchParams(body);
      if ([...params.keys()].some(key => !fields.has(key))) return fail();
      form = Object.fromEntries(params);
      if (url.pathname === "/portal/authorize") Object.assign(form, account);
    }
    if (url.pathname === "/preview/amazon") {
      if (!session.approval) return back("/");
      if (!form) return show(sample(language));
      path = "/portal/amazon?state=" + session.approval +
        (form.action === "approve" ? "&code=amazon-code" : "&error=access_denied");
      delete session.approval;
      form = undefined;
    }
    const result = await app.send(path, session.cookie, form, { "accept-language": language });
    if (result.cookie) session.cookie = result.cookie;
    if (result.location) {
      const destination = new URL(result.location, base);
      if (destination.origin === "https://www.amazon.com" && destination.pathname === "/ap/oa") {
        app.api.challenge = destination.searchParams.get("code_challenge")!;
        session.approval = destination.searchParams.get("state")!;
        return back("/preview/amazon");
      }
      if (destination.origin !== base || !paths.has(destination.pathname)) return fail();
      return back(destination.pathname + destination.search);
    }
    if (result.status !== 200) return fail();
    if (url.pathname === "/portal/start") {
      const state = /name="state" value="([\w-]{43})"/.exec(result.body)?.[1];
      if (!state) return fail();
      return show(sample(language, state));
    }
    if (/type="password"|type="email"/i.test(result.body)) return fail();
    return show(result.body);
  } catch { return fail(); }
}).listen(4178, "127.0.0.1", () => console.log("Local sample portal at " + base + " · Ctrl+C to stop"));
