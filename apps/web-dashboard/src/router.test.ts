import { describe, it, expect, vi } from "vitest";

// The route table is the contract under test. Stub the SFCs so the test does not
// pull in template asset URLs or view dependencies.
vi.mock("./components/AppLayout.vue", () => ({ default: { name: "AppLayout" } }));
vi.mock("./views/LoginView.vue", () => ({ default: { name: "LoginView" } }));
vi.mock("./views/LiveMatrixView.vue", () => ({ default: { name: "LiveMatrixView" } }));
vi.mock("./views/TimelineView.vue", () => ({ default: { name: "TimelineView" } }));
vi.mock("./views/HardwareMonitorView.vue", () => ({ default: { name: "HardwareMonitorView" } }));
vi.mock("./views/vmaf/VmafTelemetryView.vue", () => ({ default: { name: "VmafTelemetryView" } }));
vi.mock("./views/configuration/ConfigurationShell.vue", () => ({ default: { name: "ConfigurationShell" } }));

const { routes } = await import("./router/index.js");

const layoutRoute = routes.find((route) => route.path === "/");
const children = layoutRoute?.children ?? [];
const child = (path: string) => children.find((route) => route.path === path);

describe("Dashboard routing (clean restructure)", () => {
  it("registers the primary views and enforces requiresAdmin on configuration", () => {
    expect(child("live")?.name).toBe("live");
    expect(child("playback")?.name).toBe("playback");
    expect(child("monitor")?.name).toBe("monitor");
    expect(child("vmaf")?.name).toBe("vmaf-telemetry");
    expect(child("configuration")?.name).toBe("configuration");
    expect(child("configuration")?.meta?.requiresAdmin).toBe(true);
  });

  it("redirects every legacy path to its new location", () => {
    expect(child("")?.redirect).toBe("/live");
    expect(child("matrix")?.redirect).toBe("/live");
    expect(child("timeline")?.redirect).toBe("/playback");
    expect(child("hardware")?.redirect).toBe("/monitor");
    expect(child("settings")?.redirect).toBe("/configuration");
  });

  it("registers the VMAF telemetry center route under AppLayout", () => {
    expect(child("vmaf")?.name).toBe("vmaf-telemetry");
    expect(child("vmaf")?.component).toBeDefined();
    expect(child("vmaf")?.meta?.requiresAuth).toBe(true);
  });

  it("sends unknown paths to the live view", () => {
    const fallback = routes.find((route) => route.path === "/:pathMatch(.*)*");
    expect(fallback?.redirect).toBe("/live");
  });
});
