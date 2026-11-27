import fs from "node:fs";
import path from "node:path";
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const screenshotsDir = path.resolve(import.meta.dirname, "../../../docs/screenshots");

function buildMockSystemConfig() {
  return {
    general: {
      instanceName: "Quantis Forensic Node 01",
      location: "Control Room A",
      timezone: "Asia/Jakarta",
      ntpServer: "pool.ntp.org",
      language: "id",
      theme: "light",
    },
    camera_streaming: {
      defaultTransport: "tcp",
      stunServer: "",
      internalRtspPort: 8554,
      whepPort: 8889,
      hlsPort: 8888,
    },
    ai_engine: {
      model: "yolo26n",
      engineVersion: "CUDA FP16",
      inferenceFps: 10,
      confidenceThreshold: 0.35,
      weights: { person: 3, vehicle: 2, pet: 1, other: 1 },
    },
    recording: {
      segmentDurationMin: 15,
      durationPreset: "15m",
      clockAligned: true,
      autoConsolidateHourly: true,
      snapshotFormat: "jpeg",
      snapshotQuality: 92,
      snapshotOverlay: true,
    },
    compression: {
      preferredEncoder: "av1_nvenc",
      encoderPreset: "p5",
      targetVmafMean: 85.0,
      targetVmafP25: 81.0,
      vmafBackend: "cuda",
      compressionDelayHours: 24,
      pixelFormat: "nv12",
    },
    storage: {
      rawDir: "/data/raw",
      compressedDir: "/data/compressed",
      tmpDir: "/data/tmp",
      highWatermarkPct: 80,
      criticalWatermarkPct: 90,
      retentionGraceHours: 1,
    },
    network: {
      httpPort: 8080,
      apiPort: 3000,
      rtspPort: 8554,
      whepPort: 8889,
      hlsPort: 8888,
      rtspConnectTimeoutMs: 5000,
      rtspReadTimeoutMs: 10000,
      allowedCors: ["http://127.0.0.1:8080"],
    },
    performance: {
      transcodeWorkers: 1,
      gpuVramCapMb: 6144,
      schedulerTickSec: 15,
    },
    security: {
      jwtAccessExpiryMin: 15,
      jwtRefreshExpiryDays: 7,
      encryptionAlgo: "AES-256-GCM",
      auditTrailEnabled: true,
    },
  };
}

interface MockAuthState {
  isLoggedIn: boolean;
  role: "admin" | "viewer";
  username: string;
}

async function setupApiMocks(page: Page, state: MockAuthState) {
  const sysConfig = buildMockSystemConfig();

  await page.route("**/socket.io/**", async (route) => {
    await route.fulfill({ status: 200, contentType: "text/plain", body: "0" });
  });

  await page.route("**/api/auth/login", async (route) => {
    const body = JSON.parse(route.request().postData() || "{}");
    state.isLoggedIn = true;
    state.username = body.username || "admin";
    state.role = body.username === "viewer" ? "viewer" : "admin";
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        accessToken: `mock-jwt-${state.role}`,
        expiresIn: 900,
        user: { id: state.role === "admin" ? 1 : 2, username: state.username, role: state.role },
      }),
    });
  });

  await page.route("**/api/auth/refresh", async (route) => {
    if (!state.isLoggedIn) {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ error: "No active refresh session" }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        accessToken: `mock-jwt-${state.role}`,
        expiresIn: 900,
      }),
    });
  });

  await page.route("**/api/auth/logout", async (route) => {
    state.isLoggedIn = false;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.route("**/api/auth/me", async (route) => {
    if (!state.isLoggedIn) {
      await route.fulfill({ status: 401, contentType: "application/json", body: "{}" });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        user: { id: state.role === "admin" ? 1 : 2, username: state.username, role: state.role },
      }),
    });
  });

  await page.route("**/api/cameras/*/stream-ticket", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ticket: "mock-live-ticket", streamPath: "cam1", expiresInSec: 120 }),
    });
  });

  await page.route("**/api/cameras/*/classes", async (route) => {
    if (state.role !== "admin") {
      await route.fulfill({ status: 403, contentType: "application/json", body: '{"error":"Forbidden"}' });
      return;
    }
    const data = JSON.parse(route.request().postData() || "{}");
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        camera_id: 1,
        active_classes: data.active_classes || [],
        resolved_active_ids: data.active_classes || [],
        confidence_threshold: data.confidence_threshold || 0.35,
        rev: 42,
      }),
    });
  });

  await page.route("**/api/cameras**", async (route) => {
    if (route.request().url().includes("/classes") || route.request().url().includes("/stream-ticket")) {
      await route.fallback();
      return;
    }
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: 1,
            name: "Entrance CCTV",
            rtsp_url: "rtsp://***:***@192.168.1.100:554/ch1",
            rtsp_host: "192.168.1.100:554",
            enabled: true,
            stream_path: "cam1",
            active_yolo_classes: [0, 1, 2, 3, 5, 7, 14, 15, 16],
            confidence_threshold: 0.35,
            target_vmaf: null,
            target_vmaf_p25: null,
            preferred_encoder: "av1_nvenc",
            smart_ai_sampling: true,
          },
          {
            id: 2,
            name: "<img src=x onerror=window.__xss=1>",
            rtsp_url: "rtsp://***:***@192.168.1.50:554/ch1",
            rtsp_host: "192.168.1.50:554",
            enabled: false,
            stream_path: "cam2",
            active_yolo_classes: [0],
            confidence_threshold: 0.35,
            target_vmaf: null,
            target_vmaf_p25: null,
            preferred_encoder: null,
            smart_ai_sampling: true,
          },
        ]),
      });
    } else {
      await route.fulfill({ status: 200, contentType: "application/json", body: '{"success":true}' });
    }
  });

  await page.route("**/api/stats", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        queue: { queued: 2, probing: 1, encoding: 0, verifying: 0 },
        savings: {
          totalRawBytes: 524288000,
          totalCompressedBytes: 262144000,
          savingsPct: 50.0,
        },
        hardware: {
          cpuModel: "AMD Ryzen 7 7745HX",
          cpuCores: 8,
          cpuThreads: 16,
          cpuPercent: 14.2,
          ramPercent: 28.5,
          ramUsedBytes: 9126805504,
          ramTotalBytes: 34359738368,
          wslRamPercent: 19.0,
          wslRamUsedBytes: 3221225472,
          wslRamTotalBytes: 17179869184,
          osPlatform: "Windows Host",
          runtimePlatform: "WSL2 MicroVM",
          mountPath: "/data",
          gpuName: "RTX 4060",
          gpuStatus: "online",
          gpuUtil: 32,
          vramUsedMb: 1980,
          vramTotalMb: 8192,
          gpuTemp: 52,
          encUtil: 18,
          decUtil: 9,
          nvencActive: true,
          diskUsedBytes: 450000000000,
          diskTotalBytes: 1000000000000,
          diskFreeBytes: 550000000000,
          diskPercent: 45.0,
          diskBreakdown: {
            rawBytes: 220000000000,
            compressedBytes: 180000000000,
            snapshotsBytes: 5000000000,
            otherBytes: 45000000000,
            freeBytes: 550000000000,
          },
          network: {
            totalIngestMbps: 6.4,
            totalReceivedBytes: 1073741824,
            streams: [
              {
                name: "cam1",
                ready: true,
                codec: "H.264",
                resolution: "1920x1080",
                bitrateMbps: 6.4,
                bitrateKbps: 6554,
                readersCount: 2,
                inboundBytes: 1073741824,
              },
            ],
          },
        },
      }),
    });
  });

  await page.route("**/api/recordings/*/ticket", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ticket: "mock-playback-ticket", expiresIn: 300 }),
    });
  });

  await page.route("**/api/recordings/*/stream**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "video/mp4",
      body: Buffer.alloc(64),
    });
  });

  await page.route("**/api/recordings/*/activity-windows", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        windows: [
          { window_index: 0, start_offset_sec: 0, weighted_activity_score: 5.0 },
          { window_index: 1, start_offset_sec: 20, weighted_activity_score: 36.0 },
          { window_index: 2, start_offset_sec: 40, weighted_activity_score: 12.0 },
        ],
      }),
    });
  });

  await page.route("**/api/recordings**", async (route) => {
    const u = route.request().url();
    if (u.includes("/ticket") || u.includes("/stream") || u.includes("/activity-windows")) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        total: 1,
        page: 1,
        limit: 100,
        recordings: [
          {
            id: 101,
            camera_id: 1,
            started_at: "2026-11-18T04:00:00.000Z",
            ended_at: "2026-11-18T04:01:00.000Z",
            duration_sec: 60,
            status: "COMPLETED",
            raw_size_bytes: 25000000,
            compressed_size_bytes: 14000000,
            vmaf_mean: 88.2,
            quality_gate_met: 1,
            has_raw: true,
            has_compressed: true,
            playable: true,
          },
        ],
      }),
    });
  });

  await page.route("**/api/events**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ total: 0, page: 1, limit: 100, events: [] }),
    });
  });

  await page.route("**/api/config/ui-public", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        timezone: "Asia/Jakarta",
        language: "id",
        theme: "light",
        instanceName: "Quantis Forensic Node 01",
        stunServer: "",
        snapshotFormat: "jpeg",
        snapshotQuality: 92,
        snapshotOverlay: true,
        highWatermarkPct: 80,
        criticalWatermarkPct: 90,
      }),
    });
  });

  await page.route("**/api/config/storage/directories", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        rootPath: "/data",
        directories: [
          { name: "raw", posixPath: "/data/raw", fileCount: 4, sizeBytes: 104857600, writable: true, assignedRole: "raw" },
          { name: "compressed", posixPath: "/data/compressed", fileCount: 2, sizeBytes: 52428800, writable: true, assignedRole: "compressed" },
          { name: "tmp", posixPath: "/data/tmp", fileCount: 0, sizeBytes: 0, writable: true, assignedRole: "tmp" },
        ],
      }),
    });
  });

  await page.route("**/api/config/audit**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ logs: [] }),
    });
  });

  await page.route("**/api/config", async (route) => {
    if (state.role !== "admin") {
      await route.fulfill({ status: 403, contentType: "application/json", body: '{"error":"Admin role required"}' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ config: sysConfig, auditLogs: [] }),
    });
  });

  await page.route("**/stream/webrtc/**/whep**", async (route) => {
    await route.fulfill({ status: 502, contentType: "text/plain", body: "WHEP unavailable in E2E" });
  });

  await page.route("**/stream/hls/**/*.m3u8**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/vnd.apple.mpegurl",
      body: "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:3.0,\nseg0.ts\n",
    });
  });

  await page.route("**/stream/hls/**/*.ts**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "video/mp2t",
      body: Buffer.alloc(188),
    });
  });
}

function buildMockWhepSdpAnswer(offerSdp: string): string {
  return offerSdp
    .split(/\r?\n/)
    .map((line) => {
      if (line.startsWith("a=setup:")) return "a=setup:passive";
      if (line === "a=recvonly") return "a=sendonly";
      if (line.startsWith("a=ice-ufrag:")) return "a=ice-ufrag:mockufrag";
      if (line.startsWith("a=ice-pwd:")) return "a=ice-pwd:mockpassword12345678901234";
      return line;
    })
    .join("\r\n");
}

test.describe("Quantis Frontend & Security E2E Gates (G5.3 - G5.8 & P5.1/P5.3)", () => {
  test("G5.3 & G5.7: Stateful Login -> All 5 Views -> Sub-second YOLO Toggle -> XSS/Storage Safety -> Logout", async ({
    page,
  }) => {
    const authState: MockAuthState = { isLoggedIn: false, role: "admin", username: "admin" };
    await setupApiMocks(page, authState);

    const cspViolations: string[] = [];
    await page.exposeFunction("__recordCspViolation", (uri: string) => cspViolations.push(uri));
    await page.addInitScript(() => {
      window.addEventListener("securitypolicyviolation", (e) => {
        (window as any).__recordCspViolation(e.blockedURI || e.violatedDirective);
      });
    });

    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (!text.includes("Failed to load resource") && !text.includes("WHEP")) {
          consoleErrors.push(text);
        }
      }
    });

    // 1. Unauthenticated /login renders cleanly without redirect loop
    await page.goto("/login");
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.locator("#u")).toBeVisible();

    // 2. Submit credentials
    await page.locator("#u").fill("admin");
    await page.locator("#p").fill("AdminSecurePass!2026");
    await page.locator("#go").click();

    // 3. Live View + Zero token keys in localStorage + XSS camera name escaped safely
    await expect(page).toHaveURL(/\/live$/);
    await expect(page.getByText("Entrance CCTV")).toBeVisible();
    await expect(page.getByText("<img src=x onerror=window.__xss=1>")).toBeVisible();
    expect(await page.evaluate(() => (window as any).__xss)).toBeUndefined();

    const storedTokenKeys = await page.evaluate(() =>
      Object.keys(window.localStorage).filter((k) => /token|jwt|auth/i.test(k))
    );
    expect(storedTokenKeys).toEqual([]);

    // 4. Open YOLO Class Toggle Panel & verify sub-second switch toggle
    await page.locator("button", { hasText: /AI|Filter/i }).first().click();
    const personSwitch = page.locator('button[role="switch"]').first();
    await expect(personSwitch).toBeVisible();
    const t0 = Date.now();
    await personSwitch.click();
    expect(Date.now() - t0).toBeLessThan(1000);
    await expect(page.locator('a[href="/vmaf"]')).toHaveCount(0);

    // 5. Navigate to Forensic Playback (/playback) -> ticket resolves -> <video> mounts
    await page.locator('a[href="/playback"]').click();
    await expect(page).toHaveURL(/\/playback$/);
    await expect(page.locator(".timeline-view video")).toBeVisible();

    // 6. Navigate to Hardware Monitor (/monitor)
    await page.locator('a[href="/monitor"]').click();
    await expect(page).toHaveURL(/\/monitor$/);
    await expect(page.locator(".hw-view h1")).toBeVisible();

    // 7. Navigate to Modular ConfigurationShell (/configuration)
    await page.locator('a[href="/configuration"]').first().click();
    await expect(page).toHaveURL(/\/configuration/);
    await expect(page.locator(".cfg-shell h1, .q-shell h1, h1").first()).toBeVisible();

    // 8. Sign Out -> returns to /login
    await page.locator("button.tb.out").click();
    await expect(page).toHaveURL(/\/login$/);

    expect(cspViolations).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test("Q-01: Cold browser reload on protected routes preserves route, restores session, and focuses main heading", async ({
    page,
  }) => {
    const authState: MockAuthState = { isLoggedIn: false, role: "admin", username: "admin" };
    await setupApiMocks(page, authState);

    await page.goto("/login");
    await expect(page.locator("#u")).toBeVisible();
    await page.locator("#u").fill("admin");
    await page.locator("#p").fill("AdminSecurePass!2026");
    await page.locator("#go").click();
    await expect(page).toHaveURL(/\/live$/);

    // Navigate to /playback and cold-reload (F5)
    await page.locator('a[href="/playback"]').click();
    await expect(page).toHaveURL(/\/playback$/);
    await expect(page.locator(".timeline-view h1")).toBeVisible();

    await page.reload();
    await expect(page).toHaveURL(/\/playback$/);
    await expect(page.locator("#u")).toHaveCount(0);
    await expect(page.locator(".timeline-view h1")).toBeVisible();
    await expect(page.locator("main h1").first()).toBeFocused();

    // Cold entry directly onto /configuration?tab=cameras preserves path and query
    await page.goto("/configuration?tab=cameras");
    await expect(page).toHaveURL(/\/configuration\?tab=cameras$/);
    await expect(page.locator("#u")).toHaveCount(0);
    await expect(page.locator("main h1").first()).toBeVisible();
    await expect(page.locator("main h1").first()).toBeFocused();

    // Retired /vmaf route redirects cleanly to /live
    await page.goto("/vmaf");
    await expect(page).toHaveURL(/\/live$/);
    await expect(page.getByText("Entrance CCTV")).toBeVisible();
  });

  test("Playback workspace and shared navigation collapse on desktop and mobile", async ({ page, isMobile }) => {
    await setupApiMocks(page, { isLoggedIn: true, role: "admin", username: "admin" });
    await page.goto("/playback");

    const cameraSelect = page.locator("#playback-camera");
    await expect(cameraSelect).toBeEnabled();
    if (await page.evaluate(() => CSS.supports("appearance: base-select") && CSS.supports("selector(::picker(select))"))) {
      await expect(cameraSelect).toHaveCSS("appearance", "base-select");
      await expect(cameraSelect).toHaveCSS("background-image", "none");
    }

    const rail = page.locator("#playback-rail");
    const railToggle = page.locator('button[aria-controls="playback-rail"]');
    await expect(rail.locator("section")).toHaveCount(2);
    await expect(rail).toBeVisible();
    const playerBox = await page.locator(".timeline-view .viewport").boundingBox();
    const railBox = await rail.boundingBox();
    expect(playerBox).not.toBeNull();
    expect(railBox).not.toBeNull();
    if (playerBox && railBox) {
      expect(isMobile ? railBox.y > playerBox.y + playerBox.height : railBox.x > playerBox.x + playerBox.width).toBe(true);
    }
    await railToggle.click();
    await expect(rail).toBeHidden();
    await expect(railToggle).toHaveAttribute("aria-expanded", "false");
    await railToggle.click();
    await expect(rail).toBeVisible();

    const details = page.locator("#playback-details");
    const detailsTrigger = page.locator('button[aria-controls="playback-details"]');
    await detailsTrigger.click();
    await expect(details).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(details).toBeHidden();
    await expect(detailsTrigger).toBeFocused();

    const navToggle = page.locator('button[aria-controls="quantis-navigation"]:visible');
    const monitorLink = page.locator('#quantis-navigation a[href="/monitor"]');
    const fixedControls = isMobile
      ? navToggle
      : page.locator(".dock .mark, .dock .nav a > svg, .dock .tools .tool-icon, .dock .tools .out > svg");
    const centers = () => fixedControls.evaluateAll((nodes) => nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      return [rect.x + rect.width / 2, rect.y + rect.height / 2];
    }));
    const expandedCenters = await centers();
    await navToggle.click();
    await expect(navToggle).toHaveAttribute("aria-expanded", "false");
    const animatedElement = page.locator(isMobile ? ".dock-content" : ".shell");
    const motion = await animatedElement.evaluate(async (element) => {
      const animation = element.getAnimations().find((item) =>
        item instanceof CSSTransition && item.transitionProperty === (element.classList.contains("shell")
          ? "grid-template-columns" : "grid-template-rows"),
      );
      if (!animation) return false;
      animation.pause();
      await animation.ready;
      animation.currentTime = 150;
      return true;
    });
    expect(motion).toBe(true);
    for (const [index, center] of (await centers()).entries()) {
      expect(center[0]).toBeCloseTo(expandedCenters[index]![0]!, 0);
      expect(center[1]).toBeCloseTo(expandedCenters[index]![1]!, 0);
    }
    await animatedElement.evaluate((element) => {
      for (const animation of element.getAnimations()) animation.play();
    });
    if (isMobile) {
      await expect(monitorLink).toBeHidden();
      await navToggle.click();
    } else {
      await expect(monitorLink).toBeVisible();
    }
    await monitorLink.click();
    await expect(page).toHaveURL(/\/monitor$/);
    await expect(navToggle).toHaveAttribute("aria-expanded", isMobile ? "true" : "false");
    await page.reload();
    await expect(navToggle).toHaveAttribute("aria-expanded", isMobile ? "true" : "false");

    const themeToggle = page.locator("#theme");
    const before = await page.locator("html").getAttribute("data-theme");
    await themeToggle.click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", before === "dark" ? "light" : "dark");
  });

  test("Q-03: Camera and modal mutations surface backend projection warnings without silent failure", async ({
    page,
  }) => {
    const authState: MockAuthState = { isLoggedIn: true, role: "admin", username: "admin" };
    await setupApiMocks(page, authState);

    await page.route("**/api/cameras/1", async (route) => {
      if (route.request().method() === "PATCH") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id: 1,
            name: "Entrance CCTV",
            enabled: false,
            projection_synced: false,
            warning: "MediaMTX relay offline; projection queued for reconciliation.",
          }),
        });
        return;
      }
      await route.fallback();
    });

    await page.goto("/configuration?tab=cameras");
    const rowSwitch = page.locator("table.q-table tbody tr").first().locator('button[role="switch"]');
    await expect(rowSwitch).toBeVisible();
    await rowSwitch.click();

    await expect(page.locator(".cfg-sec .q-warn")).toContainText(
      "MediaMTX relay offline; projection queued for reconciliation."
    );

    // Also verify CameraFormModal shows warning and prevents duplicate submit
    await page.route("**/api/cameras", async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify({
            id: 99,
            name: "Dock Cam",
            projection_synced: false,
            warning: "Redis sync deferred; projection queued.",
          }),
        });
        return;
      }
      await route.fallback();
    });

    await page.locator(".cfg-sec .q-head-btns button.btn.p").click();
    await page.locator("#cam-name").fill("Dock Cam");
    await page.locator("#cam-rtsp").fill("rtsp://user:pass@192.168.1.99:554/stream1");
    await page.locator('form.q-modal-panel button[type="submit"]').click();

    await expect(page.locator("form.q-modal-panel .q-warn")).toContainText(
      "Redis sync deferred; projection queued."
    );
    await expect(page.locator('form.q-modal-panel button[type="submit"]')).toHaveCount(0);
    await page.locator("form.q-modal-panel .q-modal-actions button").click();
    await expect(page.locator("form.q-modal-panel")).toBeHidden();

    // Verify OnvifDiscoveryModal surfaces /api/onvif/add-bulk projection warnings
    await page.route("**/api/onvif/discover", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          devices: [
            {
              ip: "192.168.1.201",
              xaddr: "http://192.168.1.201:80/onvif/device_service",
              name: "Gate Cam",
              isAlreadyAdded: false,
              existingCameraName: null,
            },
          ],
        }),
      });
    });
    await page.route("**/api/onvif/add-bulk", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          count: 1,
          addedIds: [101],
          errors: [],
          projection_synced: false,
          warning: "ONVIF camera saved, projection pending reconciliation.",
        }),
      });
    });

    await page.locator(".cfg-sec .q-head-btns button.btn.o").click();
    const onvifPanel = page.locator('[aria-labelledby="onvif-disc-title"] .q-modal-panel');
    await expect(onvifPanel.locator(".q-dev-row")).toHaveCount(1);
    await onvifPanel.locator(".q-modal-actions button.btn.p").click();
    await expect(onvifPanel.locator(".q-warn")).toContainText(
      "ONVIF camera saved, projection pending reconciliation."
    );
    await expect(onvifPanel.locator(".q-modal-actions button")).toHaveCount(1);
    await onvifPanel.locator(".q-modal-actions button").click();
    await expect(onvifPanel).toBeHidden();
  });

  test("G5.4 & Viewer RBAC: HLS fallback badge appears and viewer role is blocked from /configuration & admin switches", async ({
    page,
  }) => {
    const authState: MockAuthState = { isLoggedIn: true, role: "viewer", username: "viewer" };
    await setupApiMocks(page, authState);

    // Viewer attempting /configuration is redirected to /live
    await page.goto("/configuration");
    await expect(page).toHaveURL(/\/live$/);

    // HLS fallback badge becomes visible after WHEP 502
    await expect(page.locator("span", { hasText: /HLS/i }).first()).toBeVisible({ timeout: 10000 });

    // Viewer can view AI Filter panel read-only, with switches disabled
    await page.locator("button", { hasText: /AI|Filter/i }).first().click();
    const firstSwitch = page.locator('button[role="switch"]').first();
    await expect(firstSwitch).toBeDisabled();
  });

  test("G5.5: Strict axe-core Accessibility & WCAG 2.1 AA Color-Contrast Audit (Light + Dark, 0 violations)", async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    const authState: MockAuthState = { isLoggedIn: false, role: "admin", username: "admin" };
    await setupApiMocks(page, authState);

    // Audit /login in light and dark mode (color-contrast ENABLED!)
    await page.goto("/login");
    await expect(page.locator("#u")).toBeVisible();
    for (const mode of ["light", "dark"] as const) {
      await page.evaluate((m) => {
        document.documentElement.dataset.theme = m;
        document.documentElement.classList.toggle("dark", m === "dark");
        document.getAnimations({ subtree: true }).forEach((anim) => {
          try {
            anim.finish();
          } catch {}
        });
      }, mode);
      const loginAxe = await new AxeBuilder({ page }).analyze();
      expect(
        loginAxe.violations,
        `axe violations on /login (${mode}): ${JSON.stringify(loginAxe.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.html) })))}`
      ).toEqual([]);
    }

    // Authenticate and audit every authenticated view in BOTH light and dark themes
    authState.isLoggedIn = true;
    const routesToAudit = ["/live", "/playback", "/monitor", "/configuration"];
    for (const routePath of routesToAudit) {
      await page.goto(routePath);
      await expect(page.locator("h1").first()).toBeVisible();

      for (const mode of ["light", "dark"] as const) {
        await page.evaluate((m) => {
          document.documentElement.dataset.theme = m;
          document.documentElement.classList.toggle("dark", m === "dark");
          document.getAnimations({ subtree: true }).forEach((anim) => {
            try {
              anim.finish();
            } catch {}
          });
        }, mode);

        const scan = await new AxeBuilder({ page }).analyze();
        expect(
          scan.violations,
          `axe violations on ${routePath} (${mode}): ${JSON.stringify(scan.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => ({ html: n.html, summary: n.failureSummary })) })))}`
        ).toEqual([]);
      }
    }
  });

  test("G5.6: Capture Light & Dark Screenshots for all 5 views in docs/screenshots/", async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Screenshots captured once on desktop viewport");
    fs.mkdirSync(screenshotsDir, { recursive: true });

    const authState: MockAuthState = { isLoggedIn: false, role: "admin", username: "admin" };
    await setupApiMocks(page, authState);

    await page.goto("/login");
    await expect(page.locator("#u")).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
      document.documentElement.classList.remove("dark");
    });
    await page.screenshot({ path: path.join(screenshotsDir, "login-light.png") });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.classList.add("dark");
    });
    await page.screenshot({ path: path.join(screenshotsDir, "login-dark.png") });

    authState.isLoggedIn = true;
    const pages = [
      { url: "/live", name: "live" },
      { url: "/playback", name: "playback" },
      { url: "/monitor", name: "monitor" },
      { url: "/configuration", name: "configuration" },
    ];

    for (const p of pages) {
      await page.goto(p.url);
      await expect(page.locator("h1").first()).toBeVisible();
      await page.evaluate(() => {
        document.documentElement.dataset.theme = "light";
        document.documentElement.classList.remove("dark");
      });
      await page.screenshot({ path: path.join(screenshotsDir, `${p.name}-light.png`) });

      await page.evaluate(() => {
        document.documentElement.dataset.theme = "dark";
        document.documentElement.classList.add("dark");
      });
      await page.screenshot({ path: path.join(screenshotsDir, `${p.name}-dark.png`) });
    }
  });

  test("FRONTEND-001: Dual-sensor split shares single POST /whep and logout triggers immediate DELETE", async ({
    page,
  }) => {
    const authState: MockAuthState = { isLoggedIn: true, role: "admin", username: "admin" };
    await setupApiMocks(page, authState);

    await page.route("**/api/cameras**", async (route) => {
      const url = route.request().url();
      if (url.includes("/classes") || url.includes("/stream-ticket")) {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: 10,
            name: "Dual Corridor Top",
            rtsp_host: "192.168.1.110:554",
            enabled: true,
            stream_path: "cam10",
            parent_camera_id: null,
            split_count: 2,
            slice_index: 0,
            active_yolo_classes: [0],
            confidence_threshold: 0.35,
          },
          {
            id: 11,
            name: "Dual Corridor Bottom",
            rtsp_host: "192.168.1.110:554",
            enabled: true,
            stream_path: "cam10",
            parent_camera_id: 10,
            split_count: 2,
            slice_index: 1,
            active_yolo_classes: [0],
            confidence_threshold: 0.35,
          },
        ]),
      });
    });

    await page.route("**/api/cameras/*/stream-ticket", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ticket: "mock-whep-ticket", streamPath: "cam10", expiresInSec: 120 }),
      });
    });

    const whepPostUrls: string[] = [];
    const whepDeleteUrls: string[] = [];
    await page.route("**/stream/webrtc/**/whep**", async (route) => {
      const method = route.request().method();
      const url = route.request().url();
      if (method === "POST") {
        whepPostUrls.push(url);
        const answerSdp = buildMockWhepSdpAnswer(route.request().postData() || "");
        await route.fulfill({
          status: 201,
          contentType: "application/sdp",
          headers: { Location: "/cam10/whep/e2e-shared-sess" },
          body: answerSdp,
        });
        return;
      }
      if (method === "DELETE") {
        whepDeleteUrls.push(url);
        await route.fulfill({ status: 204, body: "" });
        return;
      }
      await route.fulfill({ status: 405, body: "" });
    });

    await page.goto("/live");
    await expect(page.getByText("Dual Corridor Top")).toBeVisible();
    await expect(page.getByText("Dual Corridor Bottom")).toBeVisible();
    await expect(page.locator(".cam-tile video")).toHaveCount(2);

    await expect.poll(() => whepPostUrls.length).toBe(1);
    await page.waitForTimeout(300);
    expect(whepPostUrls).toHaveLength(1);
    expect(whepDeleteUrls).toHaveLength(0);

    await page.locator("button.tb.out").click();
    await expect(page).toHaveURL(/\/login$/);
    await expect.poll(() => whepDeleteUrls.length).toBe(1);
    expect(whepDeleteUrls[0]).toContain("/stream/webrtc/cam10/whep/e2e-shared-sess");
    expect(whepDeleteUrls[0]).toContain("ticket=mock-whep-ticket");
  });

  test("FRONTEND-001: WHEP 502 falls back cleanly to HLS without immediate retry bursts", async ({
    page,
  }) => {
    const authState: MockAuthState = { isLoggedIn: true, role: "admin", username: "admin" };
    await setupApiMocks(page, authState);

    const whepPostTimes: number[] = [];
    const m3u8GetTimes: number[] = [];

    await page.route("**/stream/webrtc/**/whep**", async (route) => {
      if (route.request().method() === "POST") {
        whepPostTimes.push(Date.now());
      }
      await route.fulfill({ status: 502, contentType: "text/plain", body: "WHEP unavailable in E2E" });
    });

    await page.route("**/stream/hls/**/*.m3u8**", async (route) => {
      m3u8GetTimes.push(Date.now());
      await route.fulfill({
        status: 200,
        contentType: "application/vnd.apple.mpegurl",
        body: "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:3.0,\nseg0.ts\n",
      });
    });

    await page.goto("/live");
    await expect(page.getByText("Entrance CCTV")).toBeVisible();
    await expect.poll(() => whepPostTimes.length).toBeGreaterThanOrEqual(1);
    await expect.poll(() => m3u8GetTimes.length).toBeGreaterThanOrEqual(1);
    await expect(page.locator("span", { hasText: /HLS/i }).first()).toBeVisible({ timeout: 10000 });

    await page.waitForTimeout(800);
    expect(whepPostTimes).toHaveLength(1);
    expect(m3u8GetTimes.length).toBeLessThanOrEqual(2);
  });
});
