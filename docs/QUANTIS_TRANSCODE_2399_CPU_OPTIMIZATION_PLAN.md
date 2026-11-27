# Breakdown job #2399 dan rencana optimasi CPU transcode Quantis

**26 November 2026 WIB. Status: rencana.** Audit ini membaca log produksi tanpa menjalankan benchmark, mengubah kode, atau melakukan deploy.

## 1. Hasil produksi yang menjadi baseline

Job **#2399**, kamera **74**, selesai **01:25:25 WIB** dengan status `COMPLETED`. Semua 12 chunk lolos pada pass pertama. Produksi memakai **12 sampel utama dan 12 sampel independen**, masing-masing 10 detik. Seluruh **6.000 frame verifikasi** dan kelima probe CQ tercatat memakai CUDA. Skor final **mean 85,82 / P25 85,20** memenuhi ambang **85 / 81**, dan `quality_gate_met=1` sesuai hasil final. RAW **3.451.166.883 byte** tetap ada dengan ukuran, mtime, dan identitas file yang sama. MP4 final **84.484.790 byte** berhasil dipublikasikan.

### Waktu per tahap

Sumber angka adalah satu baris `[VMAF timing]` untuk `recordingId=2399` dari worker produksi. Persentase menggunakan **jumlah tahap terukur 1.232,247 detik (20:32,247)**. Angka merupakan **wall time** untuk setiap blok, bukan akumulasi waktu CPU. Waktu antre, sebagian operasi SQL, pemeriksaan metadata, dan pembacaan packet timeline chunk/concat tidak seluruhnya masuk instrumentasi. Karena itu, tabel ini tidak menetapkan durasi job end-to-end.

| Tahap | Waktu | Porsi terukur | Pekerjaan di tahap itu |
|---|---:|---:|---|
| `timeline_source` | **5:38,278** | **27,45%** | `ffprobe -threads 2 -show_frames` mendekode sumber di CPU. Worker membaca timestamp frame yang bisa ditampilkan, mengekstrak keyframe, dan memvalidasi timeline. |
| `stage_reference` | 0:05,272 | 0,43% | CPU menyiapkan referensi FFV1/NUT untuk probe CQ. Sebelas chunk lain memakai cache CQ. |
| `encode_probe` | 0:13,136 | 1,07% | Decode referensi FFV1 dan persiapan NV12 di CPU, lalu upload dan encode AV1 dengan NVENC. |
| `probe_packet_timeline` | 0:00,061 | <0,01% | Baca packet timeline kandidat probe dan cocokkan cadence. |
| `score_vmaf` | **2:14,374** | **10,90%** | Total scoring pada probe dan verifikasi. Decode/konversi kedua input di CPU, upload ke GPU, lalu `libvmaf_cuda`. Log tahap ini belum memisahkan biaya CPU, transfer, dan kernel CUDA. |
| `encode_final` | **5:13,472** | **25,44%** | Encode video semua chunk. Jalur video memakai NVDEC, filter CUDA, dan NVENC. Demux, mux, penanganan audio, serta I/O tetap di host. |
| `concat` | 0:02,792 | 0,23% | Gabungkan chunk dan mux MP4 tanpa encode video ulang. |
| `verify_pair_staging` | **4:28,286** | **21,77%** | Siapkan pasangan untuk 24 window verifikasi. RAW dan hasil concat didekode, dipotong menurut PTS, dan ditulis ke FFV1/NUT. Setiap pasangan diproses berurutan. |
| `verify_decode_full` | **2:36,576** | **12,71%** | Decode penuh file final dengan `ffmpeg -xerror … -f null -` tanpa hardware decode. Tahap ini memeriksa integritas sebelum publikasi. |
| **Jumlah** | **20:32,247** | **100%** | Pembulatan persentase dapat menyebabkan selisih kecil. |

**Bottleneck CPU terbesar yang teramati adalah decode timeline sumber.** Ini tahap terlama yang secara eksplisit memakai software decode, dengan batas dua thread. Staging pasangan adalah target kedua, dengan gabungan CPU dan I/O yang belum dipisahkan. Jika digabung dengan decode integritas penuh, ketiga tahap ini memakan **12:43,140 atau 61,93% dari wall time yang terukur**. Angka itu tidak berarti CPU sibuk selama 61,93% dari job. Untuk membuktikan apakah batasnya ada di decoder, disk, atau bagian lain, ukur CPU time, penggunaan core, dan I/O per proses saat baseline diulang.

Optimasi `libvmaf_cuda` saja hanya menyentuh satu bagian dari job. Eksperimen P3 sebelumnya juga gagal memenuhi target p95 dan toleransi skor. Pertahankan decode CPU + `libvmaf_cuda` pada tahap scoring saat mengoptimasi tahap lain. [Pipeline dan timing](../apps/api-server/src/transcode/pipeline.ts) · [Media runner](../apps/api-server/src/transcode/media-runner.ts) · [Hasil P3](checkpoints/vmaf-p3-nvdec-benchmark-report.md) · [Dokumentasi ffprobe](https://ffmpeg.org/ffprobe.html)

## 2. Kontrak yang harus tetap berlaku

- **Pairing VFR:** jumlah dan urutan frame, time base, origin, keyframe, serta daftar PTS harus tetap cocok. Pertahankan window setengah terbuka dan deteksi frame hilang, duplikat, maupun salah pasangan.
- **Quality gate:** P1 tetap mengambil keputusan dari hasil final setiap chunk. P2 tetap memakai window independen yang tidak tumpang tindih pada chunk berisiko. Window yang sudah dipilih tetap sama saat retry. Pertahankan target efektif kamera, model, format pengukuran, aturan agregasi, dan backend CUDA.
- **Publikasi:** decode integritas penuh dan pemeriksaan audio/concat tetap berlaku. Kandidat di bawah gate atau gagal integritas tidak boleh menggantikan hasil publik. Kasus crash sebelum atau setelah rename tetap mengikuti recovery P1.
- **RAW:** sumber dipasang read-only di worker uji, output dan scratch berada di lokasi terpisah, dan penghapusan RAW langsung maupun tertunda dimatikan. Catat ukuran, mtime, dan SHA-256 fixture sebelum dan sesudah uji. Hitung SHA-256 di luar pengukuran performa. Jangan requeue job produksi untuk benchmark.
- **Fokus perubahan:** jangan mempercepat job dengan menurunkan jumlah sampel, melonggarkan toleransi frame, menghapus pemeriksaan, atau menukar encoder, preset, dan target VMAF sekaligus.

## 3. Urutan implementasi untuk sesi berikutnya

### O1 — Ukur baseline yang bisa dibandingkan

1. Pakai image produksi yang menjalankan #2399, `sha256:d86346a0745ce795ca0f4dccc10623fa95146859af70191df97a0bf4787ee489`, atau pin image ekuivalen yang telah diverifikasi. Catat image ID, FFmpeg, driver, CPU, ruang scratch, dan jumlah worker. Gunakan worker isolasi dengan data DB/Redis terpisah, atau container tanpa jaringan untuk tes subprocess.
2. Gunakan #2399 sebagai fixture panjang utama. Tambahkan #2389 dan #2390 untuk regresi VFR, klip CFR pendek, klip dengan audio, dan file korup untuk kontrol negatif. Sertakan kasus P2 yang memaksa retry kualitas serta kasus yang wajib gagal final. Simpan output baseline terpisah dengan daftar frame dan window yang dipilih.
3. Pisahkan telemetry **wall time**, **user/system CPU time**, dan **peak RSS** di subprocess. Untuk staging, pecah lebih lanjut menjadi staging RAW, staging hasil concat, packet timeline file sementara, jumlah retry seek, byte yang ditulis, dan tipe filesystem. Tambahkan waktu decode timeline paket final/concat yang kini belum terukur. Gunakan sampler proses dengan interval tetap untuk CPU dan I/O jika data tersedia. Ambil sampel NVDEC/NVENC/CUDA terpisah bila driver mendukung.
4. Jalankan pemanasan di luar angka. Ulangi minimal tiga kali untuk eksperimen fungsi pada #2399 dan lima kali untuk fixture pendek. Jalankan A dan B bergantian, satu job sekaligus pada mesin yang sama. Untuk keputusan akhir, kumpulkan setidaknya 20 run berpasangan yang mewakili corpus. Jangan menafsirkan maksimum dari satu job sebagai p95.
5. Rekam waktu job end-to-end dari awal pemrosesan, bukan waktu masuk antrean. Laporan baseline harus bisa menjawab berapa wall time dan CPU time setiap tahap serta berapa waktu yang belum teratribusikan.

### O2 — Uji jumlah thread decode timeline sumber terlebih dahulu

1. Pertahankan `ffprobe -show_frames` sebagai baseline karena ia membaca frame yang benar-benar bisa didekode. Packet PTS saja tidak cukup untuk membedakan packet awal yang gagal menghasilkan frame. Jangan mengganti menjadi `-show_packets` selama eksperimen ini.
2. Benchmark **2, 4, 6, dan auto** untuk software decode. Lakukan sweep nominal pada #2399 dan uji ulang dua kandidat terbaik pada #2389/#2390. Bandingkan `best_effort_timestamp`, indeks keyframe, origin, time base, jumlah frame, dan error decode. Kandidat yang menghasilkan timeline berbeda gugur walaupun lebih cepat.
3. Dengan kandidat thread terbaik, ulangi replay pipeline. Cocokkan setiap set window P1/P2 dan hasil gate terhadap baseline. Setelah lulus satu worker, ulangi pada concurrency produksi dan cek apakah recorder dan layanan lain mengalami penurunan throughput.
4. Jika terbukti, buat pengaturan internal kecil untuk jumlah thread scan timeline, dengan default lama sampai hasil isolasi disetujui. Jangan ubah thread FFV1 dan decode integritas bersama perubahan ini.
5. **Target lokal:** median timeline #2399 membaik **≥20%** dari baseline berpasangan, tanpa perbedaan timeline, kenaikan peak RSS yang melewati anggaran host, atau penurunan throughput pada concurrency yang dipakai.

Perintah contoh untuk **sesi uji nanti**. Tetapkan `RAW_FILE` ke path absolut RAW #2399 di WSL dari metadata rekaman. Gunakan GPU/host uji yang tidak sedang dipakai benchmark lain. Perintah tidak memerlukan NVDEC.

```bash
set -euo pipefail
IMAGE=sha256:d86346a0745ce795ca0f4dccc10623fa95146859af70191df97a0bf4787ee489
: "${RAW_FILE:?Tentukan path absolut RAW #2399 di WSL}"
test -f "$RAW_FILE"
sha256sum "$RAW_FILE"
docker run --rm -i --pull never --network none \
  --mount "type=bind,src=$RAW_FILE,dst=/fixture.mp4,readonly" \
  --entrypoint bash "$IMAGE" -s <<'BASH'
set -euo pipefail
work=$(mktemp -d /tmp/quantis-timeline.XXXXXX)
trap 'rm -rf -- "$work"' EXIT
TIMEFORMAT='wall=%3R user=%3U sys=%3S'
probe() {
  local threads=$1 output=$2
  ffprobe -v error -select_streams v:0 -threads "$threads" -show_frames \
    -show_entries frame=best_effort_timestamp,key_frame:stream=time_base:format=start_time \
    -of json /fixture.mp4 > "$output" 2> "$work/stderr"
  test ! -s "$work/stderr"
}
probe 2 "$work/baseline.json"
for order in '2 4 6 0' '0 6 4 2' '4 2 0 6'; do
  for threads in $order; do
    printf 'threads=%s\n' "$threads"
    time probe "$threads" "$work/candidate.json"
    cmp -s "$work/baseline.json" "$work/candidate.json" || {
      printf 'Timeline berbeda untuk threads=%s. Hentikan eksperimen.\n' "$threads" >&2
      exit 1
    }
  done
done
BASH
sha256sum "$RAW_FILE"
```

Angka `0` meminta mode thread auto. Perbandingan byte JSON di sini adalah pemeriksaan konservatif. Jika hasil beda, bandingkan field timeline yang sebenarnya dan telusuri penyebab sebelum membuat perubahan. Sweep ini tidak mengukur peak RSS atau performa seluruh pipeline.

### O3 — Kurangi staging pasangan tanpa mengubah frame yang dinilai

1. Ukur RAW dan hasil concat secara terpisah. Pastikan apakah waktu didominasi decode/preroll, encode FFV1, atau penulisan dan pembacaan ulang file NUT. Periksa jumlah retry seek sebelum mengutak-atik durasi preroll. Pisahkan penyimpanan sumber dan volume scratch dalam laporan.
2. Uji satu variabel setiap kali. Bandingkan thread FFV1 **2 vs 4** untuk tiap input dan jalankan varian pasangan paralel dengan batas **maksimal dua subprocess per job**. Kedua file sementara harus unik. Pada kegagalan salah satu subprocess, tunggu yang lain selesai atau batalkan secara aman sebelum menghapus file, agar retry tidak bentrok dengan penulisan lama.
3. Untuk tiap varian, bandingkan PTS dan checksum piksel frame staging pada window utama dan independen di #2399, #2389, dan #2390. Verifikasi VMAF menggunakan input staged tersebut dengan jalur P2 yang sama. Tidak boleh ada perubahan keputusan gate atau pergeseran window.
4. Bandingkan I/O di scratch volume lokal sebelum mempertimbangkan media sementara lain. Jangan memindahkan FFV1 ke RAM tanpa anggaran byte dan pembatasan concurrency. Jika staging dominan karena seek, optimalkan hanya setelah ada bukti jumlah frame preroll dan parity.
5. Reuse staging referensi yang benar-benar identik antarpercobaan dapat diuji terpisah untuk job yang sering retry. Batasi cache ke satu job, dengan kunci timeline sumber dan batas window. Pada #2399 tidak ada retry kualitas, sehingga perubahan cache bukan prioritas untuk menurunkan waktu job ini.
6. **Target lokal:** median staging pasangan membaik **≥15%** pada #2399. Peak RSS, scratch bytes, elapsed time pada concurrency produksi, dan kualitas perekaman harus tetap dalam anggaran yang diukur.

### O4 — Pertahankan decode penuh, lalu ukur sisa bottleneck

1. Setelah O2/O3, ukur kembali decode integritas penuh. Pertahankan `-xerror` dan cakupan seluruh file. Uji thread decode CPU hanya jika tahap ini masih dominan, dan ukur kembali throughput saat encoder, recorder, dan worker lain berjalan.
2. Uji file final dengan korupsi dekat ekor dan verifikasi kandidat terpotong tetap ditolak sebelum publikasi. Uji stream audio dan kasus gagal setelah concat ulang. Jangan menukar decode penuh dengan uji sampel atau pembacaan metadata.
3. Tetap gunakan jalur produksi **decode CPU + `libvmaf_cuda`**. Benchmark NVDEC langsung ke scoring di P3 hanya memangkas p95 scoring **10,3%** pada corpus tersebut dan melewati toleransi skor **0,05**. Optimasi decode dengan jalur hardware adalah eksperimen terpisah dan bukan bagian dari perubahan yang diusulkan di sini.
4. Bandingkan paket akhir dengan baseline O1. Untuk memberi skala, jika O2 mencapai **20%** dan O3 mencapai **15%** dari waktu #2399, penghematan aritmetis pada kedua tahap itu sekitar **108 detik** atau **8,8% dari jumlah tahap terukur**. Angka ini sasaran ilustratif, bukan hasil benchmark atau janji durasi job.

## 4. Kriteria penerimaan sebelum mengusulkan rollout

| Pemeriksaan | Syarat |
|---|---|
| PTS dan frame | Tidak ada drift pada timeline sumber, indeks sample, pairing/urutan frame, dan input staging yang seharusnya identik. |
| Gate dan status | Semua keputusan per window, per chunk, dan status final sama. Kandidat P2 menyimpan skor final yang konsisten dengan log. Untuk perbandingan skor, laporkan juga variasi baseline A/A sebelum menafsirkan drift kecil. |
| Korupsi dan recovery | Kerusakan dekat akhir file masih gagal, tidak ada MP4 setengah jadi yang dipublikasikan, dan recovery rename/DB tetap lulus. |
| RAW | SHA-256, ukuran, dan mtime fixture sebelum/sesudah sama. Tidak ada penghapusan. Uji semua jalur dengan auto-delete nonaktif. |
| Performa | Laporkan p50/p95 wall time, CPU time, peak RSS, I/O, dan scratch per tahap serta per job. Kandidat yang membebani recorder atau membuat p95 job memburuk >5% tidak dipilih. |

Urutan keputusan **O1 pengukuran → O2 thread timeline → O3 staging → O4 decode integritas jika masih dominan**. Serahkan log dan hasil isolasi sebelum meminta izin perubahan produksi. Rencana ini belum dijalankan.
