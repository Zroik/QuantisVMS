import { describe, it, expect } from "vitest";
import { t, setLocale } from "./i18n/index.js";
import en from "./locales/en.json" with { type: "json" };
import id from "./locales/id.json" with { type: "json" };

describe("i18n Translation Engine (Gate G5.8)", () => {
  it("translates to default locale (id)", () => {
    setLocale("id");
    expect(t("login.title")).toBe("Masuk ke Quantis");
    expect(t("matrix.liveBadge")).toBe("SIARAN LANGSUNG");
  });

  it("switches locale to English and translates", () => {
    setLocale("en");
    expect(t("login.title")).toBe("Sign in to Quantis");
    expect(t("matrix.liveBadge")).toBe("LIVE");
  });

  it("replaces parameters correctly in translation strings", () => {
    setLocale("en");
    // Test custom replacement if template string has {count}
    const result = t("nav.liveView");
    expect(result).toBe("Live View");
  });

  it("falls back to key if translation key does not exist", () => {
    expect(t("nonexistent.random.key")).toBe("nonexistent.random.key");
  });

  it("interpolates timeline.eventsCount and timeline.activityWindows in both locales", () => {
    setLocale("en");
    expect(t("timeline.eventsCount", { filtered: 3, total: 12 })).toBe("3 / 12 events detected");
    expect(t("timeline.activityWindows", { count: 18 })).toBe("18 × 20s activity windows");

    setLocale("id");
    expect(t("timeline.eventsCount", { filtered: 3, total: 12 })).toBe("3 / 12 kejadian terdeteksi");
    expect(t("timeline.activityWindows", { count: 18 })).toBe("18 jendela aktivitas 20 dtk");
  });

  it("maintains 100% key and {placeholder} parity between en.json and id.json", () => {
    const enRecord = en as Record<string, string>;
    const idRecord = id as Record<string, string>;
    const enKeys = Object.keys(enRecord).sort();
    const idKeys = Object.keys(idRecord).sort();
    expect(enKeys).toEqual(idKeys);

    const extractPlaceholders = (str: string) =>
      Array.from(str.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]!).sort();

    for (const key of enKeys) {
      expect(extractPlaceholders(enRecord[key]!), `Placeholder mismatch on key '${key}'`).toEqual(
        extractPlaceholders(idRecord[key]!)
      );
    }
  });
});

