import { computed, getCurrentScope, onScopeDispose, ref } from "vue";
import { useI18n } from "../../i18n/index.js";
import { useSystemConfig } from "../config/useSystemConfig.js";

const NAMED_ZONE_ABBR: Record<string, string> = {
  "Asia/Jakarta": "WIB",
  "Asia/Pontianak": "WIB",
  "Asia/Makassar": "WITA",
  "Asia/Jayapura": "WIT",
  UTC: "UTC",
  "Etc/UTC": "UTC",
};

const MAX_FORMATTER_CACHE_SIZE = 200;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function buildFormatterCacheKey(
  locale: string,
  timeZone: string,
  options: Intl.DateTimeFormatOptions
): string {
  const entries = Object.entries(options)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${String(v)}`);
  return `${locale}|${timeZone}|${entries.join("&")}`;
}

function getCachedFormatter(
  locale: string,
  timeZone: string,
  options: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  const key = buildFormatterCacheKey(locale, timeZone, options);
  const existing = formatterCache.get(key);
  if (existing) {
    return existing;
  }
  const formatter = new Intl.DateTimeFormat(locale, {
    timeZone,
    ...options,
  });
  if (formatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = formatterCache.keys().next().value;
    if (oldestKey !== undefined) {
      formatterCache.delete(oldestKey);
    }
  }
  formatterCache.set(key, formatter);
  return formatter;
}

const sharedNowTick = ref(Date.now());
let activeTickerConsumers = 0;
let sharedClockTimer: ReturnType<typeof setInterval> | null = null;

function acquireSharedClockConsumer(): void {
  activeTickerConsumers++;
  if (activeTickerConsumers === 1) {
    sharedNowTick.value = Date.now();
    sharedClockTimer = setInterval(() => {
      sharedNowTick.value = Date.now();
    }, 1000);
  }
}

function releaseSharedClockConsumer(): void {
  if (activeTickerConsumers <= 0) return;
  activeTickerConsumers--;
  if (activeTickerConsumers === 0 && sharedClockTimer !== null) {
    clearInterval(sharedClockTimer);
    sharedClockTimer = null;
  }
}

export function getActiveDateTimeConsumers(): number {
  return activeTickerConsumers;
}

export function getDateTimeFormatterCacheSize(): number {
  return formatterCache.size;
}

export function resetDateTimeFormatForTesting(): void {
  activeTickerConsumers = 0;
  if (sharedClockTimer !== null) {
    clearInterval(sharedClockTimer);
    sharedClockTimer = null;
  }
  formatterCache.clear();
  sharedNowTick.value = Date.now();
}

export function resolveTimezoneAbbr(tz: string, date: Date = new Date()): string {
  const clean = (tz || "UTC").trim();
  if (NAMED_ZONE_ABBR[clean]) {
    return NAMED_ZONE_ABBR[clean]!;
  }
  try {
    const parts = getCachedFormatter("en-US", clean, {
      timeZoneName: "shortOffset",
    }).formatToParts(date);
    const part = parts.find((p) => p.type === "timeZoneName");
    return part?.value || clean;
  } catch {
    return "UTC";
  }
}

export function formatWithZone(
  ts: string | number | Date | null | undefined,
  tz: string,
  locale: string,
  options: Intl.DateTimeFormatOptions
): string {
  if (ts === null || ts === undefined || ts === "") return "-";
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return "-";
  const safeLocale = locale === "id" ? "id-ID" : "en-GB";
  const targetTz = tz || "UTC";
  try {
    return getCachedFormatter(safeLocale, targetTz, options).format(d);
  } catch {
    return getCachedFormatter(safeLocale, "UTC", options).format(d);
  }
}

export function useDateTimeFormat() {
  const i18n = useI18n();
  const { uiPublic } = useSystemConfig();

  if (getCurrentScope()) {
    acquireSharedClockConsumer();
    onScopeDispose(releaseSharedClockConsumer);
  }

  const activeTimezone = computed(() => uiPublic.value.timezone || "Asia/Jakarta");
  const zoneAbbr = computed(() =>
    resolveTimezoneAbbr(activeTimezone.value, new Date(sharedNowTick.value))
  );

  function formatDateTime(ts: string | number | Date | null | undefined): string {
    const formatted = formatWithZone(ts, activeTimezone.value, i18n.locale.value, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    return formatted === "-" ? "-" : `${formatted} ${zoneAbbr.value}`;
  }

  function formatTime(ts: string | number | Date | null | undefined, withZone = false): string {
    const formatted = formatWithZone(ts, activeTimezone.value, i18n.locale.value, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    if (formatted === "-") return "-";
    return withZone ? `${formatted} ${zoneAbbr.value}` : formatted;
  }

  function formatShortDate(ts: string | number | Date | null | undefined): string {
    return formatWithZone(ts, activeTimezone.value, i18n.locale.value, {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  }

  const liveServerClock = computed(() => {
    return formatTime(sharedNowTick.value, true);
  });

  return {
    activeTimezone,
    zoneAbbr,
    liveServerClock,
    formatDateTime,
    formatTime,
    formatShortDate,
  };
}
