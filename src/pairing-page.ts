import Mustache from "mustache";
import { DEVICE_NOTICE } from "./forms.js";
import type { Device } from "./inventory.js";
import * as templates from "./web/templates.js";
import icons from "./web/icons.json" with { type: "json" };
import { translations, type Language } from "./web/i18n.js";

const tiles: Record<Device["kind"], keyof typeof icons> = {
  Gateway: "hub", Dachfenster: "window", Rollladen: "shade", Rollo: "shade", Markise: "shade",
  Raumklimasensor: "sensor", Abwesenheitsschalter: "switch", Antrieb: "motor", "VELUX Gerät": "roof",
};

function render(language: Language, page: string, data: object, brand?: string) {
  const copy = translations[language];
  return Mustache.render(templates.layout, {
    language, brand: copy.brand(brand), t: copy.text, icons, noticeVersion: DEVICE_NOTICE, ...data,
  }, { page, icon: templates.icon, notice: templates.notice, disclaimer: templates.disclaimer, style: templates.style });
}

export function homePage(language: Language) {
  return render(language, templates.home, { instructions: translations[language].instructions });
}

export function codePage(language: Language, state: string, invalid = false) {
  return render(language, templates.invite, { state, invalid });
}

export function signInPage(language: Language, brand: string, state: string, cancel: string, error?: "credentials", website = false) {
  return render(language, templates.signIn, { state, cancel, base: website ? "portal" : "oauth", invalid: error === "credentials" }, brand);
}

export function signInUnavailablePage(language: Language, brand: string, cancel: string) {
  return render(language, templates.unavailable, { cancel }, brand);
}

export function reviewPage(language: Language, state: string, devices?: Device[],
                           hosted?: { brand: string; proof: string; simulated?: boolean; scenes?: string; shutters?: string; website?: boolean }) {
  const copy = translations[language];
  const t = copy.text;
  const hubs = devices?.filter(d => d.kind === "Gateway").length ?? 0;
  const rows = devices?.map(({ name, kind, home, room }) => {
    const tile = tiles[kind], label = t.kinds[kind];
    const location = typeof home === "number" ? copy.home(home) : home;
    const detail = [room, location, name && name !== label ? label : ""].filter(Boolean).join(" · ");
    return { tile, path: icons[tile], title: name || label, detail };
  });
  return render(language, templates.review, {
    state, hosted, base: hosted?.website ? "portal" : "oauth", signedIn: !!devices && !hosted?.simulated,
    heading: !devices ? t.offlineTitle : devices.length ? copy.count("found", devices.length) : t.noDevices,
    message: !devices ? t.offlineHelp : !hubs ? "" : hosted?.scenes || hosted?.shutters ? t.sceneScope :
      hosted ? t.hostedScope : copy.count("scope", hubs),
    warning: devices && !hubs && t.needGateway,
    action: hubs ? "confirm" : "review", label: hubs ? t.link : t.retry,
    hasDevices: !!rows?.length, devices: rows,
  }, hosted?.brand);
}

export function retryPage(language: Language, brand: string, state: string, error: "empty" | "unavailable" | "unsupported", website = false) {
  const t = translations[language].text;
  return render(language, templates.review, {
    state, hosted: true, base: website ? "portal" : "oauth", signedIn: true, retry: true, heading: t.reviewTitle,
    warning: error === "empty" ? t.missingGateway : error === "unsupported" ? t.noShutters : t.loadError,
  }, brand);
}
