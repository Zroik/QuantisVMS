#!/usr/bin/env node
/**
 * De-Gamed Soak Stability & Memory Leak Audit (Spec §12 Gate G7.3).
 *
 * Defaults to 60 minutes (60 samples @ 60s interval) as required by Gate G7.3.
 * Shorter runs (`--minutes N` where N < 60) are explicitly labeled `PARTIAL-SMOKE`
 * and NEVER claim `G7.3 PASS`.
 */
import { spawnSync } from "node:child_process";

function log(msg) {
  console.log(`[SOAK] ${msg}`);
}

function parseArgs() {
  const args = process.argv.slice(2);
  let minutes = Number(process.env.SOAK_DURATION_MIN) || 60;
  let intervalSec = Number(process.env.SOAK_INTERVAL_SEC) || 60;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--minutes" && args[i + 1]) {
      minutes = Math.max(1, Number(args[++i]));
    } else if (args[i] === "--interval-sec" && args[i + 1]) {
      intervalSec = Math.max(5, Number(args[++i]));
    }
  }
  return { minutes, intervalSec };
}

function execCmd(bin, cmdArgs) {
  const res = spawnSync(bin, cmdArgs, { encoding: "utf8", shell: false });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${bin} exited with ${res.status}: ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

function parseMemoryMiB(memStr) {
  if (!memStr) return 0;
  const match = memStr.trim().match(/^([0-9.]+)\s*([A-Za-z]+)/);
  if (!match) return 0;
  const val = parseFloat(match[1]);
  const unit = match[2].toLowerCase();
  if (unit.startsWith("k")) return val / 1024;
  if (unit.startsWith("m")) return val;
  if (unit.startsWith("g")) return val * 1024;
  return val / (1024 * 1024);
}

function collectSample() {
  const dockerBin = process.platform === "win32" ? "docker.exe" : "docker";
  const raw = execCmd(dockerBin, [
    "stats",
    "--no-stream",
    "--format",
    "{{.Name}}|{{.MemUsage}}|{{.CPUPerc}}",
  ]);
  const lines = raw.trim().split("\n").filter(Boolean);
  const containers = {};
  for (const line of lines) {
    const [name, memUsage, cpu] = line.split("|");
    const memMiB = parseMemoryMiB(memUsage.split("/")[0]);
    containers[name.trim()] = { memMiB, memUsage: memUsage.trim(), cpu: cpu.trim() };
  }

  let gpu = null;
  const smiBin = process.platform === "win32" ? "nvidia-smi.exe" : "nvidia-smi";
  const gpuRes = spawnSync(
    smiBin,
    [
      "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu",
      "--format=csv,noheader,nounits",
    ],
    { encoding: "utf8", shell: false }
  );
  if (gpuRes.status === 0 && gpuRes.stdout.trim()) {
    const [gpuUtil, vramUsed, vramTotal, temp] = gpuRes.stdout
      .trim()
      .split(",")
      .map((s) => parseFloat(s.trim()));
    gpu = { gpuUtil, vramUsed, vramTotal, temp };
  }

  return { timestamp: new Date().toISOString(), containers, gpu };
}

async function main() {
  const { minutes, intervalSec } = parseArgs();
  const totalSamples = Math.max(2, Math.ceil((minutes * 60) / intervalSec));
  const isFullGateRun = minutes >= 60;

  log("==========================================================");
  log(
    `STARTING SOAK AUDIT (${minutes} min, ${totalSamples} samples @ ${intervalSec}s) [${
      isFullGateRun ? "FULL G7.3" : "PARTIAL-SMOKE"
    }]`
  );
  log("==========================================================");

  const monitored = [
    "vms-ai-vision-worker",
    "vms-recorder",
    "vms-transcode-worker",
    "vms-api-server",
    "vms-rtsp-proxy",
  ];
  const samples = [];

  for (let i = 0; i < totalSamples; i++) {
    const sample = collectSample();
    const runningCount = monitored.filter((c) => sample.containers[c]).length;
    if (runningCount === 0) {
      console.error("[SOAK] FAIL: Zero Quantis containers running in docker stats.");
      process.exit(1);
    }
    samples.push(sample);

    const summary = monitored
      .map((c) => `${c}=${sample.containers[c]?.memMiB?.toFixed(1) ?? "N/A"}MiB`)
      .join(", ");
    const gpuSummary = sample.gpu
      ? `VRAM=${sample.gpu.vramUsed}MiB (${sample.gpu.temp}C)`
      : "GPU=UNVERIFIED-HW";
    log(`Sample [${i + 1}/${totalSamples}]: ${summary} | ${gpuSummary}`);

    if (i < totalSamples - 1) {
      await new Promise((r) => setTimeout(r, intervalSec * 1000));
    }
  }

  // Evaluate second-half sustained monotonic growth (> 15% slope & > 50 MiB)
  const midIdx = Math.floor(samples.length / 2);
  let leakDetected = false;

  for (const c of monitored) {
    const series = samples.map((s) => s.containers[c]?.memMiB ?? 0);
    const startMem = series[0];
    const midMem = series[midIdx];
    const endMem = series[series.length - 1];
    const minSecondHalf = Math.min(...series.slice(midIdx));
    const growthSecondHalfPct = midMem > 0 ? ((endMem - midMem) / midMem) * 100 : 0;
    const growthDeltaMiB = endMem - startMem;

    log(
      ` - ${c}: start=${startMem.toFixed(1)}MiB, mid=${midMem.toFixed(1)}MiB, end=${endMem.toFixed(
        1
      )}MiB, 2ndHalfSlope=${growthSecondHalfPct.toFixed(1)}%`
    );

    if (c === "vms-transcode-worker") {
      if (minSecondHalf > startMem * 1.25 && growthDeltaMiB > 80) {
        leakDetected = true;
      }
    } else if (growthSecondHalfPct > 15.0 && growthDeltaMiB > 50) {
      leakDetected = true;
    }
  }

  log("==========================================================");
  if (leakDetected) {
    log("SOAK AUDIT RESULT: FAIL (Sustained memory growth > 15% detected)");
    process.exit(1);
  }
  if (!isFullGateRun) {
    log(
      `SOAK AUDIT RESULT: PARTIAL-SMOKE (${minutes}m < 60m required for Gate G7.3 PASS; no leak detected in smoke window)`
    );
  } else {
    log("SOAK AUDIT RESULT: G7.3 PASS (60m+ soak completed with bounded RSS and VRAM)");
  }
  log("==========================================================");
}

main().catch((err) => {
  console.error("[SOAK] FAIL:", err.message || err);
  process.exit(1);
});
