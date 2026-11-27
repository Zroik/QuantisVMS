import type { Pool } from "mysql2/promise";
import type { Redis } from "ioredis";
import { getDbPool } from "../db/connection.js";
import { getRedisClient } from "../redis/client.js";
import { setSecurityTokenLifetimes } from "../auth/service.js";
import { setConfiguredAllowedOrigins } from "../auth/middleware.js";
import {
  CONFIG_SECTION_KEYS,
  FULL_SECTION_VALIDATORS,
  cloneDefaultConfig,
  extractPublicUiConfig,
  mergeSectionWithDefaults,
  sanitizeStoredSectionForHydration,
  type FullSystemConfig,
  type PartialSystemConfigInput,
  type PublicUiConfig,
  type SystemConfigSectionKey,
} from "./schemas.js";
import {
  StorageContainmentError,
  invalidateStorageBreakdownCache,
  resolveContainedSubdir,
  resolveDefaultStorageRoot,
} from "./storage-dirs.js";

export class ConfigValidationError extends Error {
  constructor(
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

export interface AuditActor {
  username: string;
  ip: string;
}

export interface ConfigAuditEntry {
  id: number;
  timestamp: string;
  user: string;
  action: string;
  target: string;
  ip: string;
  status: string;
}

export interface ConfigPersistencePort {
  readAllRawSections(): Promise<Partial<Record<SystemConfigSectionKey, unknown>>>;
  transactionalUpdate(
    applyMerge: (
      currentRaw: Partial<Record<SystemConfigSectionKey, unknown>>
    ) => Promise<{
      updatedSections: Partial<Record<SystemConfigSectionKey, unknown>>;
      mergedConfig: FullSystemConfig;
      invalidateGlobalStaticCq: boolean;
      auditAction: string;
      auditTarget: string;
    }>,
    actor: AuditActor
  ): Promise<FullSystemConfig>;
  transactionalReset(actor: AuditActor): Promise<void>;
  readAuditLogs(limit: number): Promise<{ source: "db" | "memory"; degraded: boolean; logs: ConfigAuditEntry[] }>;
  recordStandaloneAuditLog(entry: Omit<ConfigAuditEntry, "id" | "timestamp">): Promise<void>;
  publishConfigChanged(payload: Record<string, unknown>): Promise<void>;
  resyncActiveRootCamerasTransport(transport: "tcp" | "udp"): Promise<void>;
}

export class InMemoryConfigAdapter implements ConfigPersistencePort {
  private sections: Partial<Record<SystemConfigSectionKey, unknown>> = {};
  private auditLogs: ConfigAuditEntry[] = [];
  private nextId = 1;
  public publishedEvents: Array<Record<string, unknown>> = [];
  public globalStaticCqInvalidations = 0;
  public transportResyncs: Array<"tcp" | "udp"> = [];

  async readAllRawSections(): Promise<Partial<Record<SystemConfigSectionKey, unknown>>> {
    return JSON.parse(JSON.stringify(this.sections));
  }

  async transactionalUpdate(
    applyMerge: (
      currentRaw: Partial<Record<SystemConfigSectionKey, unknown>>
    ) => Promise<{
      updatedSections: Partial<Record<SystemConfigSectionKey, unknown>>;
      mergedConfig: FullSystemConfig;
      invalidateGlobalStaticCq: boolean;
      auditAction: string;
      auditTarget: string;
    }>,
    actor: AuditActor
  ): Promise<FullSystemConfig> {
    const snapshot = await this.readAllRawSections();
    const { updatedSections, mergedConfig, invalidateGlobalStaticCq, auditAction, auditTarget } =
      await applyMerge(snapshot);
    for (const [k, v] of Object.entries(updatedSections)) {
      this.sections[k as SystemConfigSectionKey] = JSON.parse(JSON.stringify(v));
    }
    if (invalidateGlobalStaticCq) {
      this.globalStaticCqInvalidations += 1;
    }
    this.auditLogs.unshift({
      id: this.nextId++,
      timestamp: new Date().toISOString(),
      user: actor.username,
      action: auditAction,
      target: auditTarget,
      ip: actor.ip,
      status: "SUCCESS",
    });
    return mergedConfig;
  }

  async transactionalReset(actor: AuditActor): Promise<void> {
    this.sections = {};
    this.globalStaticCqInvalidations += 1;
    this.auditLogs.unshift({
      id: this.nextId++,
      timestamp: new Date().toISOString(),
      user: actor.username,
      action: "CONFIG_FACTORY_RESET",
      target: "All system configuration sections restored to factory defaults",
      ip: actor.ip,
      status: "SUCCESS",
    });
  }

  async readAuditLogs(limit: number): Promise<{ source: "db" | "memory"; degraded: boolean; logs: ConfigAuditEntry[] }> {
    return { source: "memory", degraded: false, logs: this.auditLogs.slice(0, limit) };
  }

  async recordStandaloneAuditLog(entry: Omit<ConfigAuditEntry, "id" | "timestamp">): Promise<void> {
    this.auditLogs.unshift({
      id: this.nextId++,
      timestamp: new Date().toISOString(),
      ...entry,
    });
  }

  async publishConfigChanged(payload: Record<string, unknown>): Promise<void> {
    this.publishedEvents.push(payload);
  }

  async resyncActiveRootCamerasTransport(transport: "tcp" | "udp"): Promise<void> {
    this.transportResyncs.push(transport);
  }
}

export class MysqlRedisConfigAdapter implements ConfigPersistencePort {
  private auditTableEnsured = false;
  private memoryFallbackLogs: ConfigAuditEntry[] = [];
  private nextMemId = 1;

  constructor(
    private readonly getPool: () => Pool = getDbPool,
    private readonly getRedis: () => Redis = getRedisClient
  ) {}

  private pushMemoryLog(entry: Omit<ConfigAuditEntry, "id">): void {
    this.memoryFallbackLogs.unshift({ id: this.nextMemId++, ...entry });
    if (this.memoryFallbackLogs.length > 50) {
      this.memoryFallbackLogs.length = 50;
    }
  }

  private async ensureAuditTable(): Promise<void> {
    if (this.auditTableEnsured) return;
    try {
      const pool = this.getPool();
      await pool.query(`
        CREATE TABLE IF NOT EXISTS system_audit_logs (
          id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
          timestamp DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          user VARCHAR(100) NOT NULL,
          action VARCHAR(100) NOT NULL,
          target VARCHAR(255) NOT NULL,
          ip VARCHAR(45) NOT NULL,
          status VARCHAR(20) NOT NULL,
          INDEX idx_audit_timestamp (timestamp)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      this.auditTableEnsured = true;
    } catch (err: any) {
      console.warn(`[SystemConfigStore] Failed to ensure system_audit_logs table: ${err.message}`);
    }
  }

  async readAllRawSections(): Promise<Partial<Record<SystemConfigSectionKey, unknown>>> {
    const pool = this.getPool();
    const [rows] = await pool.query<any[]>("SELECT config_key, config_value FROM system_config");
    const out: Partial<Record<SystemConfigSectionKey, unknown>> = {};
    for (const row of rows) {
      if (row.config_key && row.config_value) {
        try {
          out[row.config_key as SystemConfigSectionKey] =
            typeof row.config_value === "string" ? JSON.parse(row.config_value) : row.config_value;
        } catch {
          // ignore malformed legacy row
        }
      }
    }
    return out;
  }

  async transactionalUpdate(
    applyMerge: (
      currentRaw: Partial<Record<SystemConfigSectionKey, unknown>>
    ) => Promise<{
      updatedSections: Partial<Record<SystemConfigSectionKey, unknown>>;
      mergedConfig: FullSystemConfig;
      invalidateGlobalStaticCq: boolean;
      auditAction: string;
      auditTarget: string;
    }>,
    actor: AuditActor
  ): Promise<FullSystemConfig> {
    await this.ensureAuditTable();
    const pool = this.getPool();
    const conn = await pool.getConnection();
    const nowIso = new Date().toISOString();

    try {
      await conn.beginTransaction();
      const [rows] = await conn.query<any[]>(
        "SELECT config_key, config_value FROM system_config FOR UPDATE"
      );
      const currentRaw: Partial<Record<SystemConfigSectionKey, unknown>> = {};
      for (const row of rows) {
        if (row.config_key && row.config_value) {
          try {
            currentRaw[row.config_key as SystemConfigSectionKey] =
              typeof row.config_value === "string" ? JSON.parse(row.config_value) : row.config_value;
          } catch {}
        }
      }

      const { updatedSections, mergedConfig, invalidateGlobalStaticCq, auditAction, auditTarget } =
        await applyMerge(currentRaw);

      for (const [sectionKey, sectionVal] of Object.entries(updatedSections)) {
        await conn.query(
          `INSERT INTO system_config (config_key, config_value) VALUES (?, ?)
           ON DUPLICATE KEY UPDATE config_value = VALUES(config_value), updated_at = UTC_TIMESTAMP(3)`,
          [sectionKey, JSON.stringify(sectionVal)]
        );
      }

      if (invalidateGlobalStaticCq) {
        await conn.query(
          `UPDATE cameras
           SET static_cq_cache = NULL, static_cq_cached_at = NULL
           WHERE preferred_encoder IS NULL OR target_vmaf IS NULL OR target_vmaf_p25 IS NULL`
        );
      }

      await conn.query(
        `INSERT INTO system_audit_logs (timestamp, user, action, target, ip, status)
         VALUES (UTC_TIMESTAMP(3), ?, ?, ?, ?, ?)`,
        [actor.username, auditAction, auditTarget.slice(0, 255), actor.ip.slice(0, 45), "SUCCESS"]
      );

      await conn.commit();

      this.pushMemoryLog({
        timestamp: nowIso,
        user: actor.username,
        action: auditAction,
        target: auditTarget,
        ip: actor.ip,
        status: "SUCCESS",
      });

      return mergedConfig;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async transactionalReset(actor: AuditActor): Promise<void> {
    await this.ensureAuditTable();
    const pool = this.getPool();
    const conn = await pool.getConnection();
    const targetDesc = "All system configuration sections restored to factory defaults";

    try {
      await conn.beginTransaction();
      await conn.query("DELETE FROM system_config");
      await conn.query(
        `UPDATE cameras
         SET static_cq_cache = NULL, static_cq_cached_at = NULL
         WHERE static_cq_cache IS NOT NULL OR static_cq_cached_at IS NOT NULL`
      );
      await conn.query(
        `INSERT INTO system_audit_logs (timestamp, user, action, target, ip, status)
         VALUES (UTC_TIMESTAMP(3), ?, 'CONFIG_FACTORY_RESET', ?, ?, 'SUCCESS')`,
        [actor.username, targetDesc, actor.ip.slice(0, 45)]
      );
      await conn.commit();
      this.pushMemoryLog({
        timestamp: new Date().toISOString(),
        user: actor.username,
        action: "CONFIG_FACTORY_RESET",
        target: targetDesc,
        ip: actor.ip,
        status: "SUCCESS",
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async readAuditLogs(
    limit: number
  ): Promise<{ source: "db" | "memory"; degraded: boolean; logs: ConfigAuditEntry[] }> {
    try {
      await this.ensureAuditTable();
      const pool = this.getPool();
      const [rows] = await pool.query<any[]>(
        `SELECT id, DATE_FORMAT(timestamp, '%Y-%m-%dT%H:%i:%s.000Z') AS timestamp, user, action, target, ip, status
         FROM system_audit_logs
         ORDER BY id DESC
         LIMIT ?`,
        [limit]
      );
      return {
        source: "db",
        degraded: false,
        logs: Array.isArray(rows) ? rows : [],
      };
    } catch (err: any) {
      console.warn(`[SystemConfigStore] Audit query degraded to memory: ${err.message}`);
      return {
        source: "memory",
        degraded: true,
        logs: this.memoryFallbackLogs.slice(0, limit),
      };
    }
  }

  async recordStandaloneAuditLog(entry: Omit<ConfigAuditEntry, "id" | "timestamp">): Promise<void> {
    this.pushMemoryLog({ timestamp: new Date().toISOString(), ...entry });
    try {
      await this.ensureAuditTable();
      const pool = this.getPool();
      await pool.query(
        `INSERT INTO system_audit_logs (timestamp, user, action, target, ip, status)
         VALUES (UTC_TIMESTAMP(3), ?, ?, ?, ?, ?)`,
        [
          entry.user,
          entry.action,
          entry.target.slice(0, 255),
          entry.ip.slice(0, 45),
          entry.status,
        ]
      );
    } catch (err: any) {
      console.warn(`[SystemConfigStore] Failed to persist standalone audit log: ${err.message}`);
    }
  }

  async publishConfigChanged(payload: Record<string, unknown>): Promise<void> {
    try {
      const redis = this.getRedis();
      await redis.publish("system:config_changed", JSON.stringify(payload));
    } catch (err: any) {
      console.warn(`[SystemConfigStore] Redis publish skipped: ${err?.message}`);
    }
  }

  async resyncActiveRootCamerasTransport(transport: "tcp" | "udp"): Promise<void> {
    try {
      const { CameraProvisioningService } = await import("../cameras/provisioning.service.js");
      const provisioning = new CameraProvisioningService(this.getPool(), this.getRedis());
      await provisioning.resyncActiveRootCamerasTransport(transport);
    } catch (err: any) {
      console.warn(
        `[SystemConfigStore] Active root camera MediaMTX transport re-sync skipped: ${err?.message}`
      );
    }
  }
}

export type ConfigChangeListener = (
  config: FullSystemConfig,
  updatedSections: SystemConfigSectionKey[]
) => void;

export const DEFAULT_CONFIG_CACHE_TTL_MS = 15_000;

export class SystemConfigStore {
  private listeners = new Set<ConfigChangeListener>();
  private storageRootOverride?: string;
  private readonly cacheTtlMs: number;
  private cachedConfig: FullSystemConfig | null = null;
  private cacheExpiresAt = 0;
  private inflightRead: Promise<FullSystemConfig> | null = null;
  private cacheEpoch = 0;

  constructor(
    private persistence: ConfigPersistencePort = new MysqlRedisConfigAdapter(),
    options?: { storageRoot?: string; cacheTtlMs?: number }
  ) {
    this.storageRootOverride = options?.storageRoot;
    this.cacheTtlMs =
      options?.cacheTtlMs !== undefined && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
        ? options.cacheTtlMs
        : DEFAULT_CONFIG_CACHE_TTL_MS;
  }

  setPersistence(persistence: ConfigPersistencePort, options?: { storageRoot?: string }): void {
    this.persistence = persistence;
    this.storageRootOverride = options?.storageRoot;
    this.invalidate();
  }

  invalidate(): void {
    this.cacheEpoch += 1;
    this.cachedConfig = null;
    this.cacheExpiresAt = 0;
    this.inflightRead = null;
  }

  private setCachedConfig(config: FullSystemConfig): void {
    this.cacheEpoch += 1;
    if (this.cacheTtlMs > 0) {
      this.cachedConfig = structuredClone(config);
      this.cacheExpiresAt = Date.now() + this.cacheTtlMs;
    } else {
      this.cachedConfig = null;
      this.cacheExpiresAt = 0;
    }
    this.inflightRead = null;
  }

  subscribe(listener: ConfigChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private hydrateFromRaw(rawMap: Partial<Record<SystemConfigSectionKey, unknown>>): FullSystemConfig {
    const hydrated = cloneDefaultConfig();
    for (const key of CONFIG_SECTION_KEYS) {
      if (rawMap[key] !== undefined) {
        const sanitized = sanitizeStoredSectionForHydration(key, rawMap[key]);
        const merged = mergeSectionWithDefaults(key, hydrated[key], sanitized);
        const parsed = FULL_SECTION_VALIDATORS[key].safeParse(merged);
        if (parsed.success) {
          (hydrated as Record<string, unknown>)[key] = parsed.data;
        }
      }
    }
    return hydrated;
  }

  async getFullConfig(): Promise<FullSystemConfig> {
    const now = Date.now();
    if (this.cachedConfig && now < this.cacheExpiresAt) {
      return structuredClone(this.cachedConfig);
    }
    if (this.inflightRead) {
      return structuredClone(await this.inflightRead);
    }

    const readEpoch = this.cacheEpoch;
    const promise = (async (): Promise<FullSystemConfig> => {
      const raw = await this.persistence.readAllRawSections();
      const hydrated = this.hydrateFromRaw(raw);
      if (this.cacheEpoch === readEpoch && this.cacheTtlMs > 0) {
        this.cachedConfig = structuredClone(hydrated);
        this.cacheExpiresAt = Date.now() + this.cacheTtlMs;
      }
      return hydrated;
    })();

    this.inflightRead = promise;
    try {
      return structuredClone(await promise);
    } finally {
      if (this.inflightRead === promise) {
        this.inflightRead = null;
      }
    }
  }

  async syncRuntimeSettings(): Promise<FullSystemConfig> {
    const full = await this.getFullConfig();
    setSecurityTokenLifetimes({
      jwtAccessExpiryMin: full.security.jwtAccessExpiryMin,
      jwtRefreshExpiryDays: full.security.jwtRefreshExpiryDays,
    });
    setConfiguredAllowedOrigins(full.network.allowedCors);
    return full;
  }

  async getSection<K extends SystemConfigSectionKey>(key: K): Promise<FullSystemConfig[K]> {
    const full = await this.getFullConfig();
    return full[key];
  }

  async getPublicUiConfig(): Promise<PublicUiConfig> {
    const full = await this.getFullConfig();
    return extractPublicUiConfig(full);
  }

  async updateSections(
    partial: PartialSystemConfigInput,
    actor: AuditActor
  ): Promise<{ config: FullSystemConfig; updatedSections: SystemConfigSectionKey[] }> {
    const touchedKeys = CONFIG_SECTION_KEYS.filter(
      (k) => partial[k] !== undefined && Object.keys(partial[k] as object).length > 0
    );
    if (touchedKeys.length === 0) {
      throw new ConfigValidationError("Configuration update must contain at least one changed field");
    }

    const storageRoot = this.storageRootOverride ?? resolveDefaultStorageRoot();
    let resyncTransport: "tcp" | "udp" | null = null;

    const mergedConfig = await this.persistence.transactionalUpdate(async (currentRaw) => {
      const currentFull = this.hydrateFromRaw(currentRaw);
      const nextFull: FullSystemConfig = JSON.parse(JSON.stringify(currentFull));
      const updatedSections: Partial<Record<SystemConfigSectionKey, unknown>> = {};
      let invalidateGlobalStaticCq = false;
      resyncTransport = null;

      for (const sectionKey of touchedKeys) {
        const incomingPatch = partial[sectionKey] as Record<string, unknown>;
        const candidateSection = mergeSectionWithDefaults(
          sectionKey,
          currentFull[sectionKey],
          incomingPatch
        );

        if (sectionKey === "storage") {
          const s = candidateSection as FullSystemConfig["storage"];
          try {
            const [rawSub, compSub, tmpSub] = await Promise.all([
              resolveContainedSubdir(s.rawDir, storageRoot, { createIfMissing: true }),
              resolveContainedSubdir(s.compressedDir, storageRoot, { createIfMissing: true }),
              resolveContainedSubdir(s.tmpDir, storageRoot, { createIfMissing: true }),
            ]);
            s.rawDir = rawSub.posixPath;
            s.compressedDir = compSub.posixPath;
            s.tmpDir = tmpSub.posixPath;
          } catch (dirErr) {
            if (dirErr instanceof StorageContainmentError) {
              throw new ConfigValidationError(dirErr.message);
            }
            throw dirErr;
          }
        }

        const validation = FULL_SECTION_VALIDATORS[sectionKey].safeParse(candidateSection);
        if (!validation.success) {
          const first = validation.error.issues[0];
          const fieldPath = first?.path?.length ? `.${first.path.join(".")}` : "";
          throw new ConfigValidationError(
            `Validation failed at [${sectionKey}${fieldPath}]: ${first?.message || "Invalid value"}`,
            validation.error.issues
          );
        }

        if (sectionKey === "compression") {
          const prevComp = currentFull.compression;
          const nextComp = validation.data as FullSystemConfig["compression"];
          if (
            prevComp.preferredEncoder !== nextComp.preferredEncoder ||
            prevComp.targetVmafMean !== nextComp.targetVmafMean ||
            prevComp.targetVmafP25 !== nextComp.targetVmafP25
          ) {
            invalidateGlobalStaticCq = true;
          }
        }

        if (sectionKey === "camera_streaming") {
          const prevStream = currentFull.camera_streaming;
          const nextStream = validation.data as FullSystemConfig["camera_streaming"];
          if (prevStream.defaultTransport !== nextStream.defaultTransport) {
            resyncTransport = nextStream.defaultTransport;
          }
        }

        (nextFull as Record<string, unknown>)[sectionKey] = validation.data;
        updatedSections[sectionKey] = validation.data;
      }

      return {
        updatedSections,
        mergedConfig: nextFull,
        invalidateGlobalStaticCq,
        auditAction: "CONFIG_UPDATE",
        auditTarget: `Updated sections: ${touchedKeys.join(", ")}`,
      };
    }, actor);

    this.setCachedConfig(mergedConfig);

    if (touchedKeys.includes("storage")) {
      invalidateStorageBreakdownCache();
    }

    if (resyncTransport !== null) {
      await this.persistence.resyncActiveRootCamerasTransport(resyncTransport);
    }

    setSecurityTokenLifetimes({
      jwtAccessExpiryMin: mergedConfig.security.jwtAccessExpiryMin,
      jwtRefreshExpiryDays: mergedConfig.security.jwtRefreshExpiryDays,
    });
    setConfiguredAllowedOrigins(mergedConfig.network.allowedCors);

    const changedPayload: Record<string, unknown> = {
      updatedSections: touchedKeys,
      config: mergedConfig,
      timestamp: Date.now(),
    };
    for (const k of touchedKeys) {
      changedPayload[k] = mergedConfig[k];
    }
    await this.persistence.publishConfigChanged(changedPayload);

    for (const fn of this.listeners) {
      try {
        fn(mergedConfig, touchedKeys);
      } catch {}
    }

    return { config: mergedConfig, updatedSections: touchedKeys };
  }

  async resetToFactory(actor: AuditActor): Promise<FullSystemConfig> {
    const previous = await this.getFullConfig().catch(() => cloneDefaultConfig());
    await this.persistence.transactionalReset(actor);
    const defaults = cloneDefaultConfig();
    this.setCachedConfig(defaults);
    setSecurityTokenLifetimes(null);
    setConfiguredAllowedOrigins(null);
    invalidateStorageBreakdownCache();

    if (previous.camera_streaming.defaultTransport !== defaults.camera_streaming.defaultTransport) {
      await this.persistence.resyncActiveRootCamerasTransport(
        defaults.camera_streaming.defaultTransport
      );
    }

    await this.persistence.publishConfigChanged({
      reset: true,
      updatedSections: [...CONFIG_SECTION_KEYS],
      config: defaults,
      timestamp: Date.now(),
    });

    for (const fn of this.listeners) {
      try {
        fn(defaults, [...CONFIG_SECTION_KEYS]);
      } catch {}
    }

    return defaults;
  }

  async getAuditLogs(limit = 50) {
    return this.persistence.readAuditLogs(limit);
  }

  async recordAuditLog(entry: Omit<ConfigAuditEntry, "id" | "timestamp">): Promise<void> {
    await this.persistence.recordStandaloneAuditLog(entry);
  }
}

export const systemConfigStore = new SystemConfigStore();

export interface ConfigInvalidationSubscriber {
  subscribe: (channel: string, cb: (err?: Error | null) => void) => unknown;
  on: (event: "message", listener: (channel: string, message: string) => void) => unknown;
  off?: (event: "message", listener: (channel: string, message: string) => void) => unknown;
  removeListener?: (
    event: "message",
    listener: (channel: string, message: string) => void
  ) => unknown;
}

export function handleConfigChangedInvalidation(
  store: SystemConfigStore,
  message?: string,
  onInvalidated?: (parsed: Record<string, unknown> | null) => void
): void {
  store.invalidate();
  let parsed: Record<string, unknown> | null = null;
  if (message) {
    try {
      const candidate = JSON.parse(message);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
      if (
        parsed?.reset === true ||
        (Array.isArray(parsed?.updatedSections) && parsed.updatedSections.includes("storage"))
      ) {
        invalidateStorageBreakdownCache();
      }
    } catch {
      // Malformed payload still invalidates the config store cache
    }
  }
  onInvalidated?.(parsed);
}

export function subscribeConfigInvalidation(
  store: SystemConfigStore,
  subscriber: ConfigInvalidationSubscriber,
  onInvalidated?: (parsed: Record<string, unknown> | null) => void
): () => void {
  const onMessage = (channel: string, message: string) => {
    if (channel !== "system:config_changed") return;
    handleConfigChangedInvalidation(store, message, onInvalidated);
  };
  subscriber.on("message", onMessage);
  try {
    const maybePromise = subscriber.subscribe("system:config_changed", (err) => {
      if (err) {
        console.warn(
          `[SystemConfigStore] Failed to subscribe to system:config_changed: ${err.message}`
        );
      }
    });
    Promise.resolve(maybePromise).catch((err: any) => {
      console.warn(
        `[SystemConfigStore] Failed to subscribe to system:config_changed: ${err?.message}`
      );
    });
  } catch (err: any) {
    console.warn(
      `[SystemConfigStore] Failed to subscribe to system:config_changed: ${err?.message}`
    );
  }
  return () => {
    if (typeof subscriber.off === "function") {
      subscriber.off("message", onMessage);
    } else {
      subscriber.removeListener?.("message", onMessage);
    }
  };
}
