import { spawn, type ChildProcess } from "node:child_process";

const activeChildProcesses = new Set<ChildProcess>();

export function killProcessTree(child: ChildProcess): void {
  if (!child.pid || child.killed) return;

  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", child.pid.toString(), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
}

export function registerActiveProcess(child: ChildProcess): void {
  activeChildProcesses.add(child);
  const cleanup = () => {
    activeChildProcesses.delete(child);
  };
  child.once("close", cleanup);
  child.once("error", cleanup);
}

export function killActiveProcesses(): number {
  let killed = 0;
  for (const child of Array.from(activeChildProcesses)) {
    killProcessTree(child);
    activeChildProcesses.delete(child);
    killed++;
  }
  return killed;
}

export function getActiveProcessCount(): number {
  return activeChildProcesses.size;
}
