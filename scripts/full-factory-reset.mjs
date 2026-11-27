import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("../", import.meta.url));
const data = path.join(root, "data");
const staging = path.join(root, ".quantis-reset-in-progress");
const roles = ["mysql_data", "redis_data", "transcode_scratch"];
const [mode, confirmationFlag, confirmation, ...extra] = process.argv.slice(2);
const phrase = mode === "--keep-video" ? "RESET QUANTIS" :
  mode === "--delete-video" ? "RESET QUANTIS AND DELETE VIDEO" : null;

function docker(args, capture = true) {
  const options = { cwd: root, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" };
  let result = spawnSync("docker", args, options);
  if (result.error?.code === "ENOENT" && process.platform === "win32") {
    result = spawnSync("wsl.exe", ["--", "docker", ...args], options);
  }
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr?.trim() || "Docker command failed: " + args[0]);
  return result.stdout?.trim();
}

const compose = (args, capture) => docker(["compose", "--project-directory", ".", "-f", "docker-compose.yml", ...args], capture);

async function confirmHostPublisherStopped() {
  const file = path.join(root, ".vms-host-publisher.pid");
  const raw = await fs.readFile(file, "utf8").catch(err => {
    if (err.code === "ENOENT") return "";
    throw err;
  });
  if (!raw.trim()) return;
  const pid = Number(raw.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid host publisher PID file. Stop Quantis before resetting.");
  if (process.platform !== "win32" && process.env.WSL_DISTRO_NAME) {
    throw new Error("Use the Windows reset launcher after stopping the Windows host publisher.");
  }
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === "ESRCH") return;
    throw err;
  }
  throw new Error("Stop the Quantis host publisher before resetting. Use stop-vms.bat on Windows.");
}

async function inspectFiles(directory, videos, relative = "") {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const location = path.join(directory, entry.name);
    const name = path.join(relative, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Storage contains a link or junction: " + name);
    if (entry.isDirectory()) await inspectFiles(location, videos, name);
    else if (!entry.isFile()) throw new Error("Unsupported storage entry: " + name);
    else if (/\.(mp4|m4v|mov|mkv|webm|avi|mpeg|mpg|ts)$/i.test(entry.name)) videos.push(name);
  }
}

async function reset() {
  if (!phrase || confirmationFlag !== "--confirm" || confirmation !== phrase || extra.length) {
    throw new Error('Choose --keep-video --confirm "RESET QUANTIS" or --delete-video --confirm "RESET QUANTIS AND DELETE VIDEO".');
  }
  await confirmHostPublisherStopped();
  const config = JSON.parse(compose(["config", "--no-path-resolution", "--format", "json"]));
  const mounts = Object.values(config.services).flatMap(service => service.volumes ?? []);
  const mediaMount = config.services["transcode-worker"]?.volumes?.find(mount => mount.target === "/data");
  if (mediaMount?.type !== "bind" || mediaMount.source !== "./data" ||
      mounts.some(mount => mount.target === "/data" && mount.type === "bind" && mount.source !== "./data")) {
    throw new Error("Full reset requires Quantis storage to be mounted from ./data.");
  }
  const projectContainers = docker(["ps", "-aq", "--filter", "label=com.docker.compose.project=" + config.name]);
  if (projectContainers) {
    const resolved = JSON.parse(compose(["config", "--format", "json"]));
    const expected = new Set(Object.values(resolved.services).flatMap(service =>
      (service.volumes ?? []).filter(mount => mount.target === "/data" && mount.type === "bind")
        .map(mount => mount.source)));
    const containers = JSON.parse(docker(["inspect", ...projectContainers.split(/\s+/)]));
    for (const container of containers) {
      const mounted = container.Mounts.find(mount => mount.Destination === "/data" && mount.Type === "bind");
      if (mounted && !expected.has(mounted.Source)) {
        throw new Error("The Compose project has a data mount from another installation: " + mounted.Source);
      }
    }
  }
  const names = roles.map(role => {
    const volume = config.volumes?.[role];
    if (!volume || volume.external || volume.name !== config.name + "_" + role) {
      throw new Error("Unexpected Compose volume for " + role);
    }
    return volume.name;
  });
  const present = new Set(docker(["volume", "ls", "--format", "{{.Name}}"]).split(/\r?\n/));
  const ownedVolumes = names.filter(name => present.has(name));
  for (const name of ownedVolumes) {
    const [volume] = JSON.parse(docker(["volume", "inspect", name]));
    const role = name.slice(config.name.length + 1);
    if (volume.Labels?.["com.docker.compose.project"] !== config.name ||
        volume.Labels?.["com.docker.compose.volume"] !== role) {
      throw new Error("Volume does not belong to this Compose project: " + name);
    }
  }
  const dataStat = await fs.lstat(data).catch(err => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (dataStat && (!dataStat.isDirectory() || dataStat.isSymbolicLink())) {
    throw new Error("Quantis data must be a real directory inside the installation.");
  }
  await fs.mkdir(staging);
  let moved = false;
  try {
    compose(["down"], false);
    for (const name of ownedVolumes) {
      if (docker(["ps", "-a", "-q", "--filter", "volume=" + name])) {
        throw new Error("A container still uses " + name);
      }
    }
    await confirmHostPublisherStopped();
    if (dataStat) {
      const videos = [];
      await inspectFiles(data, videos);
      const oldData = path.join(staging, "data");
      await fs.rename(data, oldData);
      moved = true;
      if (mode === "--keep-video" && videos.length) {
        const archive = await fs.mkdtemp(path.join(root, "quantis-video-archive-"));
        console.log("Keeping " + videos.length + " videos in " + archive);
        for (const relative of videos) {
          const target = path.join(archive, relative);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.rename(path.join(oldData, relative), target);
        }
      }
    }
    for (const name of ownedVolumes) docker(["volume", "rm", name]);
    for (const folder of ["raw", "compressed", "tmp", "snapshots", "models"]) {
      const directory = path.join(data, folder);
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, ".gitkeep"), "", { flag: "wx" });
    }
    await fs.rm(staging, { recursive: true });
    console.log("Full factory reset complete. Start Quantis with start-vms.bat to initialize fresh application data.");
  } catch (err) {
    if (!moved) await fs.rmdir(staging);
    else console.error("Reset was interrupted. Keep " + staging + " and any video archive until reviewed.");
    throw err;
  }
}

try {
  await reset();
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
}

