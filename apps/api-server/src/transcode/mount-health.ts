import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export const STORAGE_IDENTITY_FILENAME = ".quantis-storage-id";

const MAX_IDENTITY_FILE_BYTES = 16 * 1024;
const ROLE_DIR_NAMES = new Set(["raw", "compressed", "tmp"]);
export const NON_LOCAL_FS_TYPES = new Set(["9p", "drvfs", "cifs", "smb3", "fuse.sshfs"]);
const MOUNT_UNAVAILABLE_ERR_CODES = new Set([
  "ESTALE",
  "ENOTCONN",
  "ENODEV",
  "ENXIO",
  "ESTORAGE_MOUNT_UNAVAILABLE",
]);

export interface MountInfoEntry {
  mountId: number;
  parentId: number;
  devMajorMinor: string;
  root: string;
  mountPoint: string;
  mountOptions: string;
  optionalFields: string[];
  fsType: string;
  source: string;
  superOptions: string;
}

export interface StorageMountHealthOptions {
  /** Expected value inside <dataDir>/.quantis-storage-id (overrides STORAGE_MOUNT_ID). */
  expectedStorageId?: string;
  /** Raw /proc/self/mountinfo contents (primarily for deterministic unit testing). */
  mountInfoContent?: string;
  /** Path to mountinfo file when reading from disk (defaults to /proc/self/mountinfo). */
  mountInfoPath?: string;
  /** Enforce /proc/self/mountinfo verification even outside /data or containers. */
  requireMountpoint?: boolean;
  /** Allow targetMount.fsType === "overlay" (still rejects "/" and rootMountId match). */
  allowOverlayMount?: boolean;
  /** Platform override for testing (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Container presence override for testing (defaults to fs.existsSync("/.dockerenv")). */
  inContainer?: boolean;
}

function unescapeMountInfoField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, oct: string) =>
    String.fromCharCode(parseInt(oct, 8))
  );
}

/**
 * Parses `/proc/self/mountinfo` lines into structured mount entries, handling
 * optional propagation fields before ` - ` and unescaping octal sequences.
 */
export function parseMountInfo(content: string): MountInfoEntry[] {
  const entries: MountInfoEntry[] = [];
  if (!content) return entries;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const tokens = line.split(/\s+/);
    const sepIdx = tokens.indexOf("-");
    if (sepIdx < 6 || sepIdx + 2 >= tokens.length) {
      continue;
    }

    const mountId = Number(tokens[0]);
    const parentId = Number(tokens[1]);
    if (!Number.isInteger(mountId) || !Number.isInteger(parentId)) {
      continue;
    }

    entries.push({
      mountId,
      parentId,
      devMajorMinor: tokens[2]!,
      root: unescapeMountInfoField(tokens[3]!),
      mountPoint: unescapeMountInfoField(tokens[4]!),
      mountOptions: tokens[5]!,
      optionalFields: tokens.slice(6, sepIdx).filter(Boolean),
      fsType: unescapeMountInfoField(tokens[sepIdx + 1]!),
      source: unescapeMountInfoField(tokens[sepIdx + 2]!),
      superOptions: tokens.slice(sepIdx + 3).join(" "),
    });
  }

  return entries;
}

/**
 * Decodes a Linux `st_dev` (`dev_t`) value into `"major:minor"` using BigInt
 * to avoid 32-bit bitwise truncation on extended major/minor bits.
 */
export function formatStatDevMajorMinor(dev: number | bigint): string {
  if (typeof dev === "number" && !Number.isFinite(dev)) {
    return "";
  }
  const d = BigInt.asUintN(64, typeof dev === "bigint" ? dev : BigInt(Math.trunc(dev)));
  const major = ((d >> 8n) & 0xfffn) | ((d >> 32n) & 0xfffff000n);
  const minor = (d & 0xffn) | ((d >> 12n) & 0xffffff00n);
  return `${major}:${minor}`;
}

/**
 * Returns true when an error represents an unavailable or disconnected storage
 * mount rather than a single missing file on a healthy mount.
 */
export function isStorageMountUnavailableError(
  err: unknown,
  seen: Set<unknown> = new Set()
): boolean {
  if (!err || seen.has(err)) return false;
  if (typeof err === "string") {
    return /storage mount unavailable/i.test(err);
  }
  if (typeof err !== "object") return false;

  seen.add(err);
  const record = err as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (record.name === "StorageMountUnavailableError") return true;
  if (typeof record.code === "string" && MOUNT_UNAVAILABLE_ERR_CODES.has(record.code)) {
    return true;
  }
  if (typeof record.message === "string" && /storage mount unavailable/i.test(record.message)) {
    return true;
  }
  if (record.cause !== undefined) {
    return isStorageMountUnavailableError(record.cause, seen);
  }
  return false;
}

function normalizePosixPath(p: string): string {
  const normalized = path.posix.normalize(p.replace(/\\/g, "/"));
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function isMountPrefix(mountPoint: string, targetPath: string): boolean {
  const normMount = normalizePosixPath(mountPoint);
  const normTarget = normalizePosixPath(targetPath);
  if (normMount === "/") {
    return normTarget.startsWith("/");
  }
  return normTarget === normMount || normTarget.startsWith(`${normMount}/`);
}

function findRootMount(entries: MountInfoEntry[]): MountInfoEntry | undefined {
  let root: MountInfoEntry | undefined;
  for (const entry of entries) {
    if (normalizePosixPath(entry.mountPoint) === "/") {
      root = entry;
    }
  }
  return root;
}

function findCoveringMount(
  entries: MountInfoEntry[],
  targetPath: string
): MountInfoEntry | undefined {
  let best: MountInfoEntry | undefined;
  let bestLen = -1;
  for (const entry of entries) {
    if (!isMountPrefix(entry.mountPoint, targetPath)) continue;
    const len = normalizePosixPath(entry.mountPoint).length;
    // Prefer the deepest mount point, breaking ties in mount order (latest wins on overmounts).
    if (len >= bestLen) {
      bestLen = len;
      best = entry;
    }
  }
  return best;
}

function isStrictlyInsideDir(
  parentDir: string,
  childPath: string,
  pMod: typeof path.posix | typeof path.win32
): { inside: boolean; rel: string } {
  const rel = pMod.relative(parentDir, childPath);
  const inside = rel !== "" && !rel.startsWith("..") && !pMod.isAbsolute(rel);
  return { inside, rel };
}

async function verifyReadableDirStatFs(
  dirPath: string
): Promise<{ stat: fs.Stats; canonicalPath: string } | null> {
  try {
    const stat = await fsp.stat(dirPath);
    if (!stat.isDirectory()) return null;
    await fsp.access(dirPath, fs.constants.R_OK);
    const fsStat = await fsp.statfs(dirPath);
    if (!fsStat || !Number.isFinite(Number(fsStat.blocks)) || Number(fsStat.blocks) <= 0) {
      return null;
    }
    const canonicalPath = await fsp.realpath(dirPath);
    return { stat, canonicalPath };
  } catch {
    return null;
  }
}

async function readValidStorageId(identityPath: string): Promise<string | null> {
  const st = await fsp.lstat(identityPath).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null;
  }
  if (st.size <= 0 || st.size > MAX_IDENTITY_FILE_BYTES) {
    return null;
  }
  try {
    const content = await fsp.readFile(identityPath, "utf8");
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function resolveExternalRoleTarget(
  resolvedFile: string,
  pMod: typeof path.posix | typeof path.win32
): { targetDir: string; volumeRootCandidate: string | null } {
  const parsed = pMod.parse(resolvedFile);
  const withoutRoot = resolvedFile.slice(parsed.root.length);
  const segs = withoutRoot.split(pMod.sep).filter(Boolean);
  const roleIdx = segs.findIndex((s) => ROLE_DIR_NAMES.has(s));
  if (roleIdx >= 0 && roleIdx < segs.length - 1) {
    const roleBaseDir = pMod.join(parsed.root, ...segs.slice(0, roleIdx + 1));
    const parentRoot =
      roleIdx > 0 ? pMod.join(parsed.root, ...segs.slice(0, roleIdx)) : parsed.root;
    return { targetDir: roleBaseDir, volumeRootCandidate: parentRoot };
  }
  const parentDir = pMod.dirname(resolvedFile);
  return { targetDir: parentDir, volumeRootCandidate: pMod.dirname(parentDir) };
}

async function findLongestExistingAncestor(
  targetPath: string,
  pMod: typeof path.posix | typeof path.win32
): Promise<string | null> {
  let cur = targetPath;
  while (true) {
    const exists = await fsp
      .lstat(cur)
      .then(() => true)
      .catch(() => false);
    if (exists) return cur;
    const parent = pMod.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function verifyMountInfoTarget(
  entries: MountInfoEntry[],
  rootMount: MountInfoEntry,
  targetCanonicalPath: string,
  targetStat: fs.Stats,
  options: StorageMountHealthOptions
): boolean {
  const targetMount = findCoveringMount(entries, targetCanonicalPath);
  if (!targetMount) {
    return false;
  }
  if (normalizePosixPath(targetMount.mountPoint) === "/") {
    return false;
  }
  if (targetMount.mountId === rootMount.mountId) {
    return false;
  }
  if (targetMount.fsType === "overlay" && options.allowOverlayMount !== true) {
    return false;
  }
  if (options.mountInfoContent === undefined) {
    if (formatStatDevMajorMinor(targetStat.dev) !== targetMount.devMajorMinor) {
      return false;
    }
  }
  return true;
}

/**
 * Verifies storage mount identity and availability, failing closed whenever the
 * volume is missing, unmounted, or ambiguous so single-file ENOENT handling
 * never misclassifies unmounted storage as missing source recordings.
 */
export async function isStorageMountHealthy(
  filePath: string | null | undefined,
  dataDir: string,
  options: StorageMountHealthOptions = {}
): Promise<boolean> {
  if (typeof dataDir !== "string" || !dataDir.trim()) return false;
  if (typeof filePath !== "string" || !filePath.trim()) return false;

  const trimmedDataDir = dataDir.trim();
  const trimmedFile = filePath.trim();
  if (trimmedDataDir.includes("\0") || trimmedFile.includes("\0")) return false;

  const platform = options.platform ?? process.platform;
  const pMod = platform === "linux" ? path.posix : path;

  const resolvedDataDir = pMod.resolve(trimmedDataDir);
  const dataDirInfo = await verifyReadableDirStatFs(resolvedDataDir);
  if (!dataDirInfo) {
    return false;
  }

  let resolvedFile: string;
  let fileInsideDataDir = false;

  if (pMod.isAbsolute(trimmedFile)) {
    resolvedFile = pMod.resolve(trimmedFile);
    if (resolvedFile === resolvedDataDir || resolvedFile === dataDirInfo.canonicalPath) {
      return false;
    }
    fileInsideDataDir =
      isStrictlyInsideDir(resolvedDataDir, resolvedFile, pMod).inside ||
      isStrictlyInsideDir(dataDirInfo.canonicalPath, resolvedFile, pMod).inside;
  } else {
    const cwdResolved = pMod.resolve(trimmedFile);
    if (isStrictlyInsideDir(resolvedDataDir, cwdResolved, pMod).inside) {
      resolvedFile = cwdResolved;
      fileInsideDataDir = true;
    } else {
      const dataResolved = pMod.resolve(resolvedDataDir, trimmedFile);
      const insideRel = isStrictlyInsideDir(resolvedDataDir, dataResolved, pMod);
      if (!insideRel.inside) {
        return false;
      }
      // Reject CWD-relative "data/..." paths when dataDir does not contain a "data" subdir.
      const firstSeg = insideRel.rel.split(pMod.sep).filter(Boolean)[0];
      if (firstSeg === "data") {
        const hasNestedData = await fsp
          .lstat(pMod.join(dataDirInfo.canonicalPath, "data"))
          .then((st) => st.isDirectory())
          .catch(() => false);
        if (!hasNestedData) {
          return false;
        }
      }
      resolvedFile = dataResolved;
      fileInsideDataDir = true;
    }
  }

  const expectedId =
    options.expectedStorageId?.trim() || process.env.STORAGE_MOUNT_ID?.trim() || "";
  const identityFilePath = pMod.join(dataDirInfo.canonicalPath, STORAGE_IDENTITY_FILENAME);
  let cachedStorageId: string | null | undefined;
  if (expectedId) {
    cachedStorageId = await readValidStorageId(identityFilePath);
    if (!cachedStorageId || cachedStorageId !== expectedId) {
      return false;
    }
  }

  const inContainer = options.inContainer ?? fs.existsSync("/.dockerenv");
  const enforceMountInfo =
    options.mountInfoContent !== undefined ||
    options.mountInfoPath !== undefined ||
    options.requireMountpoint === true ||
    (platform === "linux" &&
      (dataDirInfo.canonicalPath === "/data" || resolvedDataDir === "/data" || inContainer));

  if (enforceMountInfo) {
    let mountInfoText: string;
    if (options.mountInfoContent !== undefined) {
      mountInfoText = options.mountInfoContent;
    } else {
      const mountInfoPath = options.mountInfoPath ?? "/proc/self/mountinfo";
      try {
        mountInfoText = await fsp.readFile(mountInfoPath, "utf8");
      } catch {
        return false;
      }
    }

    const entries = parseMountInfo(mountInfoText);
    const rootMount = findRootMount(entries);
    if (!rootMount) {
      return false;
    }

    if (fileInsideDataDir) {
      return verifyMountInfoTarget(
        entries,
        rootMount,
        dataDirInfo.canonicalPath,
        dataDirInfo.stat,
        options
      );
    }

    const external = resolveExternalRoleTarget(resolvedFile, pMod);
    const existingAncestor = await findLongestExistingAncestor(external.targetDir, pMod);
    if (!existingAncestor) {
      return false;
    }
    const extInfo = await verifyReadableDirStatFs(existingAncestor);
    if (!extInfo) {
      return false;
    }
    return verifyMountInfoTarget(
      entries,
      rootMount,
      extInfo.canonicalPath,
      extInfo.stat,
      options
    );
  }

  // Non-Linux / non-container fallback: require explicit non-symlink identity file.
  const actualId =
    cachedStorageId !== undefined ? cachedStorageId : await readValidStorageId(identityFilePath);
  if (!actualId) {
    return false;
  }
  if (expectedId && actualId !== expectedId) {
    return false;
  }

  if (!fileInsideDataDir) {
    const external = resolveExternalRoleTarget(resolvedFile, pMod);
    const extInfo = await verifyReadableDirStatFs(external.targetDir);
    if (!extInfo) {
      return false;
    }
    const extIdOnTarget = await readValidStorageId(
      pMod.join(extInfo.canonicalPath, STORAGE_IDENTITY_FILENAME)
    );
    const extIdOnParent =
      !extIdOnTarget && external.volumeRootCandidate
        ? await readValidStorageId(
            pMod.join(external.volumeRootCandidate, STORAGE_IDENTITY_FILENAME)
          )
        : null;
    if (!extIdOnTarget && !extIdOnParent) {
      return false;
    }
  }

  return true;
}

export interface DetectFilesystemOptions {
  mountInfoContent?: string;
  mountInfoPath?: string;
  platform?: NodeJS.Platform;
}

/**
 * Resolves the Linux filesystem type (`fsType` from `/proc/self/mountinfo`)
 * covering `targetPath` or its longest existing ancestor, or `null` when
 * running outside Linux or when mountinfo cannot be read.
 */
export async function detectFilesystemType(
  targetPath: string,
  options: DetectFilesystemOptions = {}
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return null;
  }

  let mountInfoText: string;
  if (options.mountInfoContent !== undefined) {
    mountInfoText = options.mountInfoContent;
  } else {
    try {
      mountInfoText = await fsp.readFile(options.mountInfoPath ?? "/proc/self/mountinfo", "utf8");
    } catch {
      return null;
    }
  }

  const entries = parseMountInfo(mountInfoText);
  if (entries.length === 0) {
    return null;
  }

  const normalizedInput = targetPath.replace(/\\/g, "/");
  const resolved = normalizedInput.startsWith("/")
    ? path.posix.normalize(normalizedInput)
    : path.posix.resolve(normalizedInput);
  let canonicalTarget = resolved;
  if (options.mountInfoContent === undefined || process.platform === "linux") {
    const existing = await findLongestExistingAncestor(resolved, path.posix);
    if (existing) {
      canonicalTarget = await fsp.realpath(existing).catch(() => existing);
    }
  }
  const covering = findCoveringMount(entries, canonicalTarget);
  return covering ? covering.fsType.toLowerCase() : null;
}

/**
 * Returns `true` when `sourcePath` resides on a non-local mount (`9p`, `drvfs`,
 * `cifs`, `smb3`, `fuse.sshfs`) while `scratchDir` is backed by a local filesystem.
 */
export async function shouldStageSourceToScratch(
  sourcePath: string,
  scratchDir: string,
  options: DetectFilesystemOptions = {}
): Promise<{ stage: boolean; sourceFsType: string | null; scratchFsType: string | null }> {
  const [sourceFsType, scratchFsType] = await Promise.all([
    detectFilesystemType(sourcePath, options),
    detectFilesystemType(scratchDir, options),
  ]);
  const sourceIsNonLocal = Boolean(sourceFsType && NON_LOCAL_FS_TYPES.has(sourceFsType));
  const scratchIsNonLocal = Boolean(scratchFsType && NON_LOCAL_FS_TYPES.has(scratchFsType));
  return {
    stage: sourceIsNonLocal && !scratchIsNonLocal,
    sourceFsType,
    scratchFsType,
  };
}
