import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pidFilePath = path.resolve(__dirname, "..", ".vms-hotspot-relay.pid");

if (fs.existsSync(pidFilePath)) {
  try {
    const existingPid = Number(fs.readFileSync(pidFilePath, "utf8").trim());
    if (Number.isInteger(existingPid) && existingPid > 0 && existingPid !== process.pid) {
      process.kill(existingPid, 0);
      console.log(`[Hotspot TCP Relay] Already running under PID ${existingPid}; exiting.`);
      process.exit(0);
    }
  } catch {
    // Stale PID file — overwrite cleanly
  }
}

fs.writeFileSync(pidFilePath, `${process.pid}\n`, "utf8");

function cleanupPidFile() {
  try {
    if (fs.existsSync(pidFilePath)) {
      const recorded = Number(fs.readFileSync(pidFilePath, "utf8").trim());
      if (recorded === process.pid) fs.unlinkSync(pidFilePath);
    }
  } catch {
    // Ignore cleanup errors
  }
}

let retryTimer = null;

function shutdown() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  cleanupPidFile();
  process.exit(0);
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
process.once("exit", cleanupPidFile);

const LISTEN_HOST = process.env.RELAY_LISTEN_HOST || "172.27.224.1";
const LISTEN_PORT = Number(process.env.RELAY_LISTEN_PORT || 8080);
const TARGET_HOST = process.env.RELAY_TARGET_HOST || "192.168.137.45";
const TARGET_PORT = Number(process.env.RELAY_TARGET_PORT || 8080);

const server = net.createServer((clientSocket) => {
  const upstreamSocket = net.createConnection({ host: TARGET_HOST, port: TARGET_PORT });

  clientSocket.setNoDelay(true);
  upstreamSocket.setNoDelay(true);

  clientSocket.pipe(upstreamSocket);
  upstreamSocket.pipe(clientSocket);

  const cleanup = () => {
    if (!clientSocket.destroyed) clientSocket.destroy();
    if (!upstreamSocket.destroyed) upstreamSocket.destroy();
  };

  clientSocket.on("error", cleanup);
  upstreamSocket.on("error", cleanup);
  clientSocket.on("close", cleanup);
  upstreamSocket.on("close", cleanup);
});

function startListening() {
  server.listen(LISTEN_PORT, LISTEN_HOST, () => {
    console.log(`[Hotspot TCP Relay] Forwarding ${LISTEN_HOST}:${LISTEN_PORT} -> ${TARGET_HOST}:${TARGET_PORT}`);
  });
}

server.on("error", (err) => {
  if (err.code === "EADDRNOTAVAIL") {
    console.warn(`[Hotspot TCP Relay] ${LISTEN_HOST} not ready yet (${err.code}); retrying in 2s...`);
    retryTimer = setTimeout(startListening, 2000);
    return;
  }
  console.error(`[Hotspot TCP Relay] Server error: ${err.message}`);
  cleanupPidFile();
  process.exit(1);
});

startListening();
