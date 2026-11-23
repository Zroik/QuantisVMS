import { defineStore } from "pinia";
import { ref } from "vue";
import { useAuthStore, onAuthCleared } from "./auth.js";
import { apiClient } from "../services/apiClient.js";

const apiFetch = (input: RequestInfo | URL, init?: RequestInit) => apiClient.rawFetch(input, init);

export interface DiskBreakdown {
  rawBytes: number;
  compressedBytes: number;
  snapshotsBytes: number;
  otherBytes: number;
  freeBytes: number;
}

export interface StreamTelemetry {
  name: string;
  ready: boolean;
  codec: string;
  resolution: string;
  bitrateMbps: number;
  bitrateKbps: number;
  readersCount: number;
  inboundBytes: number;
}

export interface NetworkTelemetry {
  totalIngestMbps: number;
  totalReceivedBytes: number;
  streams: StreamTelemetry[];
}

export interface HardwareStats {
  cpuModel: string;
  cpuCores: number;
  cpuThreads?: number;
  cpuPercent: number;
  ramPercent: number;
  ramUsedBytes: number;
  ramTotalBytes: number;
  wslRamPercent?: number;
  wslRamUsedBytes?: number;
  wslRamTotalBytes?: number;
  osPlatform?: string;
  runtimePlatform?: string;
  mountPath?: string;
  gpuName: string;
  gpuStatus?: "online" | "offline";
  gpuUtil: number;
  vramUsedMb: number;
  vramTotalMb: number;
  gpuTemp: number;
  encUtil: number;
  decUtil: number;
  nvencActive: boolean;
  diskUsedBytes: number;
  diskTotalBytes: number;
  diskFreeBytes: number;
  diskPercent: number;
  storageUnavailable?: boolean;
  diskBreakdown: DiskBreakdown;
  network: NetworkTelemetry;
}

export const useTelemetryStore = defineStore("telemetry", () => {
  const authStore = useAuthStore();
  const queueStatus = ref<{
    queued: number;
    probing: number;
    encoding: number;
    verifying: number;
  }>({
    queued: 0,
    probing: 0,
    encoding: 0,
    verifying: 0,
  });

  const savingsSummary = ref<{
    totalRawBytes: number;
    totalCompressedBytes: number;
    savingsPct: number;
  }>({
    totalRawBytes: 0,
    totalCompressedBytes: 0,
    savingsPct: 0,
  });

  const hwStats = ref<HardwareStats>({
    cpuModel: "—",
    cpuCores: 0,
    cpuPercent: 0,
    ramPercent: 0,
    ramUsedBytes: 0,
    ramTotalBytes: 0,
    wslRamPercent: 0,
    wslRamUsedBytes: 0,
    wslRamTotalBytes: 0,
    osPlatform: "Host OS",
    runtimePlatform: "Container Runtime",
    mountPath: "/data",
    gpuName: "—",
    gpuStatus: "offline",
    gpuUtil: 0,
    vramUsedMb: 0,
    vramTotalMb: 0,
    gpuTemp: 0,
    encUtil: 0,
    decUtil: 0,
    nvencActive: false,
    diskUsedBytes: 0,
    diskTotalBytes: 0,
    diskFreeBytes: 0,
    diskPercent: 0,
    diskBreakdown: {
      rawBytes: 0,
      compressedBytes: 0,
      snapshotsBytes: 0,
      otherBytes: 0,
      freeBytes: 0,
    },
    network: {
      totalIngestMbps: 0,
      totalReceivedBytes: 0,
      streams: [],
    },
  });

  // 60-second real-time historical ring buffers (grows organically from [initialVal] up to 30 samples)
  const historyCpu = ref<number[]>([]);
  const historyGpu = ref<number[]>([]);
  const historyVram = ref<number[]>([]);
  const historyNet = ref<number[]>([]);

  const isStale = ref<boolean>(false);
  const lastReceivedAt = ref<number | null>(null);

  const markStale = () => {
    isStale.value = true;
  };

  onAuthCleared(() => {
    historyCpu.value = [];
    historyGpu.value = [];
    historyVram.value = [];
    historyNet.value = [];
    queueStatus.value = { queued: 0, probing: 0, encoding: 0, verifying: 0 };
    savingsSummary.value = { totalRawBytes: 0, totalCompressedBytes: 0, savingsPct: 0 };
    isStale.value = true;
    lastReceivedAt.value = null;
  });

  function applyLiveHwStats(data: any): void {
    if (!data) return;
    isStale.value = false;
    lastReceivedAt.value = Date.now();
    if (data.queue) queueStatus.value = data.queue;
    if (data.savings) savingsSummary.value = data.savings;
    const hw = data.hardware ?? data;
    if (hw && typeof hw === "object" && "cpuPercent" in hw) {
      hwStats.value = {
        ...hwStats.value,
        ...hw,
      };

      const cpuVal =
        typeof hw.cpuPercent === "number" && !isNaN(hw.cpuPercent) ? hw.cpuPercent : 0;
      const gpuVal = typeof hw.gpuUtil === "number" && !isNaN(hw.gpuUtil) ? hw.gpuUtil : 0;
      const vramMb =
        typeof hw.vramUsedMb === "number" && !isNaN(hw.vramUsedMb) ? hw.vramUsedMb : 0;
      const vramGb = Number((vramMb / 1024).toFixed(2));
      const netIn =
        typeof hw.network?.totalIngestMbps === "number" && !isNaN(hw.network.totalIngestMbps)
          ? hw.network.totalIngestMbps
          : 0;

      historyCpu.value.push(Number(cpuVal.toFixed(1)));
      if (historyCpu.value.length > 30) historyCpu.value.shift();

      historyGpu.value.push(Number(gpuVal.toFixed(1)));
      if (historyGpu.value.length > 30) historyGpu.value.shift();

      historyVram.value.push(vramGb);
      if (historyVram.value.length > 30) historyVram.value.shift();

      historyNet.value.push(Number(netIn.toFixed(2)));
      if (historyNet.value.length > 30) historyNet.value.shift();
    }
  }

  const fetchStats = async () => {
    if (!authStore.token) return;
    try {
      const res = await apiFetch("/api/stats");
      if (res.ok) {
        const data = await res.json();
        applyLiveHwStats(data);
      }
    } catch {
      // Ignore poll errors
    }
  };

  return {
    queueStatus,
    savingsSummary,
    hwStats,
    historyCpu,
    historyGpu,
    historyVram,
    historyNet,
    isStale,
    lastReceivedAt,
    markStale,
    applyLiveHwStats,
    fetchStats,
  };
});
