import { describe, it, expect, beforeEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { useThemeStore } from "./stores/theme.js";
import { useAuthStore } from "./stores/auth.js";
import { useTelemetryStore } from "./stores/telemetry.js";
import { normalizeDetectionBox } from "./stores/socket.js";

const socketHandlers = new Map<string, (...args: any[]) => void>();
const mockSocket = {
  on: vi.fn((event: string, cb: (...args: any[]) => void) => {
    socketHandlers.set(event, cb);
  }),
  emit: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
};

vi.mock("socket.io-client", () => ({
  io: vi.fn(() => mockSocket),
}));

describe("Pinia Dashboard Stores", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
    socketHandlers.clear();
    vi.clearAllMocks();
  });

  describe("Theme Store (Spec §11 - Light/Dark & Manual Toggle)", () => {
    it("toggles between light and dark modes and persists to localStorage", () => {
      const themeStore = useThemeStore();
      themeStore.applyTheme("light");
      expect(themeStore.theme).toBe("light");
      expect(localStorage.getItem("vms_theme")).toBe("light");

      themeStore.toggleTheme();
      expect(themeStore.theme).toBe("dark");
      expect(localStorage.getItem("vms_theme")).toBe("dark");

      themeStore.toggleTheme();
      expect(themeStore.theme).toBe("light");
    });

    it("synchronizes dataset.theme, dataset.themeSetting, and colorScheme", () => {
      const themeStore = useThemeStore();
      themeStore.applyTheme("dark");
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(document.documentElement.dataset.themeSetting).toBe("dark");
      expect(document.documentElement.style.colorScheme).toBe("dark");
      expect(document.documentElement.classList.contains("dark")).toBe(true);

      themeStore.applyTheme("system");
      expect(themeStore.setting).toBe("system");
      expect(document.documentElement.dataset.themeSetting).toBe("system");
      expect(localStorage.getItem("vms_theme_mode")).toBe("system");
    });

    it("centers the reveal on the icon even when the theme button has a label", async () => {
      const themeStore = useThemeStore();
      const mockButton = document.createElement("button");
      mockButton.id = "theme";
      mockButton.getBoundingClientRect = () => ({
        left: 20,
        top: 100,
        width: 44,
        height: 44,
        right: 64,
        bottom: 144,
        x: 20,
        y: 100,
        toJSON: () => {},
      });
      document.body.appendChild(mockButton);
      const icon = document.createElement("span");
      icon.setAttribute("data-theme-icon", "");
      icon.getBoundingClientRect = () => new DOMRect(28, 113, 18, 18);
      mockButton.appendChild(icon);

      let capturedKeyframes: any = null;
      (document as any).documentElement.animate = (keyframes: any) => {
        capturedKeyframes = keyframes;
        return { onfinish: null };
      };

      (document as any).startViewTransition = (callback: () => void) => {
        callback();
        return {
          ready: Promise.resolve(),
          finished: Promise.resolve(),
        };
      };

      // Mouse clicked at offset corner (clientX: 25, clientY: 105) inside button
      const clickEvent = {
        currentTarget: mockButton,
        clientX: 25,
        clientY: 105,
      } as unknown as MouseEvent;

      themeStore.applyTheme("light");
      themeStore.toggleTheme(clickEvent);

      await Promise.resolve();
      expect(capturedKeyframes).toBeTruthy();
      expect(capturedKeyframes.clipPath[0]).toContain("37px 122px");
      expect(capturedKeyframes.clipPath[1]).toContain("37px 122px");

      document.body.removeChild(mockButton);
      delete (document as any).startViewTransition;
    });
  });

  describe("Auth Store (Spec §5)", () => {
    it("keeps access token strictly in memory and clears auth state on logout", async () => {
      const authStore = useAuthStore();
      authStore.token = "in-memory-access-token";
      expect(authStore.isAuthenticated).toBe(true);
      expect(localStorage.length).toBe(0);

      await authStore.logout();

      expect(authStore.token).toBeNull();
      expect(authStore.isAuthenticated).toBe(false);
    });

    it("accepts a valid access token on cold refresh when token.value is null", async () => {
      const authStore = useAuthStore();
      expect(authStore.token).toBeNull();

      const mockTransport = async () =>
        new Response(JSON.stringify({ accessToken: "cold-restored-jwt", expiresIn: 900 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });

      const ok = await authStore.refreshAccessToken(mockTransport);
      expect(ok).toBe(true);
      expect(authStore.token).toBe("cold-restored-jwt");
      expect(authStore.isAuthenticated).toBe(true);
    });

    it("clears auth and returns false when refresh 200 OK omits accessToken", async () => {
      const authStore = useAuthStore();
      authStore.setTokens("stale-token");

      const mockTransport = async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });

      const ok = await authStore.refreshAccessToken(mockTransport);
      expect(ok).toBe(false);
      expect(authStore.token).toBeNull();
      expect(authStore.isAuthenticated).toBe(false);
    });

    it("discards late cold refresh response when logout() runs while refresh is in flight", async () => {
      const authStore = useAuthStore();
      expect(authStore.token).toBeNull();

      let resolveRefresh!: (res: Response) => void;
      const delayedTransport = () =>
        new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });

      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response("{}", { status: 200 })) as any;

      try {
        const refreshPending = authStore.refreshAccessToken(delayedTransport);
        await authStore.logout();

        resolveRefresh(
          new Response(JSON.stringify({ accessToken: "late-jwt" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );

        const ok = await refreshPending;
        expect(ok).toBe(false);
        expect(authStore.token).toBeNull();
        expect(authStore.isAuthenticated).toBe(false);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });
  });

  describe("Socket detection wire contract", () => {
    it("normalizes the worker's {cls,conf,x1..y2} payload into the overlay shape", () => {
      const box = normalizeDetectionBox({ cls: 0, conf: 0.91, x1: 0.1, y1: 0.2, x2: 0.3, y2: 0.4 });
      expect(box).toEqual({
        bbox: [0.1, 0.2, 0.3, 0.4],
        confidence: 0.91,
        class_id: 0,
        class_name: "person",
      });
    });

    it("drops malformed boxes instead of rendering undefined", () => {
      expect(normalizeDetectionBox({ cls: 0, conf: 0.9 })).toBeNull();
    });
  });

  describe("Telemetry Store (Spec §8)", () => {
    it("buffers live hardware telemetry history with 30-sample FIFO cap and omits VMAF probe state", () => {
      const telemetryStore = useTelemetryStore();
      expect("probeSteps" in telemetryStore).toBe(false);
      expect("fetchVmafProbes" in telemetryStore).toBe(false);
      expect("triggerManualProbe" in telemetryStore).toBe(false);

      for (let i = 1; i <= 35; i++) {
        telemetryStore.applyLiveHwStats({
          queue: { queued: i, probing: 1, encoding: 0, verifying: 0 },
          savings: { totalRawBytes: 1000, totalCompressedBytes: 400, savingsPct: 60 },
          hardware: {
            cpuPercent: i,
            gpuUtil: i * 2,
            vramUsedMb: 1024,
            network: { totalIngestMbps: 5.25, totalReceivedBytes: 1024, streams: [] },
          },
        });
      }

      expect(telemetryStore.historyCpu.length).toBe(30);
      expect(telemetryStore.historyCpu[0]).toBe(6);
      expect(telemetryStore.historyCpu[29]).toBe(35);
      expect(telemetryStore.historyGpu.length).toBe(30);
      expect(telemetryStore.historyVram.length).toBe(30);
      expect(telemetryStore.historyNet.length).toBe(30);
      expect(telemetryStore.queueStatus).toEqual({ queued: 35, probing: 1, encoding: 0, verifying: 0 });
      expect(telemetryStore.savingsSummary).toEqual({
        totalRawBytes: 1000,
        totalCompressedBytes: 400,
        savingsPct: 60,
      });
    });

    it("registers recording, AI, alert, and hardware socket listeners without VMAF probe listeners", async () => {
      const { useSocketStore } = await import("./stores/socket.js");
      const authStore = useAuthStore();
      authStore.setTokens("socket-jwt");

      const socketStore = useSocketStore();
      const telemetryStore = useTelemetryStore();
      expect("vmafProgress" in socketStore).toBe(false);

      socketStore.connect();

      expect(socketHandlers.has("transcode:probe_step")).toBe(false);
      expect(socketHandlers.has("vmaf:progress")).toBe(false);
      expect(socketHandlers.has("recording:status")).toBe(true);
      expect(socketHandlers.has("ai:detections")).toBe(true);
      expect(socketHandlers.has("system:alert")).toBe(true);
      expect(socketHandlers.has("ai:class_state")).toBe(true);
      expect(socketHandlers.has("hw:stats")).toBe(true);

      socketHandlers.get("recording:status")?.({ recording_id: 42, status: "ENCODING" });
      expect(socketStore.recordingStatusUpdates[42]).toBe("ENCODING");

      socketHandlers.get("ai:detections")?.({
        camera_id: 7,
        boxes: [{ cls: 0, conf: 0.9, x1: 0.1, y1: 0.1, x2: 0.4, y2: 0.4 }],
      });
      expect(socketStore.cameraDetections[7]?.boxes).toHaveLength(1);

      socketHandlers.get("system:alert")?.({ level: "warn", type: "disk_high", message: "High disk" });
      expect(socketStore.systemAlerts[0]?.message).toBe("High disk");

      socketHandlers.get("hw:stats")?.({ hardware: { cpuPercent: 18, gpuUtil: 22, vramUsedMb: 2048 } });
      expect(telemetryStore.hwStats.cpuPercent).toBe(18);
      expect(telemetryStore.isStale).toBe(false);
    });

    it("clears cameras, telemetry, socket state, and config draft state on clearAuth()", async () => {
      const { useCamerasStore } = await import("./stores/cameras.js");
      const { useSocketStore } = await import("./stores/socket.js");
      const { useSystemConfig } = await import("./modules/config/useSystemConfig.js");

      const authStore = useAuthStore();
      const camerasStore = useCamerasStore();
      const telemetryStore = useTelemetryStore();
      const socketStore = useSocketStore();
      const sysCfg = useSystemConfig();

      authStore.setTokens("session-token");
      camerasStore.cameras = [{ id: 9, name: "Vault Cam" } as any];
      telemetryStore.applyLiveHwStats({
        queue: { queued: 3, probing: 1, encoding: 0, verifying: 0 },
        savings: { totalRawBytes: 500, totalCompressedBytes: 250, savingsPct: 50 },
        hardware: { cpuPercent: 25, gpuUtil: 40, vramUsedMb: 1024 },
      });
      socketStore.recordingStatusUpdates[99] = "PROBING";
      sysCfg.isLoaded.value = true;
      sysCfg.lastError.value = "Admin role required";

      authStore.clearAuth();

      expect(camerasStore.cameras).toEqual([]);
      expect(telemetryStore.historyCpu).toEqual([]);
      expect(telemetryStore.historyGpu).toEqual([]);
      expect(telemetryStore.queueStatus).toEqual({ queued: 0, probing: 0, encoding: 0, verifying: 0 });
      expect(telemetryStore.savingsSummary).toEqual({
        totalRawBytes: 0,
        totalCompressedBytes: 0,
        savingsPct: 0,
      });
      expect(telemetryStore.isStale).toBe(true);
      expect(socketStore.recordingStatusUpdates).toEqual({});
      expect(sysCfg.isLoaded.value).toBe(false);
      expect(sysCfg.lastError.value).toBeNull();
    });

    it("prevents delayed /api/auth/me or refresh from reinstating credentials after logout", async () => {
      const authStore = useAuthStore();
      authStore.setTokens("active-token");

      let resolveMe!: (val: any) => void;
      const originalFetch = globalThis.fetch;
      globalThis.fetch = ((input: any) => {
        const url = String(input);
        if (url === "/api/auth/me") {
          return new Promise((resolve) => {
            resolveMe = () => {
              resolve(
                new Response(
                  JSON.stringify({ user: { id: 1, username: "admin", role: "admin" } }),
                  { status: 200 }
                )
              );
            };
          });
        }
        if (url === "/api/auth/logout") {
          return Promise.resolve(new Response("{}", { status: 200 }));
        }
        return Promise.resolve(new Response("{}", { status: 200 }));
      }) as any;

      try {
        const fetchUserPromise = authStore.fetchCurrentUser();
        // User logs out while fetchCurrentUser is in flight
        await authStore.logout();
        expect(authStore.isAuthenticated).toBe(false);
        expect(authStore.token).toBeNull();
        expect(authStore.user).toBeNull();

        // Late response arrives
        resolveMe(null);
        await fetchUserPromise;

        // Credentials must NOT be reinstated
        expect(authStore.token).toBeNull();
        expect(authStore.user).toBeNull();
        expect(authStore.isAuthenticated).toBe(false);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("marks telemetry as stale and clears detections when socket disconnects", async () => {
      const { useSocketStore } = await import("./stores/socket.js");
      const socketStore = useSocketStore();
      const telemetryStore = useTelemetryStore();

      telemetryStore.applyLiveHwStats({
        hardware: { cpuPercent: 25, gpuUtil: 10, vramUsedMb: 500 },
      });
      expect(telemetryStore.isStale).toBe(false);
      expect(telemetryStore.lastReceivedAt).not.toBeNull();

      socketStore.cameraDetections[1] = {
        cameraId: 1,
        timestamp: Date.now(),
        boxes: [],
      };
      expect(socketStore.cameraDetections[1]).toBeDefined();

      socketStore.disconnect();

      expect(telemetryStore.isStale).toBe(true);
      expect(socketStore.cameraDetections).toEqual({});
    });

    it("refreshes token and reconnects automatically after io server disconnect, and syncs rotated tokens via auth:refresh", async () => {
      vi.useFakeTimers();
      const { useSocketStore } = await import("./stores/socket.js");
      const authStore = useAuthStore();
      const socketStore = useSocketStore();
      const refreshSpy = vi
        .spyOn(authStore, "refreshAccessToken")
        .mockImplementation(async () => {
          authStore.setTokens("refreshed-jwt");
          return true;
        });

      try {
        authStore.setTokens("initial-jwt");
        socketStore.connect();
        socketHandlers.get("connect")?.();
        expect(socketStore.isConnected).toBe(true);

        // Rotating token while connected notifies open socket via auth:refresh
        authStore.setTokens("rotated-jwt-1");
        await Promise.resolve();
        expect(mockSocket.emit).toHaveBeenCalledWith(
          "auth:refresh",
          { token: "rotated-jwt-1" },
          expect.any(Function)
        );

        // Simulate forced server disconnect (e.g. stale tokenExp kicked on packet)
        socketHandlers.get("disconnect")?.("io server disconnect");
        expect(socketStore.isConnected).toBe(false);
        expect(mockSocket.connect).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1100);
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(mockSocket.connect).toHaveBeenCalledTimes(1);

        // Explicit client disconnect must NOT auto-reconnect
        mockSocket.connect.mockClear();
        refreshSpy.mockClear();
        socketHandlers.get("disconnect")?.("io client disconnect");
        await vi.advanceTimersByTimeAsync(5000);
        expect(refreshSpy).not.toHaveBeenCalled();
        expect(mockSocket.connect).not.toHaveBeenCalled();
      } finally {
        socketStore.disconnect();
        vi.useRealTimers();
      }
    });

    it("tracks active per-camera recording state with segment-rollover debounce", async () => {
      vi.useFakeTimers();
      const { useSocketStore } = await import("./stores/socket.js");
      const authStore = useAuthStore();
      const socketStore = useSocketStore();

      try {
        authStore.setTokens("rec-jwt");
        socketStore.connect();

        socketHandlers.get("recording:status")?.({
          recording_id: 10,
          camera_id: 73,
          status: "RECORDING",
        });
        expect(socketStore.activeRecordingCameras[73]).toBe(true);

        // Brief rollover RAW -> RECORDING within 1.5s keeps badge stable without blinking
        socketHandlers.get("recording:status")?.({
          recording_id: 10,
          camera_id: 73,
          status: "RAW",
        });
        expect(socketStore.activeRecordingCameras[73]).toBe(true);
        await vi.advanceTimersByTimeAsync(200);
        socketHandlers.get("recording:status")?.({
          recording_id: 11,
          camera_id: 73,
          status: "RECORDING",
        });
        await vi.advanceTimersByTimeAsync(1600);
        expect(socketStore.activeRecordingCameras[73]).toBe(true);

        // Permanent stop clears camera after grace delay
        socketHandlers.get("recording:status")?.({
          recording_id: 11,
          camera_id: 73,
          status: "RAW",
        });
        await vi.advanceTimersByTimeAsync(1600);
        expect(socketStore.activeRecordingCameras[73]).toBeUndefined();
      } finally {
        socketStore.disconnect();
        vi.useRealTimers();
      }
    });
  });
});

