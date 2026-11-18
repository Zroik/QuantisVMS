import { computed, onMounted, onUnmounted, ref } from "vue";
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

export function resolveTimezoneAbbr(tz: string, date: Date = new Date()): string {
  const clean = (tz || "UTC").trim();
  if (NAMED_ZONE_ABBR[clean]) {
    return NAMED_ZONE_ABBR[clean]!;
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: clean,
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
  try {
    return new Intl.DateTimeFormat(safeLocale, {
      timeZone: tz || "UTC",
      ...options,
    }).format(d);
  } catch {
    return new Intl.DateTimeFormat(safeLocale, {
      timeZone: "UTC",
      ...options,
    }).format(d);
  }
}

export function useDateTimeFormat() {
  const i18n = useI18n();
  const { uiPublic } = useSystemConfig();
  const nowTick = ref(Date.now());
  let clockTimer: ReturnType<typeof setInterval> | null = null;

  onMounted(() => {
    clockTimer = setInterval(() => {
      nowTick.value = Date.now();
    }, 1000);
  });

  onUnmounted(() => {
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  });

  const activeTimezone = computed(() => uiPublic.value.timezone || "Asia/Jakarta");
  const zoneAbbr = computed(() => resolveTimezoneAbbr(activeTimezone.value, new Date(nowTick.value)));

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
    return formatTime(nowTick.value, true);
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
