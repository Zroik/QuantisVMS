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
      model: "yolov8n",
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

  await page.route("**/api/stats/vmaf-probes**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        probes: [
          {
            id: 1,
            recording_id: 101,
            camera_id: 1,
            camera_name: "Entrance CCTV",
            iteration_num: 1,
            tested_cq: 32,
            sample_vmaf_mean: 87.4,
            sample_vmaf_p25: 83.2,
            backend: "cuda",
            duration_ms: 1420,
            created_at: "2026-11-18T05:00:00.000Z",
          },
        ],
        curve: [
          { cq: 26, vmaf: 92.1, vmaf_p25: 88.5, sample_count: 3, gateMet: true },
          { cq: 32, vmaf: 87.4, vmaf_p25: 83.2, sample_count: 4, gateMet: true },
          { cq: 38, vmaf: 79.8, vmaf_p25: 74.1, sample_count: 2, gateMet: false },
        ],
        queue: { queued: 2, probing: 1, encoding: 0, verifying: 0 },
      }),
    });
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

test.describe("Quantis Frontend & Security E2E Gates (G5.3 - G5.8 & P5.1/P5.3)", () => {
  test("G5.3 & G5.7: Stateful Login -> All 6 Views -> Sub-second YOLO Toggle -> XSS/Storage Safety -> Logout", async ({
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

    // 5. Navigate to VMAF Telemetry Center (/vmaf)
    await page.locator('a[href="/vmaf"]').click();
    await expect(page).toHaveURL(/\/vmaf$/);
    await expect(page.locator(".vmaf-view h1")).toBeVisible();
    await expect(page.locator(".vmaf-svg")).toBeVisible();

    // 6. Navigate to Forensic Playback (/playback) -> ticket resolves -> <video> mounts
    await page.locator('a[href="/playback"]').click();
    await expect(page).toHaveURL(/\/playback$/);
    await expect(page.locator(".timeline-view video")).toBeVisible();

    // 7. Navigate to Hardware Monitor (/monitor)
    await page.locator('a[href="/monitor"]').click();
    await expect(page).toHaveURL(/\/monitor$/);
    await expect(page.locator(".hw-view h1")).toBeVisible();

    // 8. Navigate to Modular ConfigurationShell (/configuration)
    await page.locator('a[href="/configuration"]').first().click();
    await expect(page).toHaveURL(/\/configuration/);
    await expect(page.locator(".cfg-shell h1, .q-shell h1, h1").first()).toBeVisible();

    // 9. Sign Out -> returns to /login
    await page.locator("button.tb.out").click();
    await expect(page).toHaveURL(/\/login$/);

    expect(cspViolations).toEqual([]);
    expect(consoleErrors).toEqual([]);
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
    const routesToAudit = ["/live", "/vmaf", "/playback", "/monitor", "/configuration"];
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

  test("G5.6: Capture Light & Dark Screenshots for all 6 views in docs/screenshots/", async ({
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
      { url: "/vmaf", name: "vmaf" },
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
});
