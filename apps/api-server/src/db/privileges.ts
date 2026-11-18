import type { Pool } from "mysql2/promise";

function sanitizeIdentifier(name: string): string {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) {
    throw new Error(`Unsafe SQL identifier: ${name}`);
  }
  return name;
}

export async function applyServiceTableGrants(
  pool: Pool,
  rawDbName: string = process.env.MYSQL_DATABASE || "vms_db",
  accounts?: {
    recorderUser?: string;
    transcodeUser?: string;
    aiUser?: string;
    host?: string;
  }
): Promise<boolean> {
  const db = sanitizeIdentifier(rawDbName);
  const recUser = sanitizeIdentifier(
    accounts?.recorderUser || process.env.MYSQL_RECORDER_USER || "vms_recorder"
  );
  const txUser = sanitizeIdentifier(
    accounts?.transcodeUser || process.env.MYSQL_TRANSCODE_USER || "vms_transcode"
  );
  const aiUser = sanitizeIdentifier(accounts?.aiUser || process.env.MYSQL_AI_USER || "vms_ai");
  const host = accounts?.host || "%";
  if (host !== "%" && host !== "localhost" && host !== "127.0.0.1") {
    throw new Error(`Unsupported grant host: ${host}`);
  }

  const statements = [
    // vms_recorder: cameras/system_config read + recordings write/update
    `GRANT SELECT ON \`${db}\`.\`cameras\` TO '${recUser}'@'${host}'`,
    `GRANT SELECT ON \`${db}\`.\`system_config\` TO '${recUser}'@'${host}'`,
    `GRANT SELECT, INSERT, UPDATE ON \`${db}\`.\`recordings\` TO '${recUser}'@'${host}'`,

    // vms_transcode: cameras/recordings read+update, chunks/probe_logs write, activity_windows/system_config read
    `GRANT SELECT, UPDATE ON \`${db}\`.\`cameras\` TO '${txUser}'@'${host}'`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON \`${db}\`.\`recordings\` TO '${txUser}'@'${host}'`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON \`${db}\`.\`recording_chunks\` TO '${txUser}'@'${host}'`,
    `GRANT SELECT, INSERT, UPDATE ON \`${db}\`.\`vmaf_probe_logs\` TO '${txUser}'@'${host}'`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON \`${db}\`.\`recording_activity_windows\` TO '${txUser}'@'${host}'`,
    `GRANT SELECT ON \`${db}\`.\`system_config\` TO '${txUser}'@'${host}'`,

    // vms_ai: cameras/recordings/system_config read, activity_windows upsert, detection_events insert — ZERO access to users
    `GRANT SELECT ON \`${db}\`.\`cameras\` TO '${aiUser}'@'${host}'`,
    `GRANT SELECT ON \`${db}\`.\`recordings\` TO '${aiUser}'@'${host}'`,
    `GRANT SELECT ON \`${db}\`.\`system_config\` TO '${aiUser}'@'${host}'`,
    `GRANT SELECT, INSERT, UPDATE ON \`${db}\`.\`recording_activity_windows\` TO '${aiUser}'@'${host}'`,
    `GRANT SELECT, INSERT ON \`${db}\`.\`ai_detection_events\` TO '${aiUser}'@'${host}'`,
  ];

  let allApplied = true;
  for (const sql of statements) {
    try {
      await pool.query(sql);
    } catch {
      allApplied = false;
    }
  }
  if (allApplied) {
    await pool.query("FLUSH PRIVILEGES").catch(() => {});
  }
  return allApplied;
}
