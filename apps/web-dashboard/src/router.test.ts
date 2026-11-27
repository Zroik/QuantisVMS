import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAuthStore } from "./stores/auth.js";

// The route table is the contract under test. Stub the SFCs so the test does not
// pull in template asset URLs or view dependencies.
vi.mock("./components/AppLayout.vue", () => ({ default: { name: "AppLayout" } }));
vi.mock("./views/LoginView.vue", () => ({ default: { name: "LoginView" } }));
vi.mock("./views/LiveMatrixView.vue", () => ({ default: { name: "LiveMatrixView" } }));
vi.mock("./views/TimelineView.vue", () => ({ default: { name: "TimelineView" } }));
vi.mock("./views/HardwareMonitorView.vue", () => ({ default: { name: "HardwareMonitorView" } }));
vi.mock("./views/ProcessingMonitorView.vue", () => ({ default: { name: "ProcessingMonitorView" } }));
vi.mock("./views/configuration/ConfigurationShell.vue", () => ({ default: { name: "ConfigurationShell" } }));

const { router, routes } = await import("./router/index.js");

const layoutRoute = routes.find((route) => route.path === "/");
const children = layoutRoute?.children ?? [];
const child = (path: string) => children.find((route) => route.path === path);

describe("Dashboard routing (clean restructure)", () => {
  it("registers the primary views and enforces requiresAdmin on configuration", () => {
    expect(child("live")?.name).toBe("live");
    expect(child("live")?.meta?.titleKey).toBe("nav.liveView");
    expect(child("playback")?.name).toBe("playback");
    expect(child("playback")?.meta?.titleKey).toBe("nav.playback");
    expect(child("monitor")?.name).toBe("monitor");
    expect(child("monitor")?.meta?.titleKey).toBe("nav.systemMonitor");
    expect(child("processes")?.name).toBe("processes");
    expect(child("processes")?.meta?.titleKey).toBe("nav.processes");
    expect(child("configuration")?.name).toBe("configuration");
    expect(child("configuration")?.meta?.titleKey).toBe("nav.configuration");
    expect(child("configuration")?.meta?.requiresAdmin).toBe(true);
  });

  it("redirects every legacy path to its new location", () => {
    expect(child("")?.redirect).toBe("/live");
    expect(child("matrix")?.redirect).toBe("/live");
    expect(child("timeline")?.redirect).toBe("/playback");
    expect(child("hardware")?.redirect).toBe("/monitor");
    expect(child("settings")?.redirect).toBe("/configuration");
  });

  it("removes the /vmaf route so it falls back to /live", () => {
    expect(child("vmaf")).toBeUndefined();
    const resolved = router.resolve("/vmaf");
    expect(resolved.matched[0]?.path).toBe("/:pathMatch(.*)*");
    expect(resolved.matched[0]?.redirect).toBe("/live");
  });

  it("sends unknown paths to the live view", () => {
    const fallback = routes.find((route) => route.path === "/:pathMatch(.*)*");
    expect(fallback?.redirect).toBe("/live");
  });

  it("updates document title according to route titleKey and localization", async () => {
    const { updateDocumentTitle } = await import("./router/index.js");
    updateDocumentTitle({ meta: { titleKey: "nav.liveView" } });
    expect(document.title).toContain("Live View");
  });
});

describe("Cold browser session restoration guard (Q-01)", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    setActivePinia(createPinia());
    globalThis.fetch = (async () => new Response("{}", { status: 401 })) as any;
    await router.replace("/login");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("restores admin session on cold navigation to /configuration without dropping route", async () => {
    setActivePinia(createPinia());
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/refresh") {
        return new Response(JSON.stringify({ accessToken: "cold-admin-jwt" }), { status: 200 });
      }
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ user: { id: 1, username: "admin", role: "admin" } }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as any;

    await router.push("/configuration?tab=cameras");
    const authStore = useAuthStore();

    expect(router.currentRoute.value.fullPath).toBe("/configuration?tab=cameras");
    expect(authStore.token).toBe("cold-admin-jwt");
    expect(authStore.user).toEqual({ id: 1, username: "admin", role: "admin" });
  });

  it("restores viewer session on cold navigation to /configuration and redirects to /live", async () => {
    setActivePinia(createPinia());
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/refresh") {
        return new Response(JSON.stringify({ accessToken: "cold-viewer-jwt" }), { status: 200 });
      }
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ user: { id: 2, username: "viewer", role: "viewer" } }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as any;

    await router.push("/configuration");
    const authStore = useAuthStore();

    expect(router.currentRoute.value.name).toBe("live");
    expect(authStore.isAuthenticated).toBe(true);
    expect(authStore.user?.role).toBe("viewer");
  });

  it("hydrates user and redirects guestOnly /login to /live when refresh cookie is valid", async () => {
    setActivePinia(createPinia());
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/refresh") {
        return new Response(JSON.stringify({ accessToken: "cold-guest-redirect-jwt" }), { status: 200 });
      }
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ user: { id: 1, username: "admin", role: "admin" } }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as any;

    // First move off /login so pushing /login runs the guard cleanly
    await router.push("/playback");
    setActivePinia(createPinia());
    await router.push("/login");
    const authStore = useAuthStore();

    expect(router.currentRoute.value.name).toBe("live");
    expect(authStore.token).toBe("cold-guest-redirect-jwt");
    expect(authStore.user).toEqual({ id: 1, username: "admin", role: "admin" });
  });

  it("clears auth and stays on /login without looping if /api/auth/me fails after refresh", async () => {
    setActivePinia(createPinia());
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/refresh") {
        return new Response(JSON.stringify({ accessToken: "revoked-user-jwt" }), { status: 200 });
      }
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ error: "User revoked" }), { status: 401 });
      }
      return new Response("{}", { status: 404 });
    }) as any;

    await router.push("/playback");
    const authStore = useAuthStore();

    expect(router.currentRoute.value.name).toBe("login");
    expect(authStore.token).toBeNull();
    expect(authStore.user).toBeNull();
  });

  it("redirects authenticated navigation to retired /vmaf route to /live", async () => {
    setActivePinia(createPinia());
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/refresh") {
        return new Response(JSON.stringify({ accessToken: "vmaf-redirect-jwt" }), { status: 200 });
      }
      if (url === "/api/auth/me") {
        return new Response(JSON.stringify({ user: { id: 1, username: "admin", role: "admin" } }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as any;

    await router.push("/vmaf");

    expect(router.currentRoute.value.fullPath).toBe("/live");
    expect(router.currentRoute.value.name).toBe("live");
  });
});
