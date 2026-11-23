import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { defineComponent } from "vue";
import { mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { setLocale } from "../../i18n/index.js";
import {
  useDateTimeFormat,
  formatWithZone,
  resolveTimezoneAbbr,
  getActiveDateTimeConsumers,
  getDateTimeFormatterCacheSize,
  resetDateTimeFormatForTesting,
} from "./useDateTimeFormat.js";

function createTestConsumer() {
  return defineComponent({
    setup() {
      return useDateTimeFormat();
    },
    template: `<span class="clock">{{ liveServerClock }}</span>`,
  });
}

describe("useDateTimeFormat (FRONTEND-001 / FRONTEND-002)", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    setLocale("en");
    resetDateTimeFormatForTesting();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-21T10:00:00.000Z"));
  });

  afterEach(() => {
    resetDateTimeFormatForTesting();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shares a single ref-counted 1s interval across N mounted consumers and stops on last unmount", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const Consumer = createTestConsumer();

    expect(getActiveDateTimeConsumers()).toBe(0);

    const w1 = mount(Consumer);
    expect(getActiveDateTimeConsumers()).toBe(1);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 1000);

    const w2 = mount(Consumer);
    const w3 = mount(Consumer);
    expect(getActiveDateTimeConsumers()).toBe(3);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);

    const initialClock = w1.find(".clock").text();
    expect(w2.find(".clock").text()).toBe(initialClock);

    await vi.advanceTimersByTimeAsync(1000);
    const nextClock = w1.find(".clock").text();
    expect(nextClock).not.toBe(initialClock);
    expect(w2.find(".clock").text()).toBe(nextClock);
    expect(w3.find(".clock").text()).toBe(nextClock);

    // Unmount two of three consumers -> timer remains active
    w1.unmount();
    w2.unmount();
    expect(getActiveDateTimeConsumers()).toBe(1);
    expect(clearIntervalSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(w3.find(".clock").text()).not.toBe(nextClock);

    // Unmount final consumer -> interval is cleared
    w3.unmount();
    expect(getActiveDateTimeConsumers()).toBe(0);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);

    // Mounting a fresh consumer starts a new shared interval and resets tick to current time
    vi.setSystemTime(new Date("2026-11-21T10:05:30.000Z"));
    const w4 = mount(Consumer);
    expect(getActiveDateTimeConsumers()).toBe(1);
    expect(setIntervalSpy).toHaveBeenCalledTimes(2);
    expect(w4.find(".clock").text()).toContain("05:30");

    w4.unmount();
    expect(getActiveDateTimeConsumers()).toBe(0);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
  });

  it("caches and reuses Intl.DateTimeFormat instances across timestamps and option key orderings", () => {
    const OriginalDateTimeFormat = Intl.DateTimeFormat;
    const ctorSpy = vi.fn(function (
      this: unknown,
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions
    ) {
      return new OriginalDateTimeFormat(locales, options);
    });
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(ctorSpy as any);

    const ts1 = Date.UTC(2026, 10, 21, 10, 0, 1);
    const ts2 = Date.UTC(2026, 10, 21, 10, 0, 2);

    const out1 = formatWithZone(ts1, "Asia/Jakarta", "en", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const out2 = formatWithZone(ts2, "Asia/Jakarta", "en", {
      second: "2-digit",
      hour12: false,
      minute: "2-digit",
      hour: "2-digit",
    });

    expect(out1).toBe("17:00:01");
    expect(out2).toBe("17:00:02");
    expect(ctorSpy).toHaveBeenCalledTimes(1);
    expect(getDateTimeFormatterCacheSize()).toBe(1);

    // Different locale/timezone adds one new cached formatter
    const outId = formatWithZone(ts1, "Asia/Jakarta", "id", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    expect(outId).toBeTruthy();
    expect(ctorSpy).toHaveBeenCalledTimes(2);
    expect(getDateTimeFormatterCacheSize()).toBe(2);

    // Dynamic timezone abbreviation also reuses cached formatter
    expect(resolveTimezoneAbbr("America/New_York", new Date(ts1))).toContain("GMT");
    expect(resolveTimezoneAbbr("America/New_York", new Date(ts2))).toContain("GMT");
    expect(ctorSpy).toHaveBeenCalledTimes(3);

    // Invalid timezone falls back gracefully to cached UTC formatter
    const invalidOut = formatWithZone(ts1, "Invalid/Zone_Name", "en", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    expect(invalidOut).toBe("10:00");
  });
});
