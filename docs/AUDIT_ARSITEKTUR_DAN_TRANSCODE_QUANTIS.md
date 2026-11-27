# Audit arsitektur dan kinerja transcode Quantis VMS

**What this repo does:** Quantis merekam kamera IP, menyajikan live view dan playback, serta memakai deteksi objek untuk mengarahkan kompresi rekaman. Worker terpisah mencari tingkat kompresi, membuat AV1 atau HEVC, dan memverifikasi kualitas serta integritas sebelum memublikasikan hasil. Asumsi beban audit adalah satu appliance Windows/WSL2 untuk beberapa kamera LAN, dengan 8 vCPU, satu RTX 4060 Laptop GPU, dan satu slot transcode seperti di lingkungan yang diperiksa.

**Tanggal audit:** 27 November 2026 WIB. Working tree berbasis `0b4ff3a` sudah berisi banyak perubahan lokal. Audit membaca working tree tersebut, mencocokkan bagian relevan dengan JavaScript yang benar-benar berjalan dalam container, dan membandingkannya dengan checkpoint historis. Pengamatan produksi dilakukan melalui log dan pembacaan MySQL/Redis. Auditor tidak mengubah aplikasi, konfigurasi, antrean, container, atau rekaman.

## Ringkasan

- **Video 30 detik bisa memakai 37–66 detik waktu worker.** Pada lima job yang memakai cache CQ, encode final rata-rata **3,70 detik**, sementara staging sampel dan penilaian VMAF rata-rata **30,00 detik**, atau **75,6%** dari waktu worker. Dua job yang masing-masing menjalankan empat probe CQ menghabiskan **64,44 dan 65,87 detik** dari aktif sampai selesai.
- **Antrean dapat menambah lebih dari satu hari.** Ketujuh job sukses masih memiliki event `added` dan `active` di Redis; lima di antaranya (`#5140`, `#5142`, `#5144`, `#5146`, `#5138`) berjarak `24:20:43–24:25:24` (**24 jam 21 menit sampai 24 jam 25 menit**). Snapshot memperlihatkan 684 baris `QUEUED` di MySQL, 682 job berprioritas dan satu aktif di Redis pada pembacaan berikutnya. Kedua sistem dibaca pada waktu berbeda.
- **Pada video panjang, biaya terbesar bergeser.** Rekaman historis #2399 sepanjang 57 menit 17 detik mempunyai **20 menit 32 detik** waktu tahap tercatat. Scan timeline sumber mengambil **5 menit 38 detik**, encode final **5 menit 13 detik**, dan staging pasangan **4 menit 28 detik**. Angka historis ini berasal dari image dan beban yang berbeda.
- **Encode sudah memakai akselerasi yang masuk akal.** Alur video final NVIDIA memakai decoder hardware, filter CUDA, dan encoder hardware. Latensi tinggi berasal dari keseluruhan kontrak verifikasi, pekerjaan berulang di sekitarnya, dan pengemasan 30 detik yang memperbanyak jumlah job. Prioritas pertama adalah mengurangi kerja tetap per menit footage, memperbaiki recovery serta publikasi, dan mempertahankan pemeriksaan integritas.

## 1. Arsitektur dan tanggung jawab

```mermaid
flowchart LR
    Cam[Kamera IP] -->|RTSP atau RTSPS| Proxy[RTSP proxy]
    Proxy --> Media[MediaMTX]
    Media -->|WHEP atau HLS| Web[Nginx dan Vue]
    Media -->|RTSP| Rec[Recorder FFmpeg]
    Media -->|RTSP| AI[AI Vision Python]
    Rec -->|MP4 sumber| FS[(Data volume)]
    Rec -->|RECORDING dan RAW| DB[(MySQL)]
    AI -->|Aktivitas dan event| DB
    AI -->|Deteksi live dan telemetri| Redis[(Redis)]
    API[Express dan Socket.IO] -->|Provisioning| Media
    Web <-->|REST dan Socket.IO| API
    API <-->|Metadata dan konfigurasi| DB
    API <-->|Event dan job admin| Redis
    DB <-->|Seleksi, state, dan skor| Worker[Scheduler dan worker transcode]
    Worker <-->|BullMQ dan progress| Redis
    Worker <-->|RAW dan MP4 final| FS
    Worker <-->|Salinan dan file sementara| Scratch[(Scratch lokal)]
    FS -->|Playback dan download| API
```

| Komponen | Teknologi dan batas tanggung jawab | Titik masuk |
| --- | --- | --- |
| Dashboard | Vue 3, Vite, Pinia, Socket.IO, dan hls.js. Menampilkan live view, playback, monitor hardware, proses, dan konfigurasi. Nginx menyajikan SPA dan meneruskan permintaan API, socket, HLS, serta WebRTC. | [Router](../apps/web-dashboard/src/router/index.ts) · [Nginx](../apps/web-dashboard/nginx.conf) · [Processing Monitor](../apps/web-dashboard/src/views/ProcessingMonitorView.vue) |
| API | Node/Express dan Zod. Menangani autentikasi, hak admin/viewer, kamera/ONVIF, konfigurasi dan audit, event, media ticket, playback dengan byte range, serta requeue admin. Bootstrap menjalankan migrasi dan merekonsiliasi proyeksi kamera. | [Bootstrap](../apps/api-server/src/index.ts) · [Routes](../apps/api-server/src/app.ts) · [Provisioning](../apps/api-server/src/cameras/provisioning.service.ts) |
| RTSP proxy dan MediaMTX | Proxy Python menangani autentikasi upstream kamera dan relay. MediaMTX menyuplai stream yang sama ke recorder, AI, dan pengguna live. API memproyeksikan kamera ke MediaMTX dan menyediakan webhook autentikasi. | [Proxy](../services/media-engine/rtsp-proxy/proxy.py) · [MediaMTX](../services/media-engine/mediamtx.yml) · [Webhook](../apps/api-server/src/routes/internal.ts) |
| Recorder | Node menjaga subprocess FFmpeg per kamera root. `-c copy` memindahkan paket kamera ke fragmented MP4 serta membagi file berdasarkan waktu/keyframe. Masih ada biaya demux, mux, I/O, dan probe finalisasi. | [Bootstrap](../services/media-engine/recorder/src/main.ts) · [Supervisor](../services/media-engine/recorder/src/supervisor.ts#L318) · [Finalisasi](../services/media-engine/recorder/src/recorder.ts#L241) |
| AI Vision | Python/PyAV membaca frame, lalu Ultralytics menjalankan deteksi dengan model YOLO26n pada working tree. Worker mendukung TensorRT, filter kelas per kamera, kotak live melalui Redis, serta event dan indeks aktivitas melalui MySQL. Transcode membaca indeks yang sudah ditulis. | [Model dan bootstrap](../services/ai-vision-worker/src/main.py#L216) · [Detector](../services/ai-vision-worker/src/detector.py#L96) · [Worker](../services/ai-vision-worker/src/worker.py) |
| Scheduler dan transcode | Entry point Node terpisah dari HTTP API. Scheduler memilih pekerjaan, mengecek kapasitas disk, mengatur prioritas, mengonsolidasikan RAW, dan merekonsiliasi job lama. BullMQ menjalankan tahap media via subprocess FFmpeg/ffprobe. | [Bootstrap](../apps/api-server/src/worker.ts#L49) · [Scheduler](../apps/api-server/src/transcode/worker.ts#L409) · [Pipeline](../apps/api-server/src/transcode/pipeline.ts#L409) |
| MySQL | Sumber status rekaman, konfigurasi, aktivitas, chunk, dan log probe. Akun layanan dipisahkan. State machine memakai transaksi dan `SELECT … FOR UPDATE` untuk memvalidasi perubahan status. | [Schema](../apps/api-server/src/db/migrations/001_initial_schema.up.sql) · [Akun DB](../deploy/mysql-init/00-least-privilege.sh) · [Transisi](../apps/api-server/src/db/transitions.ts#L24) |
| Redis | Broker BullMQ, pub/sub, cache status, heartbeat, dan data sesi/proyeksi. SQL menyimpan status domain, sementara Redis menjawab apakah job memang ada dan sedang dijalankan. Gangguan di antara kedua penulisan memerlukan rekonsiliasi. | [Enqueue](../apps/api-server/src/transcode/enqueue.ts#L47) · [Socket gateway](../apps/api-server/src/sockets/gateway.ts#L323) |
| Storage | `/data/raw` menyimpan rekaman kamera, `/data/compressed` menyimpan MP4 arsip. Named volume `/scratch` menyimpan salinan dan perantara. Compose juga mendefinisikan volume MySQL dan Redis. | [Compose](../docker-compose.yml#L202) |

### Build, deployment, dan jalur kontrol

Monorepo pnpm memuat API, dashboard, dan recorder. AI Vision punya `pyproject.toml` dan `uv.lock` sendiri. RTSP proxy dibangun dari paket Python terpisah. Compose produksi menjalankan sembilan layanan utama. Target Docker worker membangun FFmpeg dan libvmaf dengan CUDA dan codec header NVIDIA, lalu membawa binary serta build TypeScript ke image runtime. Dashboard memakai hasil build Vite di Nginx. Compose dev dan GitHub Actions menyediakan jalur tes lokal serta integrasi MySQL/Redis. Skrip `verify-gpu` pada paket API sendiri hanya mencetak pesan, sehingga output skrip itu tidak membuktikan kesiapan GPU. [Workspace](../pnpm-workspace.yaml) · [AI dependencies](../services/ai-vision-worker/pyproject.toml) · [Worker Dockerfile](../apps/api-server/Dockerfile.worker) · [CI](../.github/workflows/ci.yml) · [Skrip API](../apps/api-server/package.json#L14)

Saat kamera diaktifkan, API menyimpan konfigurasi serta kredensial terenkripsi, memproyeksikan pengaturan ke Redis/MediaMTX, dan menerbitkan event perubahan. Recorder dan AI mengambil stream MediaMTX. Kamera turunan dapat mewakili potongan sensor pada tampilan atau deteksi, sementara perekaman dikelola melalui kamera root. Login dan RBAC mengatur permintaan API. Ticket media untuk playback/download dan ticket stream untuk MediaMTX memiliki tujuan masing-masing. Payload deteksi live masuk room kamera, sedangkan status proses dan telemetri masuk jalur sistem. [Provisioning](../apps/api-server/src/cameras/provisioning.service.ts) · [Media tickets](../apps/api-server/src/auth/media-ticket.ts) · [Recorder bootstrap](../services/media-engine/recorder/src/main.ts#L320) · [Socket gateway](../apps/api-server/src/sockets/gateway.ts#L323)

### Konfigurasi aktual saat audit

| Item | Nilai yang teramati | Pengaruh |
| --- | --- | --- |
| Worker | Image `sha256:95b776bf06e7b20c8148e26e70eb489bebf9f7ab2b1747845d70d1ba525076fb`, FFmpeg 9.1, satu slot, jeda scheduler 5 detik | Semua job CPU/GPU melewati satu slot. Jeda scheduler dihitung sesudah tick sebelumnya selesai. |
| Hardware | 8 vCPU di container, RTX 4060 Laptop 8 GiB, driver 617.14 | AI Vision dan Frigate juga berjalan. Satu sampel `nvidia-smi` memperlihatkan GPU 12%, encoder 12%, decoder 5%. Angka sesaat ini tidak menentukan utilisasi fase atau kapasitas mesin. |
| Volume | `/data` dari `/mnt/d/anothervms/data` bertipe 9p. `/scratch` adalah ext4 | Log produksi mengonfirmasi penyalinan RAW ke scratch. MP4 kandidat/final ditulis ke volume `/data`. |
| Recording | SQL `segmentDurationMin=60`, `clockAligned=true`, `autoConsolidateHourly=true` | Backlog memuat banyak file 30 detik yang sudah dibentuk sebelumnya. Preferensi recorder saat audit tidak mengubah ukuran file lama. Tiga kamera root aktif di konfigurasi dan terdaftar pada recorder. |
| Probe dan encode | `PROBE_INTERVAL_SEC=30`, `PROBE_SAMPLE_SEC=10`, `ACTIVITY_WINDOW_SEC=20`. Sistem memakai `av1_nvenc`, `p7`, `p010le`, VMAF CUDA, ambang 85/81 | Interval 30 detik adalah batas target chunk transcode untuk input yang sudah ada, terpisah dari segmentasi recorder. Kamera 74 memakai AV1 dan ambang yang sama. |
| Jadwal dan retensi | Jeda kompresi 1 jam, watermark 85% / 95%, `autoDeleteRaw=false` | Jeda dihitung sejak waktu mulai rekaman. Pada snapshot, arsip selesai dibuat tetapi kebijakan tidak meminta RAW dihapus. |

Nilai aktif berasal dari field terpilih pada environment worker, `system_config`, bootstrap log, `docker inspect`, `findmnt`, serta `nvidia-smi`. Compiled `dist` di container memuat staging RAW, 6 thread timeline untuk staged source, FFV1 4 thread, staging pasangan melalui `Promise.all`, dan full decode 2 thread. Ini mengonfirmasi bahwa catatan checkpoint lama tentang image yang belum di-deploy sudah tertinggal dari snapshot ini. Kesamaan seluruh image dengan working tree tidak diuji dengan build ulang. [Pemilihan konfigurasi](../apps/api-server/src/worker.ts#L49) · [Jalur staging](../apps/api-server/src/transcode/pipeline.ts#L723)

## 2. Workflow dari kamera hingga selesai

### 2.1 Capture, finalisasi, dan indeks AI

1. Supervisor membuka stream MediaMTX dan FFmpeg menulis MP4 terfragmentasi. Rotasi normal bergantung pada durasi konfigurasi dan keyframe. Saat file muncul, recorder mencatat `RECORDING`. Ketika file berikutnya muncul atau subprocess berhenti, pekerjaan file diserialkan dan segmen sebelumnya difinalisasi.
2. Recorder melakukan `ffprobe` untuk menyimpan durasi, dimensi, fps, codec, ukuran, dan waktu akhir. Probe punya jalur hitung paket ketika metadata durasi kurang. Sumber layak menjadi `RAW`. Segmen kosong atau tidak terbaca bisa berakhir `SKIPPED`. Reconciler menangani baris `RECORDING` yang tertinggal akibat crash.
3. Secara paralel, AI membaca stream live melalui PyAV. Deteksi dikaitkan dengan rekaman aktif, dikirim ke Redis untuk overlay, dan diringkas dalam jendela aktivitas sekitar 20 detik. Objek seperti orang dan kendaraan mendapat bobot berbeda. Kekurangan atau keterlambatan indeks mengubah cabang sampling ketika transcode mulai.

[Supervisor](../services/media-engine/recorder/src/supervisor.ts#L241) · [Probe recorder](../services/media-engine/recorder/src/probe.ts#L38) · [Finalisasi](../services/media-engine/recorder/src/recorder.ts#L241) · [Reconciler](../services/media-engine/recorder/src/reconciler.ts) · [Activity indexer](../services/ai-vision-worker/src/activity_indexer.py#L73)

### 2.2 Penjadwalan dan antrean

1. Scheduler menulis heartbeat, membaca kebijakan, menjalankan pemeriksaan disk, dan jika diizinkan membersihkan RAW terverifikasi setelah masa tunggu serta scratch lama. Pada watermark tinggi, jalur pressure dapat mengantrekan RAW lebih awal. Pada watermark kritis, worker menunda pekerjaan yang membutuhkan ruang scratch.
2. Konsolidasi per jam, bila aktif, memilih minimal dua fragmen `RAW` dalam jam UTC lampau. Proses ini melakukan concat stream copy, cek durasi dan decode dekat ekor, lalu memindah kandidat ke filesystem tujuan dan menulis perubahan DB dengan jurnal crash recovery. Baris pertama menjadi rekaman gabungan. Event, window aktivitas, dan log terkait dipindah atau dihitung ulang offsetnya. Baris serta file segmen yang digantikan dibersihkan setelah commit terkonfirmasi. Fragmen yang sudah `QUEUED` berada di luar selector.
3. Scheduler mengambil hingga 50 RAW yang umur dari `started_at` sudah melewati delay. Rumus prioritas memberi bobot pada usia, ukuran, dan skor aktivitas. Job kecil dan sepi lebih cepat diprioritaskan jika usia setara. Urutan numerik kecil lebih dahulu. Prioritas job yang masih menunggu dihitung kembali saat tick.
4. `enqueueRecording` mengubah status MySQL ke `QUEUED`, menambahkan job `rec-<id>` ke Redis, dan mencoba mengembalikan status saat penambahan gagal. Worker membaca DB lagi sebelum memproses. Job selesai dihapus dari daftar BullMQ, sementara job gagal dipertahankan. Stream event Redis masih dapat menyimpan waktu transisinya sampai entry lama terpotong.

[Scheduler](../apps/api-server/src/transcode/worker.ts#L409) · [Watermark](../apps/api-server/src/transcode/watermark.ts) · [Konsolidator](../apps/api-server/src/transcode/consolidator.ts#L464) · [Prioritas](../apps/api-server/src/transcode/priority.ts#L18) · [Enqueue](../apps/api-server/src/transcode/enqueue.ts#L47)

### 2.3 PROBING mencakup kerja sebelum pencarian CQ

1. Pipeline membaca rekaman, kebijakan kamera, konfigurasi sistem, ukuran RAW, dan kesehatan mount. Encoder kamera punya prioritas atas encoder sistem. Target mean/P25 dapat mengikuti override kamera. Worker memeriksa ruang untuk data dan scratch, lalu mengubah status ke `PROBING`, membuat `rec_<id>`, dan mengambil window aktivitas.
2. Pada RAW 9p dan scratch lokal, jalur default menyalin sumber ke `source_input.mp4`, membandingkan ukuran, lalu menghitung SHA-256 sumber dan tujuan lewat pembacaan independen. Batas salinan default 20 GiB, reserve maksimum antara 2 GiB dan 25% ukuran RAW, serta projection watermark. Mode reaktif terlebih dahulu mencoba sumber asli dan baru menyalin saat probe/timeline gagal. Setelah staging sukses, tahap yang perlu RAW memakai salinan ini.
3. `probeMedia` mengambil metadata dan menjalankan `-count_packets`. Ini dapat membaca file untuk menghitung paket. Berikutnya, `probeVideoTimeline` memakai software decode dengan `-show_frames` dan `-count_packets`, default 6 thread untuk input yang sudah disalin dan 2 untuk input lain. Worker membangun daftar timestamp presentasi (PTS), keyframe, serta satuan waktunya. PTS menunjukkan waktu frame ditampilkan. Sumber VFR punya jarak antarframe yang bisa berbeda. Paket awal juga bisa tidak menghasilkan frame tampilan. Worker memeriksa stderr, jumlah frame/paket, dan cakupan durasi sebelum melanjutkan.
4. Chunk internal membagi timeline, dengan batas produksi default 12. Kalau target interval menghasilkan terlalu banyak chunk, interval dinaikkan. Ekor di bawah 2 detik diserap ke chunk sebelumnya. Dengan input 30,4 detik dan target 30 detik, hasil normalnya satu chunk. Dengan input 3.436,8 detik, target 30 detik, dan cap 12, interval efektif sekitar 287 detik. Untuk setiap chunk dan sampel, pipeline memakai rentang PTS setengah terbuka `[start, end)` dan pencarian biner untuk indeks frame.
5. Jika smart sampling aktif, cakupan window minimal 90% membuka pemilihan aktivitas tertinggi, dengan tie ke window paling awal. Area tercakup tanpa aktivitas memakai CQ cache kamera yang masih berlaku maksimal tujuh hari, jika ada. Tanpa cache dipilih titik tengah dan dicari CQ. Cakupan AI rendah memilih `blind_fallback` di tengah. Smart sampling yang dimatikan juga memilih midpoint, dengan mode `blind_mid`.

[Pipeline dan staging](../apps/api-server/src/transcode/pipeline.ts#L71) · [Pembagian chunk](../apps/api-server/src/transcode/pipeline.ts#L316) · [Scan sumber](../apps/api-server/src/transcode/pipeline.ts#L767) · [Seleksi window](../apps/api-server/src/transcode/window-selection.ts#L55) · [Probe media](../apps/api-server/src/transcode/media-runner.ts#L470) · [Dokumentasi ffprobe](https://ffmpeg.org/ffprobe.html)

### 2.4 Pencarian CQ dan VMAF

CQ mengatur trade-off kualitas dan ukuran. Pada jalur yang dipakai di sini angka CQ lebih tinggi mengejar kompresi lebih agresif. CRF adalah kontrol sejenis untuk opsi software encoder. Satu langkah pencarian menguji apakah **mean** dan **P25** memenuhi ambang. P25 adalah persentil ke-25 skor frame sampel. Ia membantu memeriksa sisi bawah distribusi kualitas yang bisa tertutup oleh mean.

1. Worker membuat baris chunk dan mengekstrak sampel referensi lossless `reference.nut`. FFmpeg seek ke keyframe yang lebih awal, decode, memangkas PTS, mengodekan FFV1, menulis container NUT, membaca timeline file baru, lalu menguji jumlah, cadence, dan asal timestamp. Untuk seek yang gagal, worker bisa mencoba preroll lebih panjang atau mulai dari awal pada window dekat awal file.
2. Pencarian biner menguji CQ 18–48 secara default, menggunakan cache sebagai hint bila tersedia dan memo per pencarian. Kandidat 8-bit tanpa audio diencode dari referensi FFV1. Pada NVENC, FFV1 didekode di CPU lalu frame diunggah ke GPU. Timeline paket kandidat dibandingkan dengan referensi sebelum scoring.
3. Runner memberi kedua input jam ordinal yang sama setelah cadence diperiksa. Kandidat di input 0 dan referensi di input 1. Pada jalur CUDA, FFmpeg mendekode dan memasukkan kedua input ke format `yuv420p` sebelum `hwupload_cuda`, lalu menghitung `libvmaf_cuda`. Untuk resolusi di atas 1080p, filter menurunkan ukuran untuk model skor yang dipakai. Jalur CPU default memakai subsample 2 dan `n_threads=16` jika environment tidak mengatur lain. Runner memeriksa jumlah dan indeks skor, lalu membaca mean, P25, min, dan harmonic mean dari hasil JSON.
4. Kandidat sementara dihapus setelah setiap iterasi. Hasil probe masuk `vmaf_probe_logs` dan Redis. Pada cache hit, ekstraksi sampel probe, encode kandidat, serta scoring bisection dilewati. Referensi probe dihapus setelah pencarian selesai. Semua kebutuhan CQ chunk selesai sebelum encode final dimulai.

[CQ search](../apps/api-server/src/cq-search/index.ts#L36) · [Probe dalam pipeline](../apps/api-server/src/transcode/pipeline.ts#L898) · [Staging FFV1](../apps/api-server/src/transcode/media-runner.ts#L621) · [Graf dan fallback VMAF](../apps/api-server/src/vmaf/runner.ts#L171) · [Netflix VMAF](https://github.com/Netflix/vmaf/blob/master/resource/doc/ffmpeg.md)

### 2.5 ENCODING dan concat

1. Worker beralih ke `ENCODING` dan mengodekan tiap chunk secara serial. Jalur AV1 pada deployment ini memakai NVDEC, `scale_cuda`/format 10-bit, lalu NVENC dengan preset `p7`, VBR berbasis CQ, `tune=hq`, spatial AQ, dan GOP maksimum 120 frame. Seek/preroll dan trim berbasis PTS menjaga urutan asli, sedangkan `-fps_mode passthrough` menjaga cadence VFR. CPU masih menangani demux, mux, proses, audio, dan I/O. Encoder software tersedia melalui pilihan kebijakan. Kegagalan NVENC pada encode final tidak otomatis memilih CPU encoder.
2. Jika sumber tanpa audio, output tidak membawa audio. Pada single chunk dengan origin nol dan tanpa ekor kosong, audio dapat disalin. Pada jalur lain, audio dipangkas pada batas chunk dan dikodekan AAC 128 kbps untuk menjaga sambungan.
3. Worker menulis daftar file dan melakukan concat demuxer `-c copy` dengan `+faststart` ke file `.mp4.partial` pada direktori tujuan. Nama sementara ini dipakai bahkan untuk satu chunk. Stream copy menghindari encode video kedua. `faststart` menata indeks MP4 agar playback dapat mulai sebelum seluruh file diunduh.

[Encoder args](../apps/api-server/src/transcode/media-runner.ts#L245) · [Final chunk](../apps/api-server/src/transcode/media-runner.ts#L904) · [Concat](../apps/api-server/src/transcode/media-runner.ts#L949) · [FFmpeg](https://ffmpeg.org/ffmpeg.html) · [NVIDIA Video Codec SDK](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.0/nvenc-application-note/index.html)

### 2.6 VERIFYING hingga COMPLETED

| Langkah | Apa yang dipastikan |
| --- | --- |
| Probe kandidat dan cek murah | Container terbaca, durasi positif, selisih durasi maksimal `max(1 detik, 0,5% × durasi)`, output lebih kecil dari RAW, dan selisih hitungan metadata bila tersedia maksimal dua frame per chunk. File yang tidak menghemat ruang berakhir `SKIPPED`. |
| Validasi timeline concat | Baca paket video tiap chunk dan kandidat. Cocokkan cadence chunk dengan RAW, cocokkan concat dengan chunk, dan tolak kekurangan/kelebihan frame yang tak terpetakan. Untuk VFR, cek jumlah saja belum memastikan waktunya cocok. |
| Verifikasi VMAF utama | Pilih window utama per chunk pada artefak yang sudah di-concat. Cocokkan window final dan RAW menggunakan indeks frame dan PTS. Siapkan kedua input dalam FFV1/NUT, lalu ukur. Jalur saat ini menjalankan dua proses staging secara paralel untuk pasangan yang belum punya referensi cache. Pasangan window diproses satu demi satu. |
| Verifikasi VMAF independen | Jika utama lulus dan chunk memakai cache, `blind_fallback`, berdurasi ≥60 detik, atau skor dekat ambang ±2, pilih window lain sepanjang celah yang tersedia. Window kedua wajib tidak tumpang tindih dan minimal sekitar tiga detik secara rencana. Dua window yang tersedia harus lulus. Untuk ringkasan chunk, ambil skor terendah dari pasangan. |
| Retry kualitas | Maksimal dua putaran. Encode ulang chunk gagal yang CQ-nya masih di atas batas minimum, turunkan CQ dua poin, lalu concat ulang. Semua chunk kembali diperiksa dan dinilai, sementara file referensi RAW dapat dibaca ulang dari cache scratch. Jika gate tetap gagal, `FINAL_VMAF_GATE_UNMET` menandai error terminal BullMQ. |
| Full decode | Decode kandidat final ke null muxer di CPU, dengan `-xerror`, mode passthrough VFR dan hitungan frame `-progress`. Exit sukses, stderr kosong, `progress=end`, dan hitungan sama persis dengan timeline chunk diperlukan. Pemeriksaan ini meliputi bagian yang tidak disampel. |
| Publikasi | Transaksi menyimpan skor chunk, ringkasan dan path final ketika status masih `VERIFYING`. Lalu rename dari `.partial` ke MP4 final pada filesystem yang sama. Setelah itu, status `COMPLETED`, `verified_at`, ukuran, skor, dan event diisi. Scratch dibersihkan di `finally`. Mean ringkasan diberi bobot menurut durasi chunk, P25 ringkasan mengambil nilai minimum antar-chunk. |
| Recovery dan retensi | Jika crash memisahkan rename dan commit status, scheduler dapat menemukan file final berdasarkan state verifikasi, ukuran, probe, dan decode singkat pada ekor. Job hilang/terminal yang belum selesai dipertimbangkan untuk recovery. Penghapusan RAW terjadwal merupakan proses terpisah sesuai kebijakan, status, gate, dan masa tunggu. |

[Awal verifikasi](../apps/api-server/src/transcode/pipeline.ts#L1114) · [Pairing dan retry](../apps/api-server/src/transcode/pipeline.ts#L1182) · [Full decode](../apps/api-server/src/transcode/media-runner.ts#L988) · [Publish](../apps/api-server/src/transcode/pipeline.ts#L1461) · [Recovery](../apps/api-server/src/transcode/enqueue.ts#L142) · [Retensi](../apps/api-server/src/transcode/worker.ts#L262)

### 2.7 Arti status, progress, dan percobaan ulang

`RAW → QUEUED → PROBING → ENCODING → VERIFYING → COMPLETED` adalah jalur durabel di SQL. Dalam UI, angka % adalah posisi tahap. Probe mengisi rentang awal, encode sekitar 45–79%, dan verifikasi bergerak dari 82% hingga 99%. `99%` diterbitkan **sebelum** decode penuh. Saat penyalinan RAW atau scan sumber mulai, pipeline sudah berstatus `PROBING` tetapi belum menerbitkan detail per tahap. Cache detail Redis dianggap tua sesudah 120 detik. Jika detail hilang, API menebak label dari status SQL serta probe terbaru. Karena itu, satu angka yang lama tidak bergerak perlu dibaca bersama timestamp BullMQ dan log tahap. [Progress](../apps/api-server/src/transcode/pipeline.ts#L445) · [Status API](../apps/api-server/src/routes/stats.ts#L539) · [Processing Monitor](../apps/web-dashboard/src/views/ProcessingMonitorView.vue#L284)

Ada tiga tempat retry. Runner VMAF dapat mencoba CUDA dua kali lalu CPU untuk error proses/timeout. Pasangan invalid yang dikenali langsung dihentikan tanpa pengulangan yang sama. Setelah hasil VMAF valid tetapi di bawah target, pipeline melakukan maksimal dua re-encode kualitas. Di luar keduanya, BullMQ mengulang error biasa sampai tiga attempt dengan backoff awal 5 detik. Timeout VMAF untuk sampel 10 detik adalah 60 detik **per panggilan subprocess**. Skenario tiga timeout berurutan dapat menghabiskan sekitar 180 detik di satu panggilan scoring sebelum backoff job. Ini batas skenario, bukan waktu yang teramati pada tujuh job sukses. [VMAF fallback](../apps/api-server/src/vmaf/runner.ts#L213) · [Retry kualitas](../apps/api-server/src/transcode/pipeline.ts#L1328) · [BullMQ](../apps/api-server/src/transcode/enqueue.ts#L63)

## 3. Bukti kinerja

### 3.1 Produksi saat audit · kamera 74, 1080p H.264, 25 fps

Pada tabel ini **aktif** adalah dari event Redis `active` sampai `completed` untuk job sukses. **Tahap tercatat** menjumlahkan `stageMs` pada log `[VMAF timing]`. Kolom scoring pada job aktif berisi **probe dan verifikasi** jika probe terjadi. Semua contoh menyelesaikan satu chunk, lulus tanpa retry kualitas, dan mencetak dua window verifikasi CUDA dengan total 500 skor.

| ID | Mode / iterasi CQ | Aktif (dtk) | Tahap tercatat (dtk) | Encode final (dtk) | Staging verifikasi (dtk) | Scoring (dtk) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| #4947 | static_cache / 0 | 41,787 | 41,455 | 3,618 | 15,168 | 16,630 |
| #5140 | static_cache / 0 | 39,586 | 39,167 | 3,635 | 14,569 | 15,149 |
| #5142 | static_cache / 0 | 43,031 | 42,567 | 3,749 | 17,389 | 15,658 |
| #5146 | static_cache / 0 | 37,227 | 36,916 | 3,898 | 13,355 | 14,352 |
| #5144 | static_cache / 0 | 36,894 | 36,572 | 3,586 | 13,504 | 14,214 |
| #4989 | ai_peak / 4 | 64,438 | 64,101 | 3,353 | 11,962 | 26,923 |
| #5138 | ai_peak / 4 | 65,866 | 65,557 | 3,375 | 13,333 | 27,394 |

Pada cache hit, staging+scoring rata-rata **29,998 detik**. Scan sumber berkisar **2,58–3,06 detik**, full decode **1,99–2,35 detik**, dan concat **0,086–0,096 detik**. Dengan cache miss, staging referensi tambahan **3,94–3,98 detik** dan encode empat kandidat **12,51–12,95 detik**. Dua window verifikasi mencakup sekitar 20 detik dari klip sekitar 30 detik. Untuk verifikasi tersebut worker menyiapkan 40 detik input FFV1 gabungan dari dua sisi, dan VMAF mendekodenya kembali. Pemotongan persis serta scoring menyediakan bukti kualitas, sedangkan materialisasi dan decode perantara adalah sasaran optimasi.

**Antrean:** event #5140, #5142, #5144, #5146, dan #5138 memberi rentang `added → active` **24:20:43–24:25:24**. Waktu `ended_at → verified_at` dari tujuh baris SQL sekitar **25:21:09–26:10:08**. Rentang itu memuat delay eligibilitas, antrean, dan kerja. Lima event tadi membuktikan bagian wait di Redis. Rekaman event tidak cukup untuk membagi waktu tersebut antara backlog aktif, periode layanan berhenti, atau perubahan konfigurasi.

Pada sekitar **18:45–18:46 WIB**, SQL memperlihatkan **684 QUEUED** dan **2 PROBING**. Pembacaan Redis berikutnya mendapati **682 prioritized**, **1 active**, **0 delayed**, dan **84 failed**. Pembacaan SQL lain yang sempat mengelompokkan 682 baris `QUEUED` menemukan **576 berukuran 29–31 detik**, seluruh antrean saat itu berasal dari kamera 73 dan 74. Tidak ada rekaman baru selesai dalam 15 menit menjelang snapshot, sehingga audit tidak mengukur laju kedatangan live.

**Model kapasitas bersyarat:** 30 detik per file menghasilkan 120 job/jam/kamera jika kamera merekam kontinu dan setiap file menjadi satu job. Rata-rata lima cache hit memberi sekitar **91 job/jam** dengan satu slot, sedangkan rata-rata dua `ai_peak` memberi sekitar **55 job/jam**. Untuk dua kamera dengan profil identik, satu slot harus rata-rata di bawah 15 detik/job untuk mengejar 240 job/jam. Kamera 73 punya karakteristik media berbeda, sehingga angka tersebut hanya ilustrasi dari profil kamera 74. Anggap cohort ini petunjuk arah, lalu ukur campuran riil per kamera sebelum menetapkan target throughput.

### 3.2 Historis · #2399, 57 menit 17 detik

RAW **3.451.166.883 byte**, final **84.484.790 byte**, hemat **97,55%** pada contoh ini. Keputusan berdasarkan 12 chunk dan 24 window final dengan 6.000 skor CUDA. Gate historis mean **85,82**, P25 **85,20**. SQL mendukung status `COMPLETED`, `attempts=0`, dan `ended_at → verified_at` **25 menit 25,584 detik**. Log historis hanya menjumlahkan blok kerja di bawah. Jarak dari akhir capture ke verifikasi meliputi waktu tunggu dan bagian pipeline yang belum diberi timer.

| Tahap historis | Waktu (dtk) | Porsi dari 1.232,247 dtk |
| --- | ---: | ---: |
| Timeline sumber | 338,278 | 27,45% |
| Staging referensi probe | 5,272 | 0,43% |
| Encode probe | 13,136 | 1,07% |
| Timeline paket probe | 0,061 | <0,01% |
| Scoring VMAF probe + final | 134,374 | 10,90% |
| Encode final | 313,472 | 25,44% |
| Concat | 2,792 | 0,23% |
| Staging pasangan verifikasi | 268,286 | 21,77% |
| Full decode final | 156,576 | 12,71% |

Timeline sumber + staging + full decode menyumbang **12 menit 43,14 detik** atau **61,93%** wall time yang diinstrumentasi. Kontribusinya mencakup CPU dan I/O. Lima probe CQ total pada job ini relatif kecil karena sebelas chunk memakai cache. Pada rekaman dinamis tanpa cache, biaya CQ berulang per chunk hingga batas chunk, dengan jumlah iterasi mengikuti pencarian. [Baseline #2399](QUANTIS_TRANSCODE_2399_CPU_OPTIMIZATION_PLAN.md#1-hasil-produksi-yang-menjadi-baseline)

### 3.3 Apa yang dikonfirmasi benchmark repo

| Percobaan lama | Temuan | Kaitannya dengan deployment yang diperiksa |
| --- | --- | --- |
| O2 · thread timeline #2399 | Median 2 → 6 thread **373,7 → 298,2 detik** pada sweep. Pada perbandingan terkontrol ext4 berikutnya, 2 thread **306,38 detik** dan 6 thread **322,87 detik**. | Kode/deployment memakai 6 untuk sumber staged. Angka yang berlawanan ini menuntut A/B ulang sebelum menjadikan jumlah thread sebagai pilihan universal. |
| O3 · staging FFV1 #2399 | Median staging pasangan **346,9 → 225,5 detik** pada percobaan 4 thread serial. Satu run paralel 4 thread menghabiskan **229,3 detik**. Parity PTS dan hash piksel lolos pada sampel yang dilaporkan. | Worker saat audit memakai 4 thread FFV1 dan paralel per pasangan. Perbandingan serial/paralel pada klip pendek serta p95 produksi belum diukur. |
| O4 · full decode | 2 thread kalah sekitar 7 detik dari 6 dalam benchmark single-job, tetapi menang pada batch 2 job bersama beban live, **257,97 vs 271,51 detik**. | Worker sekarang memakai 2 thread. Angka historis mendukung pilihan hemat CPU dalam skenario batch itu. |
| P2 · RAW dari 9p | #2399 pernah mengembalikan exit 0 dengan error H.264 dan **85.911 vs 85.920** frame pada scan 9p. Pada #2390 ada short read paket tanpa stderr. Salinan ext4 yang cocok hash menghasilkan timeline yang diharapkan. | Staging aktif menangani kondisi yang sudah direproduksi di checkpoint. Di klip 30 detik, biaya staging tercatat **0,48–0,89 detik**. |
| P3 · NVDEC langsung untuk scoring | P95 scoring **3,861 → 3,463 detik** atau **10,3%** lebih baik. Drift melewati 0,05 pada klip pendek dan 10-bit. | Data mendukung mempertahankan jalur sekarang sambil mengoptimalkan tahap lain. Perubahan itu juga tidak otomatis berlaku untuk kandidat verifikasi yang sudah berbentuk FFV1. |

[Handoff O2–O4](QUANTIS_TRANSCODE_2399_HANDOFF.md) · [Checkpoint P1/P2](checkpoints/transcode-2399-p1-p2-verification-report.md) · [Checkpoint NVDEC](checkpoints/vmaf-p3-nvdec-benchmark-report.md)

## 4. Temuan berperingkat

### Must fix

1. **Volume job pendek dapat melampaui kapasitas satu slot.** [Scheduler](../apps/api-server/src/transcode/worker.ts#L577) · [Konsolidator](../apps/api-server/src/transcode/consolidator.ts#L488)
   - **Yang terjadi** Fragmentasi fisik menentukan jumlah job. Konsolidator hanya melihat baris `RAW`; baris yang sudah `QUEUED` diproses individual.
   - **Masalah** Snapshot berisi 576 klip pendek dalam antrean 682 baris. Lima sampel cache hit pun memakan rata-rata 39,705 detik untuk input 30 detik, sehingga satu kamera kontinu dengan profil serupa akan memasukkan job lebih cepat daripada drain.
   - **Perbaikan** Pertahankan durasi segmen efektif yang sesuai untuk rekaman baru. Untuk fragmen pendek, tetapkan urutan konsolidasi dan enqueue dengan eksplisit dan uji pada backlog terisolasi, termasuk cabang watermark. Ukur durasi sumber per jam yang berhasil diproses pada konfigurasi itu.
   - **Jika dibiarkan** Antrean bertambah ketika laju masuk melampaui kapasitas, meskipun encode akhir per klip hanya beberapa detik.

2. **Recovery bisa melewatkan job mati saat backlog besar.** [Reconcile](../apps/api-server/src/transcode/enqueue.ts#L326) · [Handler gagal](../apps/api-server/src/transcode/worker.ts#L73)
   - **Yang terjadi** Recovery hanya membaca 50 baris lama teratas, lalu melewati kandidat yang Redis-nya masih hidup.
   - **Masalah** #4323 berstatus SQL `PROBING` dengan dua attempt tercatat, sementara Redis sudah `failed` pada attempt ketiga. Snapshot menunjukkan 55 baris `QUEUED` dengan `updated_at` lebih lama (`ORDER BY updated_at ASC`). Selama jendela SQL terisi job yang masih hidup, recovery bisa melewatkan #4323. `failure_reason` yang tersimpan menyebut kegagalan inisialisasi CUDA, tetapi audit tidak memastikan alasan attempt terakhir.
   - **Perbaikan** Dahulukan status aktif yang sudah stale daripada `QUEUED`, lalu paginasi pemeriksaan agar satu halaman tidak menutupi baris lain. Uji 50+ job berprioritas yang masih valid bersama satu job terminal dengan status SQL tertinggal.
   - **Jika dibiarkan** Dashboard dapat terus menunjukkan `PROBING` pada pekerjaan yang sudah berhenti, dan waktu recovery bergantung pada drain backlog.

3. **Playback bisa memilih kandidat yang sedang diverifikasi.** [Set path sementara](../apps/api-server/src/transcode/pipeline.ts#L1114) · [Stream](../apps/api-server/src/routes/recordings.ts#L498) · [Download](../apps/api-server/src/routes/recordings.ts#L640)
   - **Yang terjadi** SQL memuat `.partial` pada `VERIFYING`. Endpoint stream/download memilih `compressed_path` lebih dahulu ketika ada dan bisa diakses.
   - **Masalah** Pemutaran atau download saat verifikasi dapat mengambil file yang belum lulus, lalu file itu ditulis ulang saat retry atau dihapus jika gagal.
   - **Perbaikan** Gunakan RAW untuk pemilihan otomatis selama `VERIFYING`. Sajikan opsi compressed setelah `COMPLETED` dengan file final, dan terapkan aturan yang sama pada daftar ketersediaan media.
   - **Jika dibiarkan** Playback dapat putus dan arsip yang sudah diunduh bisa berasal dari kualitas atau isi yang berbeda dari hasil final.

4. **Konsolidasi menghapus fragmen lebih awal daripada jaminan integritas yang didokumentasikan.** [Validasi merge](../apps/api-server/src/transcode/consolidator.ts#L628) · [Hapus segmen](../apps/api-server/src/transcode/consolidator.ts#L877) · [Runbook](RUNBOOK.md#5-storage-watermarks--forensic-data-safety)
   - **Yang terjadi** Penggabungan RAW stream copy menguji duration dan decode dekat ekor, lalu menghapus file fragmen lama setelah commit SQL. Jurnal mengatasi urutan publish/commit.
   - **Masalah** Jika output concat memiliki kerusakan di tengah yang lolos pemeriksaan durasi dan ekor, penghapusan fragmen menghilangkan salinan sumber yang bisa dipakai untuk memulihkan bagian itu.
   - **Perbaikan** Sebelum unlink sumber, verifikasi cakupan dan integritas hasil merge atau pertahankan fragmen sampai pengganti terbukti utuh. Tambahkan fixture kerusakan tengah yang melewati cek durasi dan ekor.
   - **Jika dibiarkan** Kehilangan isi rekaman bisa ditemukan saat transcode atau playback setelah bahan untuk memulihkannya sudah hilang.

### Should fix

5. **Sampel yang lulus dinilai ulang ketika chunk lain gagal.** [Loop verifikasi](../apps/api-server/src/transcode/pipeline.ts#L1185) · [Retry](../apps/api-server/src/transcode/pipeline.ts#L1328)
   - **Yang terjadi** Retry mengodekan chunk gagal saja, tetapi hasil, timeline chunk, staging sisi kandidat, dan VMAF dikumpulkan ulang untuk seluruh chunk setelah concat baru.
   - **Masalah** Pada rekaman 12 chunk dengan satu chunk gagal, 11 chunk lainnya bisa mengulang hingga 22 scoring pada satu pass. Referensi RAW sudah di-cache, sehingga pengulangan tersisa terutama di sisi AV1/FFV1 dan scoring.
   - **Perbaikan** Simpan hasil per versi chunk dan per window. Pertahankan validasi mapping concat untuk semua chunk dan pakai ulang skor hanya jika identitas bitstream atau frame sampel yang terpetakan terbukti sama.
   - **Jika dibiarkan** Satu kegagalan kualitas dapat menambah banyak waktu verifikasi untuk footage yang tidak berubah.

6. **Verifikasi melakukan round-trip FFV1 yang menguasai waktu klip pendek.** [Staging](../apps/api-server/src/transcode/media-runner.ts#L621) · [Loop pasangan](../apps/api-server/src/transcode/pipeline.ts#L1205)
   - **Yang terjadi** Sisi RAW dan final didekode, dipangkas, dikodekan FFV1, ditulis, dibaca lagi, didekode, lalu dinilai. Saat dua referensi belum siap, staging dua sisi berjalan bersama.
   - **Masalah** Lima cache hit menghabiskan rata-rata 14,80 detik khusus staging dan 15,20 detik scoring. Kontrak pairing perlu dijaga, tetapi cara ini membayar proses, CPU, I/O, serta inisialisasi CUDA setiap window.
   - **Perbaikan** Uji staging serial versus paralel 4 thread pada klip pendek. Setelah baseline, uji reuse referensi dan pengurangan materialisasi FFV1 per window dengan parity jumlah, urutan PTS, piksel, skor, serta keputusan gate.
   - **Jika dibiarkan** Klip pendek tetap lebih lambat daripada durasinya walau semua job memakai cached CQ dan GPU.

7. **Referensi primary dibuat lagi setelah pencarian CQ.** [Buat dan hapus referensi](../apps/api-server/src/transcode/pipeline.ts#L906) · [Referensi final](../apps/api-server/src/transcode/pipeline.ts#L1202)
   - **Yang terjadi** Referensi probe dihapus, kemudian verifikasi primary membangun referensi RAW dari timeline yang sama.
   - **Masalah** Saat batas frame dan titik awal primary sama dengan probe, decode dan encode FFV1 untuk window sumber tersebut berulang tanpa menambah sampel independen. Dua `ai_peak` yang diamati membayar hampir 4 detik untuk staging awalnya.
   - **Perbaikan** Pertahankan referensi probe sampai selesai dan pakai lagi hanya pada window dengan identitas sumber, rentang frame, serta asal timestamp yang sama. Tetap bikin pasangan baru untuk window yang berbeda.
   - **Jika dibiarkan** Setiap chunk cache miss membayar staging RAW tambahan pada kasus window yang identik.

8. **Probe metadata bisa membaca paket penuh sebelum scan penuh.** [Probe](../apps/api-server/src/transcode/media-runner.ts#L470) · [Timeline](../apps/api-server/src/transcode/media-runner.ts#L539) · [Panggilan](../apps/api-server/src/transcode/pipeline.ts#L767)
   - **Yang terjadi** `probeMedia` selalu memasukkan `-count_packets`. Scan timeline sumber kemudian sekaligus mendekode frame dan menghitung paket lagi, sementara probe kandidat dan timeline concat juga berjalan terpisah.
   - **Masalah** Pada RAW #2399 sebesar 3,45 GB, pass paket tambahan mempunyai potensi biaya I/O yang tidak muncul di timer `timeline_source`. Di jalur 9p, checkpoint menunjukkan short read bahkan saat operasi hitung paket selesai tanpa stderr.
   - **Perbaikan** Ukur `probe_metadata` dan `timeline_packets` secara terpisah. Gabungkan pass ketika satu hasil tetap menyediakan metadata dan bukti kelengkapan yang ekuivalen, serta pertahankan data pembanding independen pada format yang membutuhkannya.
   - **Jika dibiarkan** Anggaran waktu membaca file besar tetap tersembunyi dan worker bisa melakukan beberapa pass demux untuk informasi yang tumpang tindih.

9. **Paket retry tetap bisa menggandakan pekerjaan pada error yang deterministik.** [VMAF](../apps/api-server/src/vmaf/runner.ts#L250) · [Handler gagal](../apps/api-server/src/transcode/worker.ts#L73)
   - **Yang terjadi** Pasangan yang gagal cek count/index sudah punya short circuit. Error proses dan timeout CUDA masih mencoba command kedua, fallback CPU, lalu bisa mengulang job.
   - **Masalah** Pada GPU yang terus mengembalikan kegagalan inisialisasi seperti yang tersimpan untuk #4323, mengulang command dari sumber identik mengonsumsi slot sebelum layanan dipulihkan. Chunk dan probe dari attempt sebelumnya tidak menjadi checkpoint resume.
   - **Perbaikan** Bedakan error input, GPU unavailable, timeout, dan proses transient. Gagal cepat untuk error deterministik, dan pertahankan retry untuk kondisi yang bisa pulih. Rekam attempt dan durasi per alasan.
   - **Jika dibiarkan** Kegagalan permanen atau outage perangkat dapat menghabiskan slot beberapa kali dengan pekerjaan yang sama.

10. **Budget scratch hanya mencakup sebagian beban.** [Admission](../apps/api-server/src/transcode/pipeline.ts#L658) · [Reserve staging](../apps/api-server/src/transcode/pipeline.ts#L93) · [Cache referensi](../apps/api-server/src/transcode/pipeline.ts#L1214)
    - **Yang terjadi** Pemeriksaan file RAW memproyeksikan satu salinan dan reserve. Chunk encode, file FFV1 kandidat, dan referensi hingga dua window per chunk menambah penggunaan.
    - **Masalah** Pada rekaman panjang beresolusi tinggi atau saat concurrency dinaikkan, dua job dapat menerima kalkulasi ruang yang sama dan menulis perantara sampai scratch penuh.
    - **Perbaikan** Ukur peak scratch byte per job, perhitungkan artefak FFV1 dan jumlah job aktif dalam admission, dan pakai pembatas ruang bersama sebelum meningkatkan concurrency.
    - **Jika dibiarkan** ENOSPC dapat menggagalkan job mendekati akhir dan memicu ulang seluruh pipeline.

11. **Scheduler memindai ulang seluruh antrean terlalu sering.** [Tick serial](../apps/api-server/src/worker.ts#L116) · [Reprioritization](../apps/api-server/src/transcode/priority.ts#L52)
    - **Yang terjadi** Pada setiap tick, fungsi bernama `recomputeHourlyPriorities` mengambil seluruh waiting/prioritized dan mengagregasi activity dari database. Setelah itu scheduler menjalankan konsolidasi, enqueue normal, dan recovery.
    - **Masalah** Dengan sekitar 682 job dan jeda 5 detik, kerja ini dipicu berulang walaupun aging berubah sedikit. Konsolidasi yang lama juga menahan tick sampai selesai serta bisa membuat heartbeat scheduler terlihat tua.
    - **Perbaikan** Jalankan aging prioritas pada cadence tersendiri yang lebih jarang, beri batas kerja batch untuk konsolidasi, dan ukur durasi tick sebelum menambah query atau polling.
    - **Jika dibiarkan** Antrean besar menambah beban Redis/MySQL dan bisa memperlambat pemeriksaan berikutnya. Kontribusi ini ke timing tujuh job belum terukur.

12. **Ringkasan verifikasi di SQL salah cakupan untuk banyak chunk atau backend.** [Skor loop](../apps/api-server/src/transcode/pipeline.ts#L1285) · [Insert ringkasan](../apps/api-server/src/transcode/pipeline.ts#L1470)
    - **Yang terjadi** Log `[VMAF timing]` menjumlahkan frame pass terakhir, tetapi baris SQL `iteration_num=0` mengisi `frames_scored` dan backend dari chunk terakhir.
    - **Masalah** #2399 punya 6.000 skor final di baseline, sementara query SQL baris ringkas memberi **500**. Job campuran CUDA/CPU juga bisa terlihat hanya memakai backend chunk terakhir.
    - **Perbaikan** Isi hitungan dari total hasil chunk dan simpan backend campuran atau hitungan per backend dengan skema yang jelas. Uji 2+ chunk serta pass retry dengan backend berbeda.
    - **Jika dibiarkan** Analisis kapasitas dan indikasi fallback dari tabel log akan memakai angka yang terlalu kecil atau label backend yang keliru.

13. **Status UI menyembunyikan kerja yang memakan menit.** [Progress](../apps/api-server/src/transcode/pipeline.ts#L695) · [Fallback UI](../apps/api-server/src/routes/stats.ts#L733)
    - **Yang terjadi** Pindah ke `PROBING` terjadi sebelum staging dan timeline. Selama operasi tersebut, UI bisa menampilkan label umum. Nilai 99% saat full decode adalah penanda fase.
    - **Masalah** Scan #2399 memakan 5 menit 38 detik tanpa langkah CQ pada interval itu. Detail Redis tua dibuang setelah 120 detik. Sebuah job aktif terlihat seperti job macet jika hanya melihat angka.
    - **Perbaikan** Ekspos `queued_at`, `processing_started_at`, serta `stage_started_at` dan detail teknis yang singkat. Tampilkan durasi tahap, status broker, dan ETA hanya jika ada data untuk memperkirakannya.
    - **Jika dibiarkan** Operator kesulitan membedakan antrean, scan, retry, dan masalah kapasitas saat memutuskan tindakan.

14. **HLS test dan tampilan overlay beda kontrak.** [Tes](../apps/web-dashboard/src/components.test.ts#L39) · [Overlay](../apps/web-dashboard/src/components/BboxOverlay.vue#L1)
    - **Yang terjadi** Tes komponen mengharapkan teks “Deteksi AI nonaktif” ketika `isHls` true.
    - **Masalah** Tes aktual mendapat teks kosong karena overlay hanya merender SVG untuk non-HLS. Audit belum memverifikasi apakah ada indikator setara di parent pada semua jalur HLS.
    - **Perbaikan** Tetapkan pemilik indikator HLS berdasarkan perilaku produk lalu uji di tempat indikator benar-benar muncul. Jika indikator disyaratkan tetapi hilang, pulihkan di permukaan live.
    - **Jika dibiarkan** Satu kegagalan yang dapat direproduksi memblokir suite dashboard dan aturan UX tidak jelas.

### Nice to have

15. **Helper media dan dokumentasi menyimpan alur generasi sebelumnya.** [Helper lama](../apps/api-server/src/transcode/media-runner.ts#L653) · [Helper skor](../apps/api-server/src/transcode/pipeline.ts#L269) · [README](../README.md) · [Dokumen arsitektur](ARCHITECTURE.md)
    - **Yang terjadi** Jalur produksi memakai PTS + `stageVideoWindow`. Pencarian seluruh pohon menemukan `resolveProbeSampleSlice` hanya didefinisikan. `extractProbeReferenceSample` dan sebagian helper lain masih dipanggil tes atau disebut dokumen historis. `calculateWeightedVmafMean` dipakai tes, sedangkan pipeline menghitung rata-rata berbobot sendiri.
    - **Masalah** Maintenance harus memahami beberapa strategi seek dan ekstraksi. README masih menyebut YOLOv8n, sementara bootstrap AI working tree mewajibkan model YOLO26n. Dokumen arsitektur dan kode juga berbeda pada aturan frame parity serta rute dashboard.
    - **Perbaikan** Hapus helper yang tidak dipanggil, pakai implementasi rata-rata yang sama, dan pindahkan atau pangkas tes khusus strategi lama setelah kontrak setara diuji melalui jalur produksi. Perbarui README/runbook terhadap konfigurasi efektif.
    - **Jika dibiarkan** Developer mudah memodifikasi strategi yang sudah tidak terhubung ke workflow, dan operator bisa salah mengira batas probe atau model yang sedang aktif.

16. **Concat single-chunk menambah satu subprocess dan satu file per job.** [Concat call](../apps/api-server/src/transcode/pipeline.ts#L1091) · [Runner](../apps/api-server/src/transcode/media-runner.ts#L949)
    - **Yang terjadi** Semua output melewati concat demuxer, termasuk output yang isinya satu chunk.
    - **Masalah** Kelima cache hit yang diamati membayar sekitar 0,09 detik masing-masing. Manfaat penghematan ini kecil untuk satu job.
    - **Perbaikan** Jika jalur single-chunk dapat menulis kandidat final dengan status, faststart, audio, layout, dan recovery yang setara, hilangkan remux tambahan dalam kasus itu.
    - **Jika dibiarkan** Biaya tambahan tetap ada pada semua job single-chunk, dengan dampak jauh di bawah VMAF dan staging.

## 5. Urutan optimasi yang sesuai dengan bukti

| Urutan | Eksperimen atau perbaikan | Ukuran keberhasilan |
| --- | --- | --- |
| 1 | Pisahkan metrik `ended → eligible → added → active → verified → completed`. Buat label staging RAW, probe metadata, timeline sumber, CQ, ffprobe paket, FFV1 pasangan, scoring, full decode, publish, cleanup, dan attempt. | P50/p95 per tahap dan kamera, laju kedatangan/selesai, usia tertua antrean, backlog aktif vs stale, jumlah byte scratch, dan biaya tiap subprocess. |
| 2 | Perbaiki recovery dan publish gate. Uji kapasitas segmentation/consolidation memakai traffic baru dan backlog lama secara terpisah. | Pemulihan job stale di antrean 50+ job, tidak ada kandidat belum lulus dari playback, dan backlog menyusut pada workload target. |
| 3 | Uji staging serial vs paralel dengan current worker, lalu reuse referensi yang sama dan hasil unaffected chunk pada retry jika parity terbukti. | P95 aktif turun pada cohort 30 detik dan satu jam, sedangkan frame, timeline, skor VMAF dan gate tetap konsisten. |
| 4 | Benchmark preset `p7` vs preset lebih cepat dan 8/10-bit secara terpisah pada footage representatif. Sertakan cache miss, kondisi gelap, motion, dan kamera berbeda. | Laporkan ukuran akhir, kualitas minimum, retry, kompatibilitas playback, CPU/GPU serta waktu job total. Efek preset pada encode saja tidak cukup untuk memilih. |
| 5 | Uji variasi thread dan concurrency dengan recorder, AI, dan beban berbagi GPU berjalan. | Ukur job/jam, footage-jam/jam, p95, error CUDA/WSL, backlog, drop frame recorder, scratch peak, dan VRAM. Tambah slot jika kapasitas bersih naik dengan ingest tetap stabil. |

Satu contoh batas penghematan: andaikan encode final 2× lebih cepat dengan hasil dan tahap lain sama, lima job cache hit turun rata-rata dari **39,71 ke 37,86 detik**, hemat **4,7%**. Pada #2399 baseline, asumsi yang sama mengurangi sekitar **2 menit 37 detik**, atau **12,7%** dari blok terukur. Menghapus seluruh biaya concat short job hanya menghemat sekitar 0,09 detik. Pengurangan round-trip FFV1, pekerjaan ulang pada retry, atau jumlah job pendek menyasar porsi yang lebih besar. Tingkat optimasi aman untuk produksi perlu dibuktikan dengan A/B end-to-end.

Pemeriksaan yang perlu tetap ada pada kandidat optimasi adalah parity frame dan cadence VFR, skor terhadap hasil final, sampling independen sesuai tingkat risiko, byte size yang benar, decode penuh, dan recovery rename/DB. Dalam checkpoint, file yang terpotong ratusan frame pada batas paket sempat lolos skor sampel dan keluar dengan exit 0. Kode sekarang memeriksa jumlah frame decode penuh. Hasil uji lama yang sempat merekomendasikan konfigurasi lain perlu ditimbang ulang terhadap versi serta workload yang sedang berjalan. [Bukti truncation](checkpoints/transcode-2399-p1-p2-verification-report.md#2-p1-verification-results)

## 6. Verifikasi audit dan batas bukti

| Pemeriksaan | Hasil sesi audit |
| --- | --- |
| `wsl -d Ubuntu-24.04 -- docker ps`, `docker inspect`, `ffmpeg -version`, `findmnt`, `nvidia-smi`, log worker dan recorder | Stack Quantis terdeteksi healthy saat inventaris. Worker FFmpeg 9.1, `/data` 9p, `/scratch` ext4, perangkat NVIDIA terdeteksi. Snapshot health mengukur kesehatan layanan saat itu. |
| SQL `SELECT` dan Redis stream/event, panjang list/ZSET serta state job | Memverifikasi konfigurasi, ukuran, durasi, status, probe, fase antrean, dan tujuh job sukses yang dipakai di laporan. Tidak melakukan konfigurasi ulang, requeue, atau probe media produksi yang baru. |
| `pnpm -r run typecheck` | Ketiga paket TypeScript selesai sukses. |
| `pnpm --filter @vms/api-server exec vitest run src/transcode src/vmaf src/cq-search --fileParallelism=false --reporter=dot` | **153 tes lulus, 14 skip, 14 file lulus, 1 file gagal, 1 file skip.** Dua suite di `watermark.test.ts` gagal menyiapkan DB dengan `ECONNREFUSED 127.0.0.1:3307`. Tes FFmpeg nyata pada host Windows mencakup VFR, ekor kosong, dan penolakan truncation. |
| `pnpm --filter @vms/recorder test` | **34 lulus, 3 skip**. |
| `pnpm --filter @vms/web-dashboard test` | **88 lulus, 1 gagal**, pada ekspektasi indikator HLS di `components.test.ts`. |
| `pnpm -r --workspace-concurrency=1 run test` | Run gabungan dihentikan setelah API terus gagal menyambung Redis di `127.0.0.1:6380`. Tes terfokus di atas dilanjutkan tanpa mengarahkan suite yang menulis data ke DB/Redis produksi. |
| Smoke FFmpeg host 8.1.1 pada input sintetis 60 detik | Trim PTS [250, 500) pada 25 fps menghasilkan **250 frame output dan 502 frame decoded**. Di fixture ini trim berhenti dekat batas akhir window, sehingga tidak ada dasar untuk mengklaim bahwa setiap trim selalu mendekode seluruh sisa file. Jumlah preroll pada file nyata mengikuti posisi keyframe dan seek. |

Sumber pengamatan kapasitas mencakup satu baseline panjang dari checkpoint, tujuh job sukses kamera 74 saat stack berjalan, satu snapshot antrean, serta uji CPU/fixture. Analisis komponen mengikuti titik masuk dan aliran data utama pada semua layanan. Deployment aktif dapat punya log yang terpotong dan sudah membawa perubahan yang tidak tercermin di dokumen lama. Waktu per tahap merupakan wall time, dengan dua proses dapat tumpang tindih di staging pasangan.

**Verdict:** NVENC final bekerja cepat pada klip pendek yang diamati, tetapi latensi dan throughput pipeline belum optimal. Dahulukan backlog klip pendek, recovery dan publikasi, lalu kurangi staging serta scoring berulang dengan parity verifikasi.

**Lean:** sekitar 70 baris dan 0 dependensi dapat dipangkas sebagai estimasi awal dari helper yang tidak dirujuk serta duplikasi rata-rata. Volume baris bersih belum diukur karena audit tidak mengubah kode.

**Not checked:** tidak ada benchmark baru yang mengulangi #2399 end-to-end, load soak live yang terkontrol, profil subprocess per inti dan I/O, atau replay GPU terisolasi atas semua fixture historis. Integrasi MySQL/Redis yang menulis data, Pytest Python, Playwright browser/ONVIF, perintah start/stop/reset, kompatibilitas semua kamera dan codec, serta audit CVE, otorisasi, dan detail setiap handler belum diverifikasi menyeluruh. Tidak ada estimasi p95 produksi dari tujuh contoh.
