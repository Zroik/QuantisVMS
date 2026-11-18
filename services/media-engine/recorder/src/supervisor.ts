import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import type { Redis } from "ioredis";

export function maskRtspCredentialsInText(text: string): string {
  if (!text) return "";
  return text.replace(
    /(rtsps?:\/\/)([^\s'"/]+)(?=[^\s'"]*)/gi,
    (_full, scheme: string, authority: string) => {
      const atIdx = authority.lastIndexOf("@");
      if (atIdx === -1) return `${scheme}${authority}`;
      return `${scheme}***:***@${authority.slice(atIdx + 1)}`;
    }
  );
}

export function sanitizeExitDiagnostics(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrTail: string
): string {
  const lines = maskRtspCredentialsInText(stderrTail).split(/\r?\n/).filter(Boolean).slice(-20);
  return `code=${code ?? "null"} signal=${signal ?? "null"}${lines.length ? ` stderr=${lines.join(" | ")}` : ""}`;
}

function safePublish(redis: Redis | null | undefined, channel: string, payload: string): void {
  if (!redis) return;
  void redis.publish(channel, payload).catch((err) => {
    console.error(`[Supervisor] Redis publish failed on ${channel}:`, err);
  });
}

export interface SupervisorConfig {
  cameraId: number;
  rtspUrl: string;
  outputDir: string;
  segmentSec?: number;
  clockAligned?: boolean;
  rtspTransport?: "tcp" | "udp";
  rtspTimeoutMs?: number;
  redis?: Redis | null;
  onNewSegment?: (filePath: string, startedAt: Date) => Promise<void>;
  onFinalizeSegment?: (filePath: string) => Promise<void>;
}

/**
 * Parses timestamp from segment filename YYYYMMDD_HHMMSS.mp4.
 */
export function parseTimestampFromFilename(filename: string): Date | null {
  const match = filename.match(
    /(\d{4})(\d{2})(\d{2})_?(\d{2})(\d{2})(\d{2})(?:_\d+|_merged)*\.mp4$/
  );
  if (!match) return null;

  const [_, year, month, day, hour, min, sec] = match;
  return new Date(
    Date.UTC(
      parseInt(year!, 10),
      parseInt(month!, 10) - 1,
      parseInt(day!, 10),
      parseInt(hour!, 10),
      parseInt(min!, 10),
      parseInt(sec!, 10)
    )
  );
}

const MAX_KNOWN_FILES = 512;

/**
 * FFmpeg Supervisor for camera fragmented MP4 segmentation (Spec §8.1, §9.2, Gates G3.6, G3.7).
 */
export class FFmpegSupervisor extends EventEmitter {
  private childProcess: ChildProcess | null = null;
  private isRunning = false;
  private isStopping = false;
  private backoffSec = 1;
  private consecutiveFailures = 0;
  private stableTimer: NodeJS.Timeout | null = null;
  private restartTimeout: NodeJS.Timeout | null = null;
  private dirWatcher: fs.FSWatcher | null = null;
  private dirPoller: NodeJS.Timeout | null = null;
  private knownFiles = new Set<string>();
  private currentSegmentPath: string | null = null;
  private stderrTail = "";
  private alertSent = false;
  private restartScheduled = false;
  private spawnSeq = 0;
  private fileEventChain: Promise<void> = Promise.resolve();

  private enqueueFileTask(task: () => Promise<void>): Promise<void> {
    const next = this.fileEventChain
      .then(task)
      .catch((err) =>
        console.error(`[Supervisor:${this.config.cameraId}] File event error:`, err)
      );
    this.fileEventChain = next;
    return next;
  }

  private pruneKnownFiles(): void {
    if (this.knownFiles.size <= MAX_KNOWN_FILES) return;
    for (const candidate of this.knownFiles) {
      if (this.knownFiles.size <= MAX_KNOWN_FILES) break;
      if (candidate !== this.currentSegmentPath) {
        this.knownFiles.delete(candidate);
      }
    }
  }

  constructor(public readonly config: SupervisorConfig) {
    super();
  }

  public async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    this.isStopping = false;

    await fsp.mkdir(this.config.outputDir, { recursive: true });

    try {
      const existing = await fsp.readdir(this.config.outputDir);
      for (const f of existing) {
        if (f.endsWith(".mp4")) {
          this.knownFiles.add(path.join(this.config.outputDir, f));
        }
      }
      this.pruneKnownFiles();
    } catch {}

    this.startDirectoryWatch();
    this.spawnFfmpeg();
  }

  public async stop(): Promise<void> {
    this.isStopping = true;
    this.isRunning = false;

    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    if (this.restartTimeout) {
      clearTimeout(this.restartTimeout);
      this.restartTimeout = null;
    }
    if (this.dirWatcher) {
      this.dirWatcher.close();
      this.dirWatcher = null;
    }
    if (this.dirPoller) {
      clearInterval(this.dirPoller);
      this.dirPoller = null;
    }

    if (this.childProcess) {
      const proc = this.childProcess;
      this.childProcess = null;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          clearTimeout(settleTimer);
          resolve();
        };
        const killTimer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {}
        }, 3000);
        const settleTimer = setTimeout(finish, 5000);
        killTimer.unref?.();
        settleTimer.unref?.();
        proc.once("exit", finish);
        try {
          proc.kill("SIGTERM");
        } catch {
          finish();
        }
      });
    }

    // Drain any in-flight file discoveries and serialize finalization on fileEventChain (HIGH-17)
    await this.enqueueFileTask(async () => {
      try {
        const files = await fsp.readdir(this.config.outputDir);
        for (const file of files) {
          await this.processNewFile(file);
        }
      } catch {}

      if (this.currentSegmentPath && this.config.onFinalizeSegment) {
        const finalizePath = this.currentSegmentPath;
        this.currentSegmentPath = null;
        try {
          await this.config.onFinalizeSegment(finalizePath);
        } catch (err) {
          console.error(`[Supervisor:${this.config.cameraId}] Finalize on stop failed:`, err);
        }
      }
    });
  }

  public getChildProcess(): ChildProcess | null {
    return this.childProcess;
  }

  public getBackoffSec(): number {
    return this.backoffSec;
  }

  public getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  private async processNewFile(filename: string): Promise<void> {
    if (
      !filename ||
      !filename.endsWith(".mp4") ||
      filename.includes("_merged") ||
      filename.startsWith(".")
    ) {
      return;
    }

    const fullPath = path.join(this.config.outputDir, filename);

    if (!this.knownFiles.has(fullPath)) {
      this.knownFiles.add(fullPath);
      this.pruneKnownFiles();

      if (this.currentSegmentPath && this.currentSegmentPath !== fullPath) {
        const prevPath = this.currentSegmentPath;
        if (this.config.onFinalizeSegment) {
          try {
            await this.config.onFinalizeSegment(prevPath);
          } catch (err) {
            console.error(
              `[Supervisor:${this.config.cameraId}] Error finalizing previous segment:`,
              err
            );
          }
        }
      }
      this.currentSegmentPath = fullPath;

      const startedAt = parseTimestampFromFilename(filename) || new Date();
      if (this.config.onNewSegment) {
        try {
          await this.config.onNewSegment(fullPath, startedAt);
        } catch (err) {
          console.error(
            `[Supervisor:${this.config.cameraId}] Error registering new segment:`,
            err
          );
        }
      }
      this.emit("segment:new", { filePath: fullPath, startedAt });
    }
  }

  private startDirectoryWatch(): void {
    try {
      this.dirWatcher = fs.watch(this.config.outputDir, (_event, filename) => {
        if (filename) {
          void this.enqueueFileTask(() => this.processNewFile(filename));
        }
      });
      this.dirWatcher.on("error", (err) => {
        console.error(
          `[Supervisor:${this.config.cameraId}] Directory watch error; relying on poller:`,
          err
        );
        this.dirWatcher?.close();
        this.dirWatcher = null;
      });
    } catch (err) {
      console.error(`[Supervisor:${this.config.cameraId}] Directory watch error:`, err);
    }

    this.dirPoller = setInterval(() => {
      void this.enqueueFileTask(async () => {
        try {
          const files = await fsp.readdir(this.config.outputDir);
          const liveMp4Paths = new Set<string>();
          for (const file of files) {
            if (file.endsWith(".mp4")) {
              liveMp4Paths.add(path.join(this.config.outputDir, file));
            }
            await this.processNewFile(file);
          }
          for (const tracked of this.knownFiles) {
            if (tracked !== this.currentSegmentPath && !liveMp4Paths.has(tracked)) {
              this.knownFiles.delete(tracked);
            }
          }
        } catch {}
      });
    }, 1000);
  }

  public buildFfmpegArgs(outputPattern: string): string[] {
    const segmentSec = this.config.segmentSec || 60;
    const transport = this.config.rtspTransport === "udp" ? "udp" : "tcp";
    const clockAligned =
      this.config.clockAligned !== undefined ? this.config.clockAligned : segmentSec >= 60;
    const timeoutUs = Math.max(
      1_000_000,
      Math.round((this.config.rtspTimeoutMs ?? 10_000) * 1000)
    );
    const args = [
      "-hide_banner",
      "-loglevel",
      "warning",
      "-rtsp_transport",
      transport,
      "-timeout",
      String(timeoutUs),
      "-i",
      this.config.rtspUrl,
      "-map",
      "0:v:0",
      "-an",
      "-c:v",
      "copy",
      "-f",
      "segment",
      "-segment_time",
      String(segmentSec),
    ];
    if (clockAligned) {
      args.push("-segment_atclocktime", "1");
    }
    args.push(
      "-reset_timestamps",
      "1",
      "-strftime",
      "1",
      "-segment_format",
      "mp4",
      "-segment_format_options",
      "movflags=+frag_keyframe+empty_moov+default_base_moof+global_sidx",
      outputPattern
    );
    return args;
  }

  private spawnFfmpeg(): void {
    if (!this.isRunning || this.isStopping) return;
    this.restartScheduled = false;

    this.spawnSeq += 1;
    const outputPattern = path.join(
      this.config.outputDir,
      `%Y%m%d_%H%M%S_${process.pid}_${this.spawnSeq}.mp4`
    );

    const args = this.buildFfmpegArgs(outputPattern);

    const proc = spawn("ffmpeg", args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LANG: process.env.LANG,
        LC_ALL: process.env.LC_ALL,
        TZ: "UTC",
      },
    });
    this.childProcess = proc;
    this.stderrTail = "";
    this.emit("process:spawned", { pid: proc.pid });

    proc.stdout?.resume();
    proc.stderr?.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-8192);
    });

    const scheduleRestart = (reason: string) => {
      if (this.isStopping || !this.isRunning || this.restartScheduled) return;
      this.restartScheduled = true;
      const currentDelay = this.backoffSec;
      this.backoffSec = Math.min(30, this.backoffSec * 2);
      this.restartTimeout = setTimeout(() => {
        if (this.isRunning && !this.isStopping) this.spawnFfmpeg();
      }, currentDelay * 1000);
      console.error(
        `[Supervisor:${this.config.cameraId}] ${reason}; restarting in ${currentDelay}s (failures=${this.consecutiveFailures})`
      );
    };

    proc.on("error", (err) => {
      console.error(`[Supervisor:${this.config.cameraId}] FFmpeg spawn error:`, err);
      this.childProcess = null;
      this.consecutiveFailures++;
      this.emit("process:error", err);
      scheduleRestart(`spawn error: ${err.message}`);
    });

    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => {
      this.backoffSec = 1;
      this.consecutiveFailures = 0;
      this.alertSent = false;
    }, 60000);

    proc.on("exit", (code, signal) => {
      if (this.stableTimer) {
        clearTimeout(this.stableTimer);
        this.stableTimer = null;
      }
      if (this.childProcess === proc) {
        this.childProcess = null;
      }
      this.emit("process:exit", { code, signal });

      if (this.isStopping) return;

      const diagnostics = sanitizeExitDiagnostics(code, signal, this.stderrTail);
      console.error(
        `[Supervisor:${this.config.cameraId}] FFmpeg exited unexpectedly (${diagnostics})`
      );
      this.consecutiveFailures++;

      // Serialize exit finalization onto fileEventChain before restarting (HIGH-17)
      void this.enqueueFileTask(async () => {
        if (this.isStopping) return;
        if (this.currentSegmentPath && this.config.onFinalizeSegment) {
          const finalizePath = this.currentSegmentPath;
          this.currentSegmentPath = null;
          try {
            await this.config.onFinalizeSegment(finalizePath);
          } catch (err) {
            console.error(`[Supervisor:${this.config.cameraId}] Finalize on exit failed:`, err);
          }
        }

        if (!this.isStopping && this.isRunning) {
          if (this.consecutiveFailures >= 5 && !this.alertSent && this.config.redis) {
            this.alertSent = true;
            safePublish(
              this.config.redis,
              "system:alert",
              JSON.stringify({
                level: "critical",
                type: "camera_stream_offline",
                camera_id: this.config.cameraId,
                consecutive_failures: this.consecutiveFailures,
                timestamp: new Date().toISOString(),
              })
            );
          }
          scheduleRestart("FFmpeg exited unexpectedly");
        }
      });
    });
  }
}
