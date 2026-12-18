import Mustache from "mustache";
import { portal, panorama, portalStyle } from "./web/portal-templates.js";
import { icon, style } from "./web/templates.js";
import type { Language } from "./web/i18n.js";
import icons from "./web/icons.json" with { type: "json" };
import en from "./web/locales/portal-en.json" with { type: "json" };
import de from "./web/locales/portal-de.json" with { type: "json" };

const catalogs: Record<Language, typeof en> = { en, de };
export type Notice = keyof typeof en.messages;
export function portalPage(language: Language, page: "home" | Notice, data: {
  signedIn?: boolean; existing?: boolean; end?: string; proof?: string;
} = {}) {
  const copy = catalogs[language];
  const message = page === "home" ? undefined : copy.messages[page];
  return Mustache.render(portal, {
    language, icons, copy, message, [page]: true, ...data,
    title: message?.title ?? copy.title,
  }, { icon, style, panorama, portalStyle });
}
