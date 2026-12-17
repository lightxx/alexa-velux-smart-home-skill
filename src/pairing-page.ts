import { DEVICE_NOTICE, escape } from "./forms.js";
import type { Device } from "./inventory.js";

const paths = {
  roof: "M2 12 12 3l10 9M5 10v11h14V10M10 21v-7h4v7",
  check: "m5 12 4 4L19 6",
  arrow: "M4 12h16m-7-7 7 7-7 7",
  hub: "M4 14h16a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1M7 17h.1M6 6a9 9 0 0 1 12 0M9 9a5 5 0 0 1 6 0M12 12h.01",
  window: "M8 3h13l-5 18H3zM6 9h13M10 15l4-3",
  shade: "M3 4h18v3H3zM5 7v13h14V7M5 10h14M5 13h14M5 16h14",
  sensor: "M10 14V5a3 3 0 0 0-6 0v9a5 5 0 1 0 6 0ZM7 9v9m8-12h5m-5 4h3m-3 4h5",
  switch: "M13 3H4v18h9M9 12h12m-5-5 5 5-5 5",
  motor: "M12 3v18M6 9l6-6 6 6M6 15l6 6 6-6",
};
const icons: Record<Device["kind"], keyof typeof paths> = {
  Gateway: "hub", Dachfenster: "window", Rollladen: "shade", Rollo: "shade", Markise: "shade",
  Raumklimasensor: "sensor", Abwesenheitsschalter: "switch", Antrieb: "motor", "VELUX Gerät": "roof",
};
function icon(key: keyof typeof paths) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
    stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${paths[key]}"/></svg>`;
}

function page(body: string, brand = "VELUX Verbindungstest") {
  return `<!doctype html><html lang="de"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(brand)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f4f7f7;color:#102e39;font:1rem/1.45 system-ui,sans-serif}
main{max-width:31rem;margin:auto;padding:1.55rem clamp(1rem,5.5vw,1.8rem) 2rem;overflow-wrap:anywhere}
header,.status,.primary,li,.tile{display:flex;align-items:center;gap:.56rem}
svg{width:1.35rem;height:1.35rem;flex:none}
header{color:#145c54;font-size:.95rem;font-weight:700;margin-bottom:1.65rem}
.status{color:#126253;font-size:.875rem;font-weight:600;gap:.4rem}
.status svg{border-radius:50%;padding:.15rem;color:#fff;background:#157c64;width:1.15rem;height:1.15rem;stroke-width:3}
h1{font-size:clamp(1.65rem,7.6vw,2rem);line-height:1.16;letter-spacing:-.035em;margin:.5rem 0 .65rem}
p{color:#425963;margin:.65rem 0 1.15rem}
a{display:block;text-align:center;padding:.75rem;color:#285561;font-weight:600;text-underline-offset:.2rem}
input[type=text],input[type=email],input[type=password],button{font:inherit;width:100%;border-radius:.7rem;border:1px solid #97adaf;padding:.85rem}
button.secondary{border:none;background:none;text-decoration:underline;color:#285561;cursor:pointer}
button.primary{font-weight:650;cursor:pointer;border:none}
label{font-weight:600;display:block;margin-bottom:.4rem}input[type=text]{font-size:1.13rem;letter-spacing:.08em;margin-bottom:.95rem}
input[type=email],input[type=password]{font-size:1.05rem;margin-bottom:.95rem}
.notice{display:flex;align-items:flex-start;gap:.72rem;padding:.9rem;border-radius:.75rem;
background:#fff;border:1px solid #d6e2e2;margin:0 0 1rem}
.notice input{width:1.35rem;height:1.35rem;flex:none;accent-color:#086255;margin:.06rem 0 0;cursor:pointer}
.notice label{font-size:.94rem;font-weight:450;cursor:pointer}
.notice a{display:inline;padding:0;font-size:.86rem}
:focus-visible{outline:3px solid #286bc3;outline-offset:3px}
.primary{justify-content:center;gap:.7rem;min-height:3.25rem;text-decoration:none;background:#086255;color:#fff;border-radius:.8rem}
.primary:active,.primary:hover{background:#064c43}
aside{background:#fff0d3;color:#754d12;padding:.8rem;border-radius:.65rem;margin:1rem 0}
small{display:block;color:#506470;font-size:.85rem}
h2{font-size:1rem;margin:1rem 0 .65rem}
ul{list-style:none;padding:0;margin:0;background:white;border-radius:1rem;border:1px solid #dfe8e8}
li{padding:.88rem 1rem;gap:.85rem}
li+li{border-top:1px solid #e8eeee}
.tile{width:2.55rem;height:2.55rem;background:#e6f4f0;border-radius:.75rem;justify-content:center;flex:none;color:#106659}
.hub{background:#e8f1fb;color:#23578b}
.sensor,.switch{background:#fcf1dd;color:#895315}
b{font-weight:620}li small{margin-top:.1rem}
</style><main><header>${icon("roof")}${escape(brand)}</header>${body}</main></html>`;
}

export function homePage() {
  return page(`<h1>Dein Konto mit Alexa verbinden</h1>
<p>Öffne in der Alexa-App den privaten Skill <b>VELUX Verbindungstest</b> und starte dort die Kontoverknüpfung.</p>
<h2>Was passiert beim Test?</h2>
<p>Nach der Anmeldung siehst du die Geräte aus deinem VELUX Konto. Du entscheidest, ob du das Konto mit Alexa verknüpfen möchtest.</p>
<p>Alexa erkennt derzeit nur das Gateway. Die Gerätesteuerung ist deaktiviert.</p>
<small>Unabhängiger Entwicklungstest. Diese Seite fragt niemals nach deinem VELUX Passwort.</small>`);
}

function actions(state: string, action: "review" | "confirm", label: string) {
  const callback = "/oauth/callback?state=" + encodeURIComponent(state);
  return `<a class="primary" href="${callback}&amp;code=${action}">${label}${icon("arrow")}</a>
<a href="${callback}&amp;error=access_denied">Abbrechen</a>`;
}

const notice = `<div class="notice">
<input id="notice" type="checkbox" name="notice" value="${DEVICE_NOTICE}" required autocomplete="off">
<div><label for="notice">Ich verstehe, dass dieser unabhängige Test gegen die VELUX-Nutzungsbedingungen verstoßen kann. Ich erlaube dem Skill, meine Geräteliste abzurufen.</label>
<a href="https://www.velux.at/rechtliche-informationen/active-nutzungsbedingungen" rel="noreferrer">VELUX ACTIVE · Abschnitt 13.2</a></div>
</div>`;

export function codePage(state: string, invalid = false) {
  return page(`<h1>Testkonto mit Alexa verbinden</h1>
<p>Der Testcode gilt zehn Minuten. Gib hier niemals dein VELUX-Passwort ein.</p>
${invalid ? '<aside role="alert">Der Code ist ungültig, abgelaufen oder bereits verwendet. Prüfe den Code und versuche es erneut.</aside>' : ""}
<form action="/oauth/callback" method="post">
<input type="hidden" name="state" value="${escape(state)}">
<label for="invite">Einmaliger Testcode</label>
<input id="invite" type="text" name="invite" autocomplete="one-time-code" inputmode="numeric" placeholder="16 Ziffern" pattern="[0-9 ]{16,19}" maxlength="19" required>
${notice}
<button class="primary" type="submit">Geräte anzeigen${icon("arrow")}</button>
</form>
<a href="/oauth/callback?state=${encodeURIComponent(state)}&amp;error=access_denied">Abbrechen</a>
<small>Erst im nächsten Schritt entscheidest du, ob du dein Konto mit Alexa verknüpfst.</small>
`);
}

function deviceRow({ name, kind, home, room }: Device) {
  const key = icons[kind];
  const title = name || kind;
  const detail = [room, home, name && name !== kind ? kind : ""].filter(Boolean).join(" · ");
  return `<li><span class="tile ${key}">${icon(key)}</span><div><b dir="auto">${escape(title)}</b>
${detail ? `<small>${escape(detail)}</small>` : ""}</div></li>`;
}

export function reviewPage(state: string, devices?: Device[], hosted?: { brand: string; proof: string }) {
  if (!devices) return page(`<h1>Geräte nicht erreichbar</h1>
    <p>Wir konnten die Geräteliste von VELUX gerade nicht laden. Dein Konto ist noch nicht mit Alexa verknüpft.</p>
    ${actions(state, "review", "Erneut versuchen")}`);
  const count = devices.length, hubs = devices.filter(d => d.kind === "Gateway").length;
  const heading = count === 0 ? "Keine Geräte gefunden" : count === 1 ? "1 Gerät gefunden" : count + " Geräte gefunden";
  const scope = hubs === 1 ? "das Gateway" : "die Gateways";
  return page(`<div class="status">${icon("check")}Bei VELUX angemeldet</div>
<h1>${heading}</h1>
${hubs ? `<p>Alexa erkennt in diesem Test nur ${scope}. Die Gerätesteuerung ist noch deaktiviert.</p>
${hosted ? consentActions(state, hosted.proof) : actions(state, "confirm", "Konto verknüpfen")}` :
    `<aside>Für den Test brauchst du ein VELUX Gateway. Prüfe, ob es in diesem Konto eingerichtet ist.</aside>
${actions(state, "review", "Erneut versuchen")}`}
${count ? `<h2>Deine VELUX Geräte</h2><ul>${devices.map(deviceRow).join("")}</ul>` : ""}`, hosted?.brand);
}

export function signInUnavailablePage(brand: string, cancel: string) {
  return page(`<h1>Anmeldung derzeit nicht möglich</h1>
<p role="alert">Dein Konto wurde nicht verknüpft. Bitte starte die Verknüpfung später in der Alexa-App erneut.</p>
<a class="primary" href="${escape(cancel)}">Zurück zu Alexa</a>`, brand);
}

export function signInPage(brand: string, state: string, cancel: string, error?: "credentials") {
  const message = error === "credentials"
    ? "E-Mail-Adresse oder Passwort ist falsch. Bitte versuche es erneut."
    : "";
  return page(`<h1>Bei VELUX anmelden</h1>
<p>Gib deine VELUX-Zugangsdaten ein. Der Skill meldet dich damit einmalig bei VELUX an und speichert dein Passwort nicht. Danach siehst du deine Geräte und entscheidest, ob du dein Konto mit Alexa verknüpfen möchtest.</p>
${message ? `<aside role="alert">${message}</aside>` : ""}
<form action="/oauth/authorize" method="post" autocomplete="on">
<input type="hidden" name="state" value="${escape(state)}">
<label for="email">VELUX E-Mail-Adresse</label>
<input id="email" type="email" name="email" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" maxlength="254" required>
<label for="password">VELUX Passwort</label>
<input id="password" type="password" name="password" autocomplete="current-password" maxlength="256" required>
${notice}
<button class="primary" type="submit">Anmelden${icon("arrow")}</button>
</form>
<a href="${escape(cancel)}">Abbrechen</a>
<small>Dein Passwort wird nur zur Anmeldung an VELUX verwendet und nicht gespeichert. Zugriffstokens werden verschlüsselt gespeichert. Die Gerätesteuerung ist deaktiviert.</small>`, brand);
}

function consentActions(state: string, proof?: string) {
  const hidden = `<input type="hidden" name="state" value="${escape(state)}">`;
  const primary = proof ? `<form method="post" action="/oauth/consent">
${hidden}
<input type="hidden" name="proof" value="${escape(proof)}">
<button class="primary" type="submit" name="action" value="confirm">Konto verknüpfen${icon("arrow")}</button>
</form>` : `<a class="primary" href="/oauth/consent?state=${encodeURIComponent(state)}">Erneut versuchen${icon("arrow")}</a>`;
  return `${primary}
<form method="post" action="/oauth/consent">
${hidden}
<button class="secondary" type="submit" name="action" value="cancel">Abbrechen</button>
</form>`;
}

export function retryPage(brand: string, state: string, error: "empty" | "unavailable") {
  const message = error === "empty"
    ? "Kein Gateway gefunden. Prüfe, ob in deinem VELUX Konto ein Gateway eingerichtet ist."
    : "Die Geräteliste konnte nicht geladen werden. Versuche es erneut oder brich die Verknüpfung ab.";
  return page(`<div class="status">${icon("check")}Bei VELUX angemeldet</div>
<h1>Deine Geräte prüfen</h1>
<aside role="alert">${message}</aside>
<p>Dein Konto ist noch nicht mit Alexa verknüpft.</p>
${consentActions(state)}`, brand);
}
