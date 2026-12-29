import { mkdir, writeFile } from "node:fs/promises";
import extra from "../release/listings.json" with { type: "json" };
import base from "../skill-package/skill.json" with { type: "json" };

// Public release metadata only. Keep the staging template and live credentials separate.
const domain = "https://velux.t-h.cc";
const uri = process.argv[2];
if (!/^arn:aws:lambda:eu-west-1:\d{12}:function:velux-production$/.test(uri))
  throw Error("Provide the production stack's FunctionArn");
const { manifest } = structuredClone(base);
const info = manifest.publishingInformation;
info.distributionMode = "PUBLIC";
info.automaticDistribution = { isActive: false };
info.isAvailableWorldwide = false;
// All EU member states, Switzerland and the UK. Amazon also filters by store locale.
info.distributionCountries = [
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU",
  "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "CH", "GB",
];
const english = info.locales["en-GB"], german = info.locales["de-DE"];
Object.assign(english, {
  summary: "Open, close and check individual VELUX ACTIVE roller shutters or run two whole-home scenes.",
  description: [
    "Control compatible VELUX ACTIVE roller shutters by name. Open or close a shutter, set how far it opens or check its position. For a shutter called West, try “Alexa, set West to forty percent”. Zero percent means closed and one hundred percent means fully open.",
    "You need a VELUX ACTIVE account, an online gateway and compatible roller shutters. Enable the skill, sign in with your VELUX credentials on the independent setup page and review the devices. Select individual control to enable movement and position queries. You can also link for discovery alone.",
    "With one home and one compatible gateway, you can separately enable two scenes. Morgenlicht raises all shutters and blinds. Abendruhe lowers them and may also close roof windows. Review your VELUX scenario settings before use. The scene names stay in German.",
    "This free skill is an independent project by Thomas Heuberger. It uses an unofficial connection and is unaffiliated with VELUX or Netatmo. Support is available at t-h@t-h.cc."
  ].join("\n\n"),
  examplePhrases: ["Alexa, open West", "Alexa, close West", "Alexa, set West to forty percent"],
  keywords: ["roller shutters", "shutters", "blinds", "VELUX ACTIVE", "shading", "scenes"],
});
Object.assign(german, {
  summary: "Steuere einzelne VELUX ACTIVE Rollläden, prüfe ihre Position oder nutze zwei Szenen.",
  description: [
    "Öffne und schließe kompatible VELUX ACTIVE Rollläden einzeln, stelle die Öffnung in Prozent ein oder frage die Position ab. Für einen Rollladen namens West sagst du zum Beispiel „Alexa, stelle West auf vierzig Prozent“. Null Prozent bedeutet ganz geschlossen und hundert Prozent ganz geöffnet.",
    "Du brauchst ein VELUX ACTIVE Konto, ein erreichbares Gateway und kompatible Rollläden. Aktiviere den Skill, melde dich mit deinen VELUX-Zugangsdaten auf der unabhängigen Einrichtungsseite an und prüfe die Geräte. Wähle die Einzelsteuerung, um Rollläden zu bewegen und ihre Position abzufragen. Du kannst auch nur die Gerätesuche erlauben.",
    "Bei einem Zuhause mit einem kompatiblen Gateway kannst du zusätzlich zwei Szenen freigeben. Morgenlicht öffnet alle Rollläden und Rollos. Abendruhe schließt sie und kann auch Dachfenster schließen. Prüfe vorher die Szenarien in VELUX ACTIVE. Die Szenennamen bleiben auf Deutsch.",
    "Dieser kostenlose Skill ist ein unabhängiges Projekt von Thomas Heuberger. Er nutzt eine inoffizielle Schnittstelle und steht in keiner geschäftlichen Verbindung zu VELUX oder Netatmo. Unterstützung erhältst du unter t-h@t-h.cc."
  ].join("\n\n"),
  examplePhrases: ["Alexa, öffne West", "Alexa, schließe West", "Alexa, stelle West auf vierzig Prozent"],
  keywords: ["Rollladen", "Rollläden", "Rollladensteuerung", "VELUX ACTIVE", "Sonnenschutz", "Szenen"],
});
for (const [locale, entry] of Object.entries(extra)) info.locales[locale] = { name: english.name, ...entry };
info.testingInstructions = [
  "Smart Home v3. Use the same certification credentials above for all listed languages. This is a SIMULATED account with three virtual roller shutters and a virtual gateway. It cannot reach real devices or VELUX. Real users authenticate through Netatmo. The account shares the real consent, OAuth, discovery and control handlers.",
  "1. Enable the skill in Alexa. The linking website is in German or English. Read the notice, check the box and enter the supplied test credentials in the VELUX fields. The review page identifies the simulation. No invitation or registration is required.",
  "2. Select both permissions and confirm Link account / Konto verknüpfen. Expect West at 20%, East at 50%, South at 80%, plus Morgenlicht and Abendruhe. The gateway appears only during setup. Each new link starts with fresh positions.",
  "3. Use the examples in the selected store language to open and close West and set it to 40%. Check the position in Alexa. Fully open is 100%, closed is 0%. Individual control also exposes Stop West, Stop East, Stop South and Stop shutters as scenes (German: Stopp West, Stopp East, Stopp South and Stopp Rollläden). Virtual positions change immediately, so stop holds the current position.",
  "4. Activate Morgenlicht in Alexa and check all three positions at 100%. Activate Abendruhe and check all at 0%. Real installations may also close windows depending on their VELUX scenario. The simulation contains no windows.",
  "5. Disable and relink to test permissions separately. Neither selected gives discovery alone, without movement, position or scenes. Cancelling before confirmation leaves the account unlinked. Optional website setup at " + domain + "/ uses the same credentials followed by approval with the tester’s Amazon account."
].join("\n");
const policy = manifest.privacyAndCompliance = {
  allowsPurchases: false, usesPersonalInfo: true, isChildDirected: false, containsAds: false,
  shoppingKit: { isAmazonAssociatesOnAlexaEnabled: false, isShoppingActionsEnabled: false },
  // Export compliance is the publisher's declaration. Do not assert it for them.
  locales: {},
};
for (const [locale, entry] of Object.entries(info.locales)) {
  const language = locale.slice(0, 2);
  entry.smallIconUri = domain + "/legal/icon-108.png";
  entry.largeIconUri = domain + "/legal/icon-512.png";
  policy.locales[locale] = {
    privacyPolicyUrl: domain + "/legal/" + language + "/privacy",
    termsOfUseUrl: domain + "/legal/" + language + "/terms",
  };
}
Object.assign(manifest.apis.smartHome, { endpoint: { uri }, regions: { EU: { endpoint: { uri } } } });
await mkdir(".local/production", { recursive: true, mode: 0o700 });
await writeFile(".local/production/manifest.json", JSON.stringify({ manifest }, null, 2) + "\n");
