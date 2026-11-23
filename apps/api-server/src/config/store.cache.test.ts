import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryConfigAdapter,
  MysqlRedisConfigAdapter,
  SystemConfigStore,
  handleConfigChangedInvalidation,
  subscribeConfigInvalidation,
} from "./store.js";
import {
  getStorageBreakdown,
  invalidateStorageBreakdownCache,
  listStorageSubdirectories,
} from "./storage-dirs.js";

describe("BACKEND-006: SystemConfigStore 15s TTL Cache & Pub/Sub Invalidation", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vms-cfg-cache-"));
    invalidateStorageBreakdownCache();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    invalidateStorageBreakdownCache();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("caches reads for 15s across getFullConfig, getSection, and getPublicUiConfig and refreshes after TTL expiry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-21T12:00:00.000Z"));

    const adapter = new InMemoryConfigAdapter();
    const readSpy = vi.spyOn(adapter, "readAllRawSections");
    const store = new SystemConfigStore(adapter, { storageRoot: tempRoot });

    const first = await store.getFullConfig();
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Caller mutations must not corrupt the cached copy
    first.network.allowedCors.push("https://mutated.example");

    vi.advanceTimersByTime(14_000);
    const second = await store.getFullConfig();
    const compression = await store.getSection("compression");
    const uiPublic = await store.getPublicUiConfig();

    expect(readSpy).toHaveBeenCalledTimes(1);
    expect(second.network.allowedCors).not.toContain("https://mutated.example");
    expect(compression.preferredEncoder).toBe("av1_nvenc");
    expect(uiPublic.timezone).toBe("Asia/Jakarta");

    // Advance past 15_000ms TTL -> triggers fresh persistence read
    vi.advanceTimersByTime(1_001);
    await store.getFullConfig();
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent cold-cache reads and prevents stale in-flight reads from poisoning cache after invalidate()", async () => {
    const adapter = new InMemoryConfigAdapter();
    let resolveFirstRead!: (val: Record<string, unknown>) => void;
    const readSpy = vi
      .spyOn(adapter, "readAllRawSections")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRead = resolve;
          })
      )
      .mockResolvedValueOnce({
        general: { instanceName: "Fresh After Invalidate" },
      });

    const store = new SystemConfigStore(adapter, { storageRoot: tempRoot });

    const p1 = store.getFullConfig();
    const p2 = store.getSection("general");
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Explicit invalidation while first read is still in flight
    store.invalidate();

    resolveFirstRead({ general: { instanceName: "Stale Before Invalidate" } });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.general.instanceName).toBe("Stale Before Invalidate");
    expect(r2.instanceName).toBe("Stale Before Invalidate");

    // Cache must NOT have been poisoned by the pre-invalidation read
    const fresh = await store.getFullConfig();
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(fresh.general.instanceName).toBe("Fresh After Invalidate");
  });

  it("syncs cache on local updateSections/resetToFactory writes and publishes system:config_changed", async () => {
    const adapter = new InMemoryConfigAdapter();
    const readSpy = vi.spyOn(adapter, "readAllRawSections");
    const store = new SystemConfigStore(adapter, { storageRoot: tempRoot });

    // Warm cache
    await store.getFullConfig();
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Local write updates cache immediately without extra readAllRawSections call
    // (InMemoryConfigAdapter.transactionalUpdate internally calls readAllRawSections once -> 2 total)
    const updated = await store.updateSections(
      { general: { instanceName: "Quantis Cache Node" } },
      { username: "admin", ip: "127.0.0.1" }
    );
    expect(updated.config.general.instanceName).toBe("Quantis Cache Node");
    expect(adapter.publishedEvents).toHaveLength(1);
    expect(adapter.publishedEvents[0]?.updatedSections).toEqual(["general"]);

    const cachedAfterWrite = await store.getFullConfig();
    expect(cachedAfterWrite.general.instanceName).toBe("Quantis Cache Node");
    expect(readSpy).toHaveBeenCalledTimes(2);

    // Factory reset syncs cache to defaults and publishes reset payload
    const resetCfg = await store.resetToFactory({ username: "admin", ip: "127.0.0.1" });
    expect(resetCfg.general.instanceName).toBe("Quantis Forensic Node 01");
    expect(adapter.publishedEvents).toHaveLength(2);
    expect(adapter.publishedEvents[1]?.reset).toBe(true);

    const afterReset = await store.getFullConfig();
    expect(afterReset.general.instanceName).toBe("Quantis Forensic Node 01");
    expect(readSpy).toHaveBeenCalledTimes(2);

    // Verify MysqlRedisConfigAdapter publishes on system:config_changed
    const publish = vi.fn().mockResolvedValue(1);
    const mysqlAdapter = new MysqlRedisConfigAdapter(
      () => ({}) as any,
      () => ({ publish }) as any
    );
    await mysqlAdapter.publishConfigChanged({ updatedSections: ["general"], timestamp: 123 });
    expect(publish).toHaveBeenCalledWith(
      "system:config_changed",
      JSON.stringify({ updatedSections: ["general"], timestamp: 123 })
    );
  });

  it("invalidates cache via explicit invalidate(), setPersistence(), and Redis system:config_changed pub/sub", async () => {
    const adapter = new InMemoryConfigAdapter();
    const readSpy = vi.spyOn(adapter, "readAllRawSections");
    const store = new SystemConfigStore(adapter, { storageRoot: tempRoot });

    // Warm cache
    expect((await store.getFullConfig()).general.instanceName).toBe("Quantis Forensic Node 01");
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Subscribe fake Redis pub/sub client
    const subscribeMock = vi.fn((_ch: string, cb: (err?: Error | null) => void) => {
      cb(null);
      return Promise.resolve(1);
    });
    const fakeSub = Object.assign(new EventEmitter(), {
      subscribe: subscribeMock,
    });
    const unsubscribe = subscribeConfigInvalidation(store, fakeSub);
    expect(subscribeMock).toHaveBeenCalledWith("system:config_changed", expect.any(Function));

    // Unrelated channel must not invalidate cache
    fakeSub.emit("message", "other:channel", "{}");
    await store.getFullConfig();
    expect(readSpy).toHaveBeenCalledTimes(1);

    // Simulate external persistence mutation + system:config_changed message
    readSpy.mockResolvedValueOnce({ general: { instanceName: "Updated Remotely" } });
    fakeSub.emit(
      "message",
      "system:config_changed",
      JSON.stringify({ updatedSections: ["general"], timestamp: Date.now() })
    );

    const reloaded = await store.getFullConfig();
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(reloaded.general.instanceName).toBe("Updated Remotely");

    // setPersistence invalidates stale cache from prior persistence
    const nextAdapter = new InMemoryConfigAdapter();
    const nextReadSpy = vi
      .spyOn(nextAdapter, "readAllRawSections")
      .mockResolvedValue({ general: { instanceName: "Swapped Adapter" } });
    store.setPersistence(nextAdapter, { storageRoot: tempRoot });
    expect((await store.getFullConfig()).general.instanceName).toBe("Swapped Adapter");
    expect(nextReadSpy).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it("also invalidates storage breakdown & subdir cache when handleConfigChangedInvalidation sees storage or reset", async () => {
    const adapter = new InMemoryConfigAdapter();
    const store = new SystemConfigStore(adapter, { storageRoot: tempRoot });

    const roles = {
      rawDir: "/data/raw",
      compressedDir: "/data/compressed",
      tmpDir: "/data/tmp",
    };

    const first = await getStorageBreakdown(roles, tempRoot);
    const statSpy = vi.spyOn(fsp, "stat");
    await getStorageBreakdown(roles, tempRoot);
    expect(statSpy).not.toHaveBeenCalled();

    handleConfigChangedInvalidation(
      store,
      JSON.stringify({ updatedSections: ["storage"], timestamp: Date.now() })
    );

    await getStorageBreakdown(roles, tempRoot);
    expect(statSpy).toHaveBeenCalled();
    expect(first.rootPath).toBe("/data");
  });
});

describe("BACKEND-006: StorageDirectoryManager 60s TTL Cache, Single-Flight & Bounded Stat Concurrency", () => {
  let tempRoot: string;
  const roles = {
    rawDir: "/data/raw",
    compressedDir: "/data/compressed",
    tmpDir: "/data/tmp",
  };

  beforeEach(async () => {
    tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "vms-storage-cache-"));
    invalidateStorageBreakdownCache();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    invalidateStorageBreakdownCache();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("caches getStorageBreakdown and listStorageSubdirectories for 60s and clears on invalidateStorageBreakdownCache()", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-21T12:00:00.000Z"));

    await fsp.mkdir(path.join(tempRoot, "raw", "cam1"), { recursive: true });
    await fsp.writeFile(path.join(tempRoot, "raw", "cam1", "seg1.mp4"), Buffer.alloc(128, 1));

    const firstBreakdown = await getStorageBreakdown(roles, tempRoot);
    const firstDirs = await listStorageSubdirectories(roles, tempRoot);
    expect(firstBreakdown.raw.fileCount).toBe(1);
    expect(firstBreakdown.raw.bytes).toBe(128);
    expect(firstDirs.find((d) => d.name === "raw")?.fileCount).toBe(1);

    const readdirSpy = vi.spyOn(fsp, "readdir");
    const statSpy = vi.spyOn(fsp, "stat");

    // Within 60s TTL -> zero disk scans
    vi.advanceTimersByTime(59_000);
    const hitBreakdown = await getStorageBreakdown(roles, tempRoot);
    const hitDirs = await listStorageSubdirectories(roles, tempRoot);
    expect(hitBreakdown.cachedAtMs).toBe(firstBreakdown.cachedAtMs);
    expect(hitDirs).toEqual(firstDirs);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(statSpy).not.toHaveBeenCalled();

    // Past 60s TTL -> re-scans disk
    vi.advanceTimersByTime(2_000);
    await getStorageBreakdown(roles, tempRoot);
    await listStorageSubdirectories(roles, tempRoot);
    expect(readdirSpy).toHaveBeenCalled();
    expect(statSpy).toHaveBeenCalled();

    // Explicit reset forces immediate re-scan within TTL
    readdirSpy.mockClear();
    statSpy.mockClear();
    invalidateStorageBreakdownCache();
    await getStorageBreakdown(roles, tempRoot);
    expect(readdirSpy).toHaveBeenCalled();
    expect(statSpy).toHaveBeenCalled();
  });

  it("deduplicates concurrent cold-cache scans via single-flight promises", async () => {
    await fsp.mkdir(path.join(tempRoot, "raw"), { recursive: true });
    await fsp.writeFile(path.join(tempRoot, "raw", "clip.mp4"), Buffer.alloc(64, 2));

    const realReaddir = fsp.readdir.bind(fsp);
    const readdirSpy = vi.spyOn(fsp, "readdir").mockImplementation((async (p: any, opts: any) => {
      await new Promise((r) => setTimeout(r, 15));
      return realReaddir(p, opts);
    }) as typeof fsp.readdir);

    const breakdowns = await Promise.all([
      getStorageBreakdown(roles, tempRoot),
      getStorageBreakdown(roles, tempRoot),
      getStorageBreakdown(roles, tempRoot),
    ]);
    expect(breakdowns[0]).toEqual(breakdowns[1]);
    expect(breakdowns[1]).toEqual(breakdowns[2]);
    // 1 scan across 3 dirs (raw, compressed, tmp) = 3 readdir calls, NOT 9
    expect(readdirSpy).toHaveBeenCalledTimes(3);

    readdirSpy.mockClear();
    const subdirs = await Promise.all([
      listStorageSubdirectories(roles, tempRoot),
      listStorageSubdirectories(roles, tempRoot),
      listStorageSubdirectories(roles, tempRoot),
    ]);
    expect(subdirs[0]).toEqual(subdirs[1]);
    expect(subdirs[1]).toEqual(subdirs[2]);
    // 1 root readdir + 3 role subdirs = 4 readdir calls, NOT 12
    expect(readdirSpy).toHaveBeenCalledTimes(4);
  });

  it("batches per-entry fsp.stat calls with bounded concurrency (>1 and <=16)", async () => {
    const rawCamDir = path.join(tempRoot, "raw", "cam73");
    await fsp.mkdir(rawCamDir, { recursive: true });
    const fileCount = 40;
    await Promise.all(
      Array.from({ length: fileCount }, (_, idx) =>
        fsp.writeFile(path.join(rawCamDir, `seg_${String(idx).padStart(2, "0")}.mp4`), Buffer.alloc(100, 7))
      )
    );

    const realStat = fsp.stat.bind(fsp);
    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(fsp, "stat").mockImplementation(async (targetPath, opts) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 15));
        return await realStat(targetPath, opts as any);
      } finally {
        inFlight -= 1;
      }
    });

    const breakdown = await getStorageBreakdown(roles, tempRoot);
    expect(breakdown.raw.fileCount).toBe(fileCount);
    expect(breakdown.raw.bytes).toBe(fileCount * 100);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(16);
  });
});
