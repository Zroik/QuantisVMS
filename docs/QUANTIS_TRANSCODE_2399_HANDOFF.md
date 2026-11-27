# Quantis #2399 · Handoff optimasi transcode sebelum deploy

Repo `D:\anothervms`. Rencana induk [O1–O4](QUANTIS_TRANSCODE_2399_CPU_OPTIMIZATION_PLAN.md). O2–O4 sudah dibenchmark pada #2399 di worker isolasi. Belum ada perubahan kode atau deployment untuk optimasi ini. Pertahankan RAW dan minta persetujuan sebelum deploy.

## Lokasi dan cara reproduksi

Path berikut berada di WSL `Ubuntu-24.04`. Akses dari PowerShell dengan `wsl -d Ubuntu-24.04 -- <command>`. Direktori `/tmp` adalah scratch lokal.

| Run | Path isolasi | Bukti utama |
|---|---|---|
| O2 | `/tmp/quantis-o2.sihixA` | `sweep.log`, `probe-12-t6.json`, `production.log`, `replay.log`, `before.sha256` |
| O3 | `/tmp/quantis-o3.y3xJuR` | `o3.log`, `timeline.json`, `hash-after.log` |
| O4 | `/tmp/quantis-o4.VKUoVs` | `o4-ext4.log` (run valid), `o4.log` (scan pertama gagal), `timeline-ext4.json`, `fixtures.log`, `truncation-preflight.log`, `hash-after.log`, `stat-before`, `stat-after` |

- Worker benchmark memakai FFmpeg 9.1 dari image lokal `sha256:d86346a0745ce795ca0f4dccc10623fa95146859af70191df97a0bf4787ee489`. Jalankan container temporer dengan `--network none --pull never`, `DELETE_RAW_AFTER_VERIFY=false`, dan `--gpus all` untuk VMAF CUDA. Mount input read-only dan scratch ext4 terpisah yang bisa ditulis UID worker. Container benchmark sudah selesai dan dihapus.
- RAW asli `/mnt/d/anothervms/data/raw/cam74/20261125_170243_1_1.mp4`, SHA-256 `c20abb55bfe99702be9777a2a161ab4d22b0a118eaaf0e8c3496329b441465a7`. Salinan RAW yang lolos hash di O4 adalah `/tmp/quantis-o4.VKUoVs/input-raw.mp4`.
- MP4 final asli `/mnt/d/anothervms/data/compressed/cam74/20261125_170243_1_1.mp4`, AV1, 85.920 frame, 3.436,8 detik. Fixture O4 ada di scratch yang sama, yaitu `corrupt.mp4`, `truncated.mp4`, `boundary.mp4`, `audio-good.mp4`, `audio-bad.mp4`, `reconcat-good.mp4`, dan `reconcat-bad.mp4`. Gunakan salinan scratch untuk mutasi berikutnya.

## Hasil yang sudah terbukti

- **O2, scan timeline.** Median 6 thread **298,2 dtk** vs baseline 2 thread **373,7 dtk** (hemat 20,2%). Auto **297,3 dtk** dengan CPU dan RSS lebih tinggi. Keempat mode (2/4/6/auto) menghasilkan JSON timeline identik pada 12 run. Pilih **6 thread** untuk scan kandidat.
- **O3, staging FFV1.** 4 thread serial memangkas median staging RAW **158,1 → 103,3 dtk**, MP4 **187,9 → 122,1 dtk**, dan pasangan **346,9 → 225,5 dtk**. Paralel 4 thread **229,3 dtk** dalam satu run. PTS dan SHA-256 piksel cocok di seluruh 24 jendela untuk varian yang diverifikasi. Pilih **4 thread serial** untuk staging kandidat.
- **O4, decode integritas.** Median auto/2/4/6 thread **213,4 / 198,4 / 224,6 / 191,4 dtk**. Semua 12 run mendekode 85.920 frame tanpa error. 6 thread unggul untuk latensi satu job. 2 thread hanya 7 detik lebih lambat, memakai 29,6% lebih sedikit waktu CPU dibanding 6 thread. Uji korupsi memakai auto dan 6 thread.
- **Gate dan RAW.** Replay P2 dengan scan 6 thread dan staging 4 thread serial mempertahankan rentang PTS sampel, 24 jendela dan 6.000 frame melalui **decode CPU + libvmaf_cuda**, serta `quality_gate_met=1`. Agregat O3/O4 **mean 85,81 / P25 85,20**, dibanding **85,82 / 85,20** di produksi. SHA-256, ukuran, dan mtime RAW dan MP4 asli cocok sebelum/sesudah O4. Replay memakai ulang MP4 produksi dalam mode read-only.

## Urutan perbaikan sebelum rollout

1. **P1 — Tutup celah decode penuh.** `verifyDecodeIntegrity` di `apps/api-server/src/transcode/media-runner.ts` mengandalkan exit code FFmpeg. Kedua mode menolak AV1 korup dekat ekor, potong tengah paket, AAC korup, dan korupsi setelah concat ulang. Keduanya menerima `boundary.mp4` dengan exit 0 dan hanya **85.674 dari 85.920 frame**. Guard `incomplete concat timeline` di `apps/api-server/src/transcode/pipeline.ts` menangkap kasus itu jika file sudah terpotong saat diperiksa. Pertahankan decode penuh dan `-xerror`. Wajibkan hitungan frame aktual dari decode penuh sama dengan jumlah frame yang diharapkan dari chunk. Gagalkan verifikasi bila hitungan hilang atau berbeda. Uji ulang seluruh fixture, termasuk potong setelah guard timeline lolos, dan buktikan di worker isolasi bahwa kandidat gagal tidak dipublikasikan dan recovery rename/DB tetap berjalan.
2. **P2 — Reproduksi error baca dari mount Windows.** Scan O4 pertama melaporkan error H.264 dan menghasilkan timeline parsial. Hash RAW asli tetap cocok. Salinan ext4 dengan hash sama menghasilkan timeline yang identik dengan O2. Ulangi scan terkontrol dari mount Windows dan ext4, simpan stderr, durasi, hitungan frame, serta hash. Pastikan scan parsial ditolak sebelum sampling. Jika kegagalan berulang hanya di mount Windows, uji fallback salinan ke ext4 dengan verifikasi hash, batas scratch dan cleanup.
3. **Evaluasi kandidat performa setelah P1 lulus.** Pertahankan scan 6 dan staging FFV1 4 serial sebagai kandidat. Bandingkan decode integritas 2 vs 6 thread di beban beberapa job dengan recorder dan encoder aktif. Perluas parity ke #2389 dan #2390 sebelum mengusulkan rollout. Benchmark yang ada mencakup #2399, tanpa encode ulang, throughput multi-job, atau pengujian recovery DB end-to-end.
