import rosetta from "rosetta";
import en from "./locales/en.json" with { type: "json" };
import de from "./locales/de.json" with { type: "json" };

const catalogs = { en, de };
export type Language = keyof typeof catalogs;
const messages = rosetta<typeof en>(catalogs);

// The linking browser and the Echo can use different languages. Keep the
// spoken names identical in discovery and on both consent pages.
export const sceneNames = { wake_up: "Morgenlicht", bedtime: "Abendruhe" } as const;

// Pick the highest-weight supported language. On a tie keep the browser's order.
export function languageFor(header: string | null): Language {
  let language: Language = "en", best = 0;
  for (const range of header?.split(",") ?? []) {
    const match = /^\s*(en|de)(?:-[a-z0-9]{1,8})*\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/i.exec(range);
    if (!match) continue;
    const weight = Number(match[2] ?? 1);
    if (weight > best) {
      language = match[1]!.toLowerCase() as Language;
      best = weight;
    }
  }
  return language;
}

// Pass the language explicitly. Concurrent requests share the same Lambda process.
function createTranslations(language: Language) {
  const text = messages.table(language)!;
  const plural = new Intl.PluralRules(language);
  return {
    text: { ...text, sceneConsent: messages.t("sceneConsent", sceneNames, language) },
    brand: (name?: string) => {
      if (!name || name === de.testBrand) return text.testBrand;
      if (name === de.stagingBrand) return text.stagingBrand;
      return name;
    },
    // The existing private skill is listed in the Alexa app under its German name.
    instructions: messages.t("homeOpen", { skill: de.testBrand }, language),
    home: (number: number) => messages.t("unnamedHome", { number }, language),
    count: (key: "found" | "scope", count: number) =>
      messages.t([key, plural.select(count)], { count }, language),
  };
}

export const translations = { en: createTranslations("en"), de: createTranslations("de") };
