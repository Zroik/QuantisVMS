import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export class StorageContainmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageContainmentError";
  }
}

export interface ContainedSubdirResult {
  canonicalPath: string;
  relativeName: string;
  posixPath: string;
}

export interface StorageSubdirEntry {
  name: string;
  posixPath: string;
  canonicalPath: string;
  fileCount: number;
  sizeBytes: number;
  writable: boolean;
  assignedRole: "raw" | "compressed" | "tmp" | null;
}

export interface StorageBreakdown {
  rootPath: string;
  canonicalRoot: string;
  totalDiskBytes: number;
  freeDiskBytes: number;
  usedDiskBytes: number;
  usedPct: number;
  raw: { posixPath: string; canonicalPath: string; bytes: number; fileCount: number };
  compressed: { posixPath: string; canonicalPath: string; bytes: number; fileCount: number };
  tmp: { posixPath: string; canonicalPath: string; bytes: number; fileCount: number };
  cachedAtMs: number;
}

const historicalSafeStorageDirs = new Set<string>();

export function registerSafeStorageDir(canonicalDir: string): void {
  if (canonicalDir) {
    historicalSafeStorageDirs.add(path.resolve(canonicalDir));
  }
}

export function getRegisteredSafeStorageDirs(): string[] {
  return Array.from(historicalSafeStorageDirs);
}

export function resolveDefaultStorageRoot(): string {
  if (process.env.DATA_DIR && process.env.DATA_DIR.trim()) {
    return path.resolve(process.env.DATA_DIR.trim());
  }
  if (process.platform !== "win32" && fs.existsSync("/data")) {
    return "/data";
  }
  const cwdData = path.resolve(process.cwd(), "data");
  if (fs.existsSync(cwdData)) {
    return cwdData;
  }
  const repoRootData = path.resolve(process.cwd(), "../../data");
  if (fs.existsSync(path.resolve(process.cwd(), "../../pnpm-workspace.yaml"))) {
    return repoRootData;
  }
  return cwdData;
}

export async function resolveContainedSubdir(
  candidateInput: string,
  storageRoot: string = resolveDefaultStorageRoot(),
  options: { createIfMissing?: boolean } = {}
): Promise<ContainedSubdirResult> {
  const raw = String(candidateInput || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new StorageContainmentError("Storage directory path cannot be empty");
  }
  if (process.platform !== "win32" && raw.includes("\\")) {
    throw new StorageContainmentError("Backslashes are forbidden in storage directory paths");
  }

  await fsp.mkdir(storageRoot, { recursive: true });
  const realRoot = await fsp.realpath(storageRoot);
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

  let lexicalTarget: string;
  const normalizedPosix = raw.replace(/\\/g, "/");

  if (raw === "/data" || raw === "/data/") {
    throw new StorageContainmentError(
      "Storage role must point to a dedicated subdirectory inside /data, not the root volume itself"
    );
  }

  if (normalizedPosix.startsWith("/data/") && realRoot !== "/data") {
    // Map virtual container '/data/<subpath>' onto the active sandbox root while preserving '..' segments so escapes still fail
    const relFromData = normalizedPosix.slice("/data/".length);
    lexicalTarget = path.resolve(realRoot, relFromData);
  } else if (path.isAbsolute(raw)) {
    lexicalTarget = path.resolve(raw);
  } else {
    lexicalTarget = path.resolve(realRoot, raw);
  }

  if (!lexicalTarget.startsWith(rootWithSep)) {
    throw new StorageContainmentError(
      `Directory must reside strictly inside the mounted storage root (${realRoot})`
    );
  }

  // Verify longest existing ancestor via realpath BEFORE mkdir to block symlink escapes
  let probe = lexicalTarget;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const realAncestor = await fsp.realpath(probe);
  if (realAncestor !== realRoot && !realAncestor.startsWith(rootWithSep)) {
    throw new StorageContainmentError("Symlink escape outside storage root is forbidden");
  }

  // If lexicalTarget itself is a dangling or external symlink, lstat catches it even when fs.existsSync is false
  const targetLstat = await fsp.lstat(lexicalTarget).catch(() => null);
  if (targetLstat?.isSymbolicLink()) {
    const resolvedLink = await fsp.realpath(lexicalTarget).catch(() => "");
    if (!resolvedLink || !resolvedLink.startsWith(rootWithSep)) {
      throw new StorageContainmentError("Symlink escape outside storage root is forbidden");
    }
  }

  if (options.createIfMissing) {
    await fsp.mkdir(lexicalTarget, { recursive: true });
  }

  const canonicalPath = fs.existsSync(lexicalTarget)
    ? await fsp.realpath(lexicalTarget)
    : path.join(realAncestor, path.relative(probe, lexicalTarget));

  if (!canonicalPath.startsWith(rootWithSep)) {
    throw new StorageContainmentError("Resolved directory escapes storage root");
  }

  if (fs.existsSync(canonicalPath)) {
    const st = await fsp.stat(canonicalPath);
    if (!st.isDirectory()) {
      throw new StorageContainmentError("Target storage path is not a directory");
    }
    await fsp.access(canonicalPath, fs.constants.R_OK | fs.constants.W_OK);
  }

  const relativeName = path.relative(realRoot, canonicalPath).replace(/\\/g, "/");
  if (!relativeName || relativeName.startsWith("..")) {
    throw new StorageContainmentError("Directory must be a valid subfolder inside /data");
  }

  registerSafeStorageDir(canonicalPath);

  return {
    canonicalPath,
    relativeName,
    posixPath: `/data/${relativeName}`,
  };
}

const MAX_STAT_CONCURRENCY = 16;
const MAX_SUBDIR_CONCURRENCY = 8;
let activeStatCount = 0;
const pendingStatResolvers: Array<() => void> = [];

/**
 * Bounds concurrent `fsp.stat` calls globally across recursive directory scans
 * so WSL2 9P / host filesystem walks stay fast without unbounded FD spikes.
 */
async function statWithBoundedConcurrency(targetPath: string): Promise<fs.Stats | null> {
  if (activeStatCount >= MAX_STAT_CONCURRENCY) {
    await new Promise<void>((resolve) => pendingStatResolvers.push(resolve));
  }
  activeStatCount += 1;
  try {
    return await fsp.stat(targetPath).catch(() => null);
  } finally {
    activeStatCount -= 1;
    const next = pendingStatResolvers.shift();
    if (next) next();
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

async function measureDirRecursive(dirPath: string): Promise<{ bytes: number; fileCount: number }> {
  let bytes = 0;
  let fileCount = 0;
  const dirQueue: string[] = [dirPath];
  const pendingFiles: string[] = [];

  const flushBatch = async (): Promise<void> => {
    if (pendingFiles.length === 0) return;
    const batch = pendingFiles.splice(0, pendingFiles.length);
    const stats = await Promise.all(batch.map((full) => statWithBoundedConcurrency(full)));
    for (const st of stats) {
      if (st) {
        bytes += st.size;
        fileCount += 1;
      }
    }
  };

  while (dirQueue.length > 0) {
    const currentDir = dirQueue.pop()!;
    const entries = await fsp.readdir(currentDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        dirQueue.push(full);
      } else if (entry.isFile()) {
        pendingFiles.push(full);
        if (pendingFiles.length >= MAX_STAT_CONCURRENCY * 4) {
          await flushBatch();
        }
      }
    }
  }

  await flushBatch();
  return { bytes, fileCount };
}

const STORAGE_CACHE_TTL_MS = 60_000;
const MAX_CACHE_KEYS = 16;

const breakdownCache = new Map<string, { value: StorageBreakdown; expiresAt: number }>();
const breakdownInflight = new Map<string, Promise<StorageBreakdown>>();
let breakdownEpoch = 0;

const subdirsCache = new Map<string, { value: StorageSubdirEntry[]; expiresAt: number }>();
const subdirsInflight = new Map<string, Promise<StorageSubdirEntry[]>>();
let subdirsEpoch = 0;

export function invalidateStorageBreakdownCache(): void {
  breakdownEpoch += 1;
  breakdownCache.clear();
  breakdownInflight.clear();
  subdirsEpoch += 1;
  subdirsCache.clear();
  subdirsInflight.clear();
}

function buildStorageCacheKey(
  roles: { rawDir: string; compressedDir: string; tmpDir: string },
  storageRoot: string
): string {
  return `${path.resolve(storageRoot)}|${roles.rawDir}|${roles.compressedDir}|${roles.tmpDir}`;
}

export async function getStorageBreakdown(
  roles: { rawDir: string; compressedDir: string; tmpDir: string } = {
    rawDir: "/data/raw",
    compressedDir: "/data/compressed",
    tmpDir: "/data/tmp",
  },
  storageRoot: string = resolveDefaultStorageRoot()
): Promise<StorageBreakdown> {
  const cacheKey = buildStorageCacheKey(roles, storageRoot);
  const now = Date.now();

  const cached = breakdownCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return structuredClone(cached.value);
  }
  const existingInflight = breakdownInflight.get(cacheKey);
  if (existingInflight) {
    return structuredClone(await existingInflight);
  }

  const startEpoch = breakdownEpoch;
  const promise = (async (): Promise<StorageBreakdown> => {
    await fsp.mkdir(storageRoot, { recursive: true });
    const canonicalRoot = await fsp.realpath(storageRoot);

    const [rawRes, compRes, tmpRes] = await Promise.all([
      resolveContainedSubdir(roles.rawDir, canonicalRoot, { createIfMissing: true }),
      resolveContainedSubdir(roles.compressedDir, canonicalRoot, { createIfMissing: true }),
      resolveContainedSubdir(roles.tmpDir, canonicalRoot, { createIfMissing: true }),
    ]);

    const [rawStats, compStats, tmpStats, fsStats] = await Promise.all([
      measureDirRecursive(rawRes.canonicalPath),
      measureDirRecursive(compRes.canonicalPath),
      measureDirRecursive(tmpRes.canonicalPath),
      fsp.statfs(canonicalRoot).catch(() => null),
    ]);

    let totalDiskBytes = 0;
    let freeDiskBytes = 0;
    if (fsStats) {
      totalDiskBytes = Number(fsStats.bsize) * Number(fsStats.blocks);
      freeDiskBytes = Number(fsStats.bsize) * Number(fsStats.bavail);
    }
    const usedDiskBytes = Math.max(0, totalDiskBytes - freeDiskBytes);
    const usedPct =
      totalDiskBytes > 0 ? Number(((usedDiskBytes / totalDiskBytes) * 100).toFixed(1)) : 0;

    const result: StorageBreakdown = {
      rootPath: "/data",
      canonicalRoot,
      totalDiskBytes,
      freeDiskBytes,
      usedDiskBytes,
      usedPct,
      raw: {
        posixPath: rawRes.posixPath,
        canonicalPath: rawRes.canonicalPath,
        bytes: rawStats.bytes,
        fileCount: rawStats.fileCount,
      },
      compressed: {
        posixPath: compRes.posixPath,
        canonicalPath: compRes.canonicalPath,
        bytes: compStats.bytes,
        fileCount: compStats.fileCount,
      },
      tmp: {
        posixPath: tmpRes.posixPath,
        canonicalPath: tmpRes.canonicalPath,
        bytes: tmpStats.bytes,
        fileCount: tmpStats.fileCount,
      },
      cachedAtMs: Date.now(),
    };

    if (breakdownEpoch === startEpoch) {
      if (breakdownCache.size >= MAX_CACHE_KEYS) {
        breakdownCache.clear();
      }
      breakdownCache.set(cacheKey, {
        value: result,
        expiresAt: Date.now() + STORAGE_CACHE_TTL_MS,
      });
    }
    return result;
  })();

  breakdownInflight.set(cacheKey, promise);
  try {
    return structuredClone(await promise);
  } finally {
    if (breakdownInflight.get(cacheKey) === promise) {
      breakdownInflight.delete(cacheKey);
    }
  }
}

export async function listStorageSubdirectories(
  roles: { rawDir: string; compressedDir: string; tmpDir: string } = {
    rawDir: "/data/raw",
    compressedDir: "/data/compressed",
    tmpDir: "/data/tmp",
  },
  storageRoot: string = resolveDefaultStorageRoot()
): Promise<StorageSubdirEntry[]> {
  const cacheKey = buildStorageCacheKey(roles, storageRoot);
  const now = Date.now();

  const cached = subdirsCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return structuredClone(cached.value);
  }
  const existingInflight = subdirsInflight.get(cacheKey);
  if (existingInflight) {
    return structuredClone(await existingInflight);
  }

  const startEpoch = subdirsEpoch;
  const promise = (async (): Promise<StorageSubdirEntry[]> => {
    await fsp.mkdir(storageRoot, { recursive: true });
    const realRoot = await fsp.realpath(storageRoot);
    const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;

    // Ensure active role dirs exist so operators always see them in the picker
    await Promise.all([
      resolveContainedSubdir(roles.rawDir, realRoot, { createIfMissing: true }).catch(() => null),
      resolveContainedSubdir(roles.compressedDir, realRoot, { createIfMissing: true }).catch(() => null),
      resolveContainedSubdir(roles.tmpDir, realRoot, { createIfMissing: true }).catch(() => null),
    ]);

    const entries = await fsp.readdir(realRoot, { withFileTypes: true }).catch(() => []);
    const candidateDirs = entries.filter(
      (entry) => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith(".")
    );

    const inspected = await mapWithConcurrency(
      candidateDirs,
      MAX_SUBDIR_CONCURRENCY,
      async (entry): Promise<StorageSubdirEntry | null> => {
        const candidate = path.join(realRoot, entry.name);
        const canonicalPath = await fsp.realpath(candidate).catch(() => "");
        if (!canonicalPath || !canonicalPath.startsWith(rootWithSep)) {
          return null;
        }

        let writable = true;
        try {
          await fsp.access(canonicalPath, fs.constants.R_OK | fs.constants.W_OK);
        } catch {
          writable = false;
        }

        const posixPath = `/data/${entry.name}`;
        const stats = await measureDirRecursive(canonicalPath);
        const assignedRole =
          posixPath === roles.rawDir
            ? "raw"
            : posixPath === roles.compressedDir
              ? "compressed"
              : posixPath === roles.tmpDir
                ? "tmp"
                : null;

        return {
          name: entry.name,
          posixPath,
          canonicalPath,
          fileCount: stats.fileCount,
          sizeBytes: stats.bytes,
          writable,
          assignedRole,
        };
      }
    );

    const results = inspected.filter((item): item is StorageSubdirEntry => item !== null);
    results.sort((a, b) => a.name.localeCompare(b.name));

    if (subdirsEpoch === startEpoch) {
      if (subdirsCache.size >= MAX_CACHE_KEYS) {
        subdirsCache.clear();
      }
      subdirsCache.set(cacheKey, {
        value: results,
        expiresAt: Date.now() + STORAGE_CACHE_TTL_MS,
      });
    }
    return results;
  })();

  subdirsInflight.set(cacheKey, promise);
  try {
    return structuredClone(await promise);
  } finally {
    if (subdirsInflight.get(cacheKey) === promise) {
      subdirsInflight.delete(cacheKey);
    }
  }
}
