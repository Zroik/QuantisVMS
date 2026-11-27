# Quantis WSL2 → Windows Mobile Hotspot Camera Networking Fix Plan

**Date:** 2026-11-23  
**Target Host:** Windows 11 24H2 (`10.0.26100.8246`), WSL `3.0.3.0` (Kernel `6.18.54.1-1`), Native Docker Engine `29.9.2` in `Ubuntu-24.04`  
**Target Camera:** Android IP Webcam (`IP Webcam Server 0.4`) on `192.168.137.45:8080`  
**Status:** **PLAN ONLY — No host networking, `.wslconfig`, or database changes applied yet**

---

## 1. Verified Root Cause & Evidence

All facts below were directly measured on this machine before writing this plan:

### 1.1 Network Topology & Failure Mechanism

| Layer | Measured State | Result for `192.168.137.45:8080` |
|---|---|---|
| **Windows Host (VLC)** | `Local Area Connection* 10` (`Microsoft Wi-Fi Direct Virtual Adapter #2`, ifIndex `9`, `192.168.137.1/24`, `Forwarding=Enabled`) | **PASS** — `Test-NetConnection` succeeded (`SourceAddress=192.168.137.1`). Direct L2 communication with phone. |
| **Windows Uplink** | `Ethernet` (`Realtek Gaming 2.5GbE`, ifIndex `13`, `10.252.175.79/24`, `NetworkCategory=Public`) | Outbound internet from WSL2 NAT works (`1.1.1.1:443` TCP OK). |
| **WSL2 VM (`Ubuntu-24.04`)** | `%USERPROFILE%\.wslconfig` explicitly sets `networkingMode=nat`; host switch `vEthernet (WSL (Hyper-V firewall))` (ifIndex `66`, `172.27.224.1/20`, `Forwarding=Disabled`) | **FAIL (Timeout)** — TCP connect from WSL2 to `192.168.137.45:8080` times out. |
| **Docker Containers (`vms-net`)** | Bridge `172.18.0.0/16` inside WSL2; `/etc/docker/daemon.json` uses `"dns": ["10.255.255.254"]` | **FAIL (Timeout)** — `vms-rtsp-proxy` throws `TimeoutError('timed out')`; `vms-transcode-worker` `ffprobe` exits `124`. |

**Why it fails:** In `networkingMode=nat`, WSL2 sits behind an isolated Hyper-V NAT switch (`172.27.224.0/20`) whose host vNIC has `Forwarding=Disabled` and Hyper-V Firewall `DefaultInboundAction=Block`. Windows Mobile Hotspot / Internet Connection Sharing (`SharedAccess` on `192.168.137.0/24`) isolates its own NAT/ICS virtual adapter (`Local Area Connection* 10`), so cross-switch packets between `vEthernet (WSL)` and `192.168.137.0/24` are dropped instead of routed.

### 1.2 Secondary Protocol & Security Checks (Already Verified)

Checking the application layer upfront prevents fixing networking only to hit a hidden second failure:

1. **Quantis SSRF Guard Compatibility (`PASS` for direct IP, `BLOCK` for `host.docker.internal`):**
   - Both [services/media-engine/rtsp-proxy/proxy.py](file:///d:/anothervms/services/media-engine/rtsp-proxy/proxy.py#L42-L125) and [apps/api-server/src/security/outbound-guard.ts](file:///d:/anothervms/apps/api-server/src/security/outbound-guard.ts#L12-L87) **allow** RFC1918 LAN IPs (`192.168.137.45`) and **explicitly block** `localhost`, `127.0.0.0/8`, and `host.docker.internal`.
   - Any workaround using `netsh interface portproxy` via `host.docker.internal` or `127.0.0.1` **will be rejected** by Quantis security guards unless you weaken SSRF protection (which is unacceptable).
2. **RTSP TCP-Interleaved Compatibility (`PASS`):**
   - [services/media-engine/mediamtx.yml](file:///d:/anothervms/services/media-engine/mediamtx.yml#L34-L38) enforces `rtspTransport: tcp` and `rtsp-proxy` rejects UDP `SETUP` with `461 Unsupported Transport`.
   - Direct Windows-host handshake against `rtsp://192.168.137.45:8080/h264_aac.sdp` returned `RTSP/1.0 200 OK` on **all four steps**:
     - `DESCRIBE` → `H264/90000` (`a=control:h264`, High@4.0, `1080x1920`, 30 fps) + `MPEG4-GENERIC/44100/1` (`a=control:aac`, AAC-hbr, `config=1208`).
     - `SETUP .../h264` with `Transport: RTP/AVP/TCP;unicast;interleaved=0-1` → `200 OK`.
     - `SETUP .../aac` with `Transport: RTP/AVP/TCP;unicast;interleaved=2-3` → `200 OK`.
     - `PLAY` → `200 OK` (`Session: ...;timeout=60`).
   - `proxy.py`'s `rewrite_rtsp_request_uri` (lines 480–491) maps `/camN/h264` → `rtsp://192.168.137.45:8080/h264_aac.sdp/h264` and `/camN/aac` → `.../aac`, matching the verified camera URIs exactly.
3. **Host Port Conflict Check (`PASS`):**
   - Checked `Get-NetTCPConnection` on Windows host: only `wslrelay` (PID `14016`) listens on `8080`, `8189`, `8888`, `8889`, and an unrelated local service listens on `6379` (Quantis `vms-redis` does not publish `6379` to the host). No port conflicts exist for mirrored mode.
4. **ONVIF Endpoint Caveat:**
   - `GET http://192.168.137.45:8080/onvif/device_service` timed out from Windows host. ONVIF uses SOAP `POST`, and IP Webcam Android requires enabling ONVIF explicitly in app settings. Treat ONVIF as optional until verified via SOAP `POST`.

---

## 2. Solution Architecture & Option Comparison

| Option | Approach | Pros | Cons / Risks | Verdict |
|---|---|---|---|---|
| **Option A (Primary)** | **WSL2 Mirrored Networking** (`networkingMode=mirrored`, `dnsTunneling=true`, `hostAddressLoopback=true`) | Official Microsoft best practice on Windows 11 24H2 + WSL 3.x. Mirrors Windows adapters (`192.168.137.1`, `10.252.175.79`, future LAN/VPN subnets) directly into WSL2. Zero changes to Quantis code or SSRF guards. Survives hotspot restarts & DHCP lease changes. Supports RTSP, ONVIF SOAP, and WS-Discovery multicast. | Requires brief planned downtime (`docker compose down` + `wsl --shutdown`). Native Docker Engine (`docker-ce`) bridges (`172.18.0.0/16`) must be verified for MTU/masquerade & Hyper-V Firewall return traffic after cutover. | **RECOMMENDED** |
| **Option B (Fallback)** | **Keep `networkingMode=nat` + Scoped Windows Forwarding** (`Set-NetIPInterface -Forwarding Enabled` on `vEthernet (WSL)` + scoped Windows/Hyper-V firewall rule between `172.27.224.0/20` and `192.168.137.0/24`) | Does not alter WSL2 networking mode if mirrored mode triggers an edge case with native Docker Engine or WebRTC ICE. | Fragile: `vEthernet (WSL)` IP subnet (`172.27.224.0/20`) and `Forwarding=Disabled` reset on every reboot/`wsl --shutdown`, requiring an elevated startup script/scheduled task; Windows ICS (`SharedAccess`) can still drop non-ICS cross-interface sessions. | **FALLBACK ONLY** |
| **Option C (Rejected)** | **`netsh interface portproxy` via `host.docker.internal` / `127.0.0.1`** | Works around NAT for one static port. | **Blocked by `rtsp-proxy` & `outbound-guard.ts` SSRF defenses.** Weakening SSRF guards is a security regression. Breaks per-camera DHCP leases and ONVIF `GetStreamUri` addresses. | **REJECTED** |

---

## 3. Stream URL Selection for Quantis

Out of the 4 RTSP URLs provided by IP Webcam:

| URL | Video | Audio | Quantis Compatibility | Recommendation |
|---|---|---|---|---|
| `rtsp://192.168.137.45:8080/h264_aac.sdp` | H.264 | AAC-LC (`44.1kHz`, mono, `config=1208`) | Best for **MP4/MKV recording**, **FFmpeg 9.1 transcode pipeline** (direct audio copy / AAC), and **LL-HLS** (`hlsAlwaysRemux: yes`). WebRTC/WHEP streams H.264 video cleanly (WebRTC drops AAC audio per spec). | **PRIMARY CHOICE** |
| `rtsp://192.168.137.45:8080/h264.sdp` | H.264 | None | Cleanest if audio is not required; zero audio codec mismatch risk across WebRTC, HLS, and recorder. | **CLEAN VIDEO-ONLY ALTERNATIVE** |
| `rtsp://192.168.137.45:8080/h264_opus.sdp` | H.264 | Opus | Plays audio in WebRTC/WHEP, but Opus inside standard MP4/LL-HLS remuxing can cause player/remux quirks depending on browser and recorder container format. | Only if live WebRTC audio is strictly required |
| `rtsp://192.168.137.45:8080/h264_ulaw.sdp` | H.264 | G.711 μ-law | Legacy telephony audio; requires audio transcode to AAC for MP4/HLS playback. | Not recommended |

---

## 4. Step-by-Step Best-Practice Implementation Plan

### Phase 0 — Pre-Flight Safety Gate (Zero Data Loss)

Before restarting WSL2:

1. **Back up `%USERPROFILE%\.wslconfig`:**
   ```powershell
   Copy-Item "$env:USERPROFILE\.wslconfig" "$env:USERPROFILE\.wslconfig.bak-nat-20261123"
   ```
2. **Verify Quantis queue is idle (no active transcode job or DB write):**
   ```powershell
   wsl -d Ubuntu-24.04 -- bash -lc '
     docker ps --format "{{.Names}}\t{{.Status}}"
     docker exec vms-redis sh -c "redis-cli -a \"\$REDIS_PASSWORD\" --no-auth-warning LLEN bull:transcode:active"
   '
   ```
   Require `bull:transcode:active == 0`.
3. **Confirm rollback worker image is still intact:**
   ```powershell
   wsl -d Ubuntu-24.04 -- docker images quantis-worker:rollback-20261122T183919Z
   ```
4. **Gracefully stop Quantis containers (NEVER `wsl --shutdown` on a live MySQL/Redis stack):**
   ```powershell
   wsl -d Ubuntu-24.04 -- bash -lc 'cd /mnt/d/anothervms && docker compose stop'
   ```
   Verify all 9 containers are cleanly stopped before shutting down WSL.

---

### Phase 1 — Enable WSL2 Mirrored Networking Safely

Update `%USERPROFILE%\.wslconfig` while preserving every existing tuning directive (`instanceIdleTimeout`, `vmIdleTimeout`, `processors`, `memory`, `autoMemoryReclaim`, `sparseVhd`) and **keeping Hyper-V Firewall enabled** (do NOT blindly set `firewall=false`):

```ini
[general]
instanceIdleTimeout=-1

[wsl2]
vmIdleTimeout=-1
processors=8
memory=12GB
networkingMode=mirrored
dnsTunneling=true
autoProxy=true
hostAddressLoopback=true

[experimental]
autoMemoryReclaim=dropcache
sparseVhd=true
```

Apply and restart WSL2 + Docker + Quantis:

```powershell
wsl --shutdown
Start-Sleep -Seconds 3
wsl -d Ubuntu-24.04 -- bash -lc 'sudo systemctl is-active docker || sudo systemctl start docker; cd /mnt/d/anothervms && docker compose up -d'
```

*(Note: `docker compose up -d` starts the exact existing images without rebuilding, keeping `vms-transcode-worker` on `sha256:a4fbc14b7cca` FFmpeg 9.1.)*

---

### Phase 2 — Network & Docker Bridge Verification Gate

Run all 4 probes from WSL2 and inside Quantis containers:

```powershell
wsl -d Ubuntu-24.04 -- bash -lc '
echo "=== 1. WSL MIRRORED INTERFACES & ROUTES ==="
ip -4 addr show | grep -E "^[0-9]+:|inet "
ip route show | grep -E "192\.168\.137|default"

echo "=== 2. WSL HOST TCP TO CAMERA & INTERNET ==="
timeout 3 bash -c "</dev/tcp/192.168.137.45/8080" && echo "WSL_CAM_TCP_OK" || echo "WSL_CAM_TCP_FAIL"
timeout 3 bash -c "</dev/tcp/1.1.1.1/443" && echo "WSL_INTERNET_TCP_OK" || echo "WSL_INTERNET_TCP_FAIL"

echo "=== 3. CONTAINER (vms-rtsp-proxy) TCP TO CAMERA ==="
docker exec vms-rtsp-proxy python3 -c "import socket; s=socket.create_connection((\"192.168.137.45\",8080),4); print(\"PROXY_TCP_OK\"); s.close()"

echo "=== 4. CONTAINER (vms-transcode-worker) FFPROBE RTSP TCP ==="
docker exec vms-transcode-worker timeout 8 ffprobe -v error -rtsp_transport tcp -show_entries stream=codec_name,width,height,r_frame_rate,sample_rate -of compact rtsp://192.168.137.45:8080/h264_aac.sdp
'
```

**Gate 2 Acceptance Criteria:**
- `192.168.137.1/24` appears in WSL `ip -4 addr`.
- `WSL_CAM_TCP_OK` and `WSL_INTERNET_TCP_OK`.
- `PROXY_TCP_OK` from inside `vms-rtsp-proxy` (proving Docker bridge `172.18.0.0/16` NAT/MASQUERADE works over the mirrored adapter).
- `ffprobe` returns `h264` + `aac` stream metadata with exit code `0`.

#### Gate 2 Troubleshooting Branches (If Any Probe Fails)

Execute **only** the branch matching the exact failure symptom:

1. **`WSL_CAM_TCP_OK` passes, but `PROXY_TCP_OK` fails (Docker bridge NAT / MTU / Firewall issue):**
   - **Check 1 (IP forwarding & iptables masquerade inside WSL):**
     ```bash
     sysctl net.ipv4.ip_forward
     sudo iptables -t nat -L POSTROUTING -n -v
     ```
     Ensure `net.ipv4.ip_forward = 1` and Docker's `MASQUERADE` rule exists for `172.18.0.0/16`.
   - **Check 2 (MTU mismatch on Docker bridge under mirrored mode):**
     If TCP SYN connects but RTSP `DESCRIBE`/RTP hangs, compare host hotspot MTU (`ip link show`) with `docker0`/`vms-net` and set `"mtu": 1400` in `/etc/docker/daemon.json`, then `sudo systemctl restart docker`.
   - **Check 3 (Scoped Hyper-V / Windows Firewall rule — NOT global `firewall=false`):**
     If Windows Defender Firewall drops return packets on the hotspot adapter, add a **scoped** rule allowing outbound/established TCP to `192.168.137.0/24` port `8080` on the WSL VM Creator ID `{40E0373F-C9C7-4D9C-95F6-E46F25977997}` instead of disabling Hyper-V firewall globally.

2. **`WSL_CAM_TCP_FAIL` even in mirrored mode (Windows Wi-Fi Direct Virtual Adapter not mirrored into WSL):**
   - Some Windows 11 builds mark `Microsoft Wi-Fi Direct Virtual Adapter #2` (Mobile Hotspot) as a non-mirrored ICS virtual adapter.
   - **Verify:** If `192.168.137.1` does NOT appear in `ip -4 addr` inside WSL, proceed to **Option B Fallback** (Section 5) or connect the phone + PC to the same router/hotspot LAN so the phone is on a standard mirrored Wi-Fi/Ethernet subnet.

---

### Phase 3 — Zero-Regression Check on Existing Quantis Services

Before adding the camera, verify mirrored mode did not regress any Quantis service:

```powershell
# 1. All 9 containers healthy + FFmpeg 9.1 worker image preserved
wsl -d Ubuntu-24.04 -- bash -lc '
  docker ps --format "{{.Names}}\t{{.Status}}"
  docker inspect --format "{{.Image}}" vms-transcode-worker
  docker exec vms-api-server curl -sf http://127.0.0.1:3000/readyz && echo " API_READY"
'

# 2. Windows-host browser access to Dashboard, MediaMTX HLS, and MediaMTX WHEP
curl.exe -sS -o NUL -w "WEB_8080=%{http_code}\n" http://localhost:8080/
curl.exe -sS -o NUL -w "HLS_8888=%{http_code}\n" http://127.0.0.1:8888/
curl.exe -sS -o NUL -w "WHEP_8889=%{http_code}\n" http://127.0.0.1:8889/
```

**Gate 3 Acceptance Criteria:**
- All 9 containers `healthy`.
- `vms-transcode-worker` image remains `sha256:a4fbc14b7ccac3b3e0bc30ec451a01dab8d4adff6d31ebb81f80b5e5c3721aab`.
- `WEB_8080=200` reachable from Windows host (`http://localhost:8080`).
- `scripts/host-ram-publisher.mjs` continues updating `data/host_ram.json` normally.
- Container DNS resolution (`10.255.255.254`) still resolves external domains inside containers.

---

### Phase 4 — Add the IP Webcam Camera to Quantis

1. **Optional ONVIF SOAP Check (before setting `onvif_xaddr`):**
   Test `POST http://192.168.137.45:8080/onvif/device_service` with a minimal SOAP `GetSystemDateAndTime` envelope from inside `vms-api-server`.
   - Only populate `onvif_xaddr` if it returns HTTP `200` SOAP XML; otherwise leave `onvif_xaddr: null` so camera provisioning does not fail or spam ONVIF timeouts.

2. **Provision via Quantis API (`POST /api/cameras`) or Web Dashboard (`Configuration → Cameras & ONVIF`):**
   - **Name:** `IP Webcam (Hotspot)` (or user-preferred name)
   - **RTSP URL:** `rtsp://192.168.137.45:8080/h264_aac.sdp`
   - **Enabled:** `true`
   - **Split Count:** `1`
   - **Preferred Encoder:** `av1_nvenc` (matches existing cameras `cam73`/`cam74`)
   - **Target VMAF / P25:** `null` / `null` (inherits global defaults `85` / `81`)

   Using the official `POST /api/cameras` path (never raw SQL `INSERT`) guarantees:
   - AES-256-GCM encryption of `rtsp_url_enc` in MySQL and `enc:v1:...` in Redis.
   - Outbound SSRF validation via `assertSafeOutboundUrl`.
   - Automatic MediaMTX path sync (`cam<id>` → `rtsp://rtsp-proxy:8555/cam<id>` with `rtspTransport: tcp`).
   - Automatic Redis `cameras:changed` pub/sub broadcast to `vms-recorder` and `vms-ai-vision-worker`.

---

### Phase 5 — End-to-End Streaming, Recording & Canary Verification

Verify every hop of the pipeline for the new `cam<id>`:

1. **RTSP Proxy & MediaMTX:**
   - `docker logs --tail 50 vms-rtsp-proxy` shows clean TCP connection to `192.168.137.45:8080` with **zero** `timed out` or `461` errors.
   - `docker logs --tail 50 vms-mediamtx` shows `[path cam<id>] [RTSP source] ready: 2 tracks (H264, MPEG-4 Audio)`.
2. **Live View (Web Dashboard):**
   - Open `http://localhost:8080` → Live Matrix displays live video from `cam<id>` via WHEP (WebRTC) or LL-HLS fallback.
3. **Recorder & Storage:**
   - `docker logs --tail 50 vms-recorder` shows active recording segment started for `cam<id>`.
   - MySQL `recordings` table creates a `RECORDING` row for `camera_id = <id>` and writes non-zero `.mp4`/`.mkv` bytes to `/data/raw/`.
4. **Bonus — FFmpeg 9.1 Live Canary (`5B`):**
   - Once the first segment rolls over to `RAW` and becomes eligible, `vms-transcode-worker` (running FFmpeg 9.1 with `DELETE_RAW_AFTER_VERIFY=false` and `autoDeleteRaw=false`) will process real live footage from `cam<id>`, allowing us to verify first-attempt `libvmaf_cuda` and `-xerror` decode integrity in production.

---

## 5. Option B Fallback (Only If Mirrored Mode Does Not Mirror the Hotspot Adapter or Regresses Docker/WebRTC)

If Gate 2 shows `192.168.137.1` is not mirrored into WSL2 (or if Gate 3 detects a Docker/WebRTC regression under mirrored mode):

1. **Revert `.wslconfig` to `networkingMode=nat`** (see Section 6).
2. **Recommended clean alternative:** Connect the phone and PC to the same physical Wi-Fi/LAN router instead of Windows Mobile Hotspot (ICS), so the phone gets an IP on the standard LAN subnet reachable directly through WSL2 NAT.
3. **If Windows Mobile Hotspot (`192.168.137.0/24`) must be used under NAT:**
   Run in an **elevated PowerShell** (note: must be re-applied after reboot/`wsl --shutdown` via a Task Scheduler logon trigger):
   ```powershell
   # Enable forwarding on the WSL virtual adapter (Local Area Connection* 10 already has Forwarding=Enabled)
   Get-NetIPInterface -AddressFamily IPv4 |
     Where-Object { $_.InterfaceAlias -like "*WSL*" } |
     Set-NetIPInterface -Forwarding Enabled

   # Add a narrowly scoped Windows Firewall rule allowing WSL subnet -> Hotspot camera TCP 8080
   New-NetFirewallRule `
     -DisplayName "Quantis WSL2 to Hotspot Camera (TCP 8080)" `
     -Direction Inbound `
     -InterfaceAlias "vEthernet (WSL (Hyper-V firewall))" `
     -RemoteAddress 172.27.224.0/20 `
     -LocalAddress 192.168.137.0/24 `
     -Protocol TCP `
     -LocalPort 8080 `
     -Action Allow
   ```
   *(Verify with `PROXY_TCP_OK` before proceeding; if Windows ICS `SharedAccess` still drops packets across vSwitches under NAT, moving the phone off Windows Mobile Hotspot onto the normal LAN is the only completely reliable non-mirrored fix.)*

---

## 6. Deterministic 60-Second Rollback Plan

If mirrored mode causes any issue with Quantis containers, WebRTC ICE, or Windows host networking:

```powershell
# 1. Gracefully stop Quantis
wsl -d Ubuntu-24.04 -- bash -lc 'cd /mnt/d/anothervms && docker compose stop'

# 2. Restore original .wslconfig (networkingMode=nat)
Copy-Item "$env:USERPROFILE\.wslconfig.bak-nat-20261123" "$env:USERPROFILE\.wslconfig" -Force

# 3. Restart WSL2 and bring Quantis back up
wsl --shutdown
Start-Sleep -Seconds 3
wsl -d Ubuntu-24.04 -- bash -lc 'sudo systemctl is-active docker || sudo systemctl start docker; cd /mnt/d/anothervms && docker compose up -d'

# 4. Verify all 9 containers healthy
wsl -d Ubuntu-24.04 -- docker ps --format "{{.Names}}\t{{.Status}}"
```

Rollback leaves MySQL, Redis, `/data`, and the FFmpeg 9.1 `vms-transcode-worker` image completely untouched.
