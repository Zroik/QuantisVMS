# Rencana Perbaikan Probe dan Verifikasi VMAF Quantis

**Status:** Rencana, belum dieksekusi. Urutan prioritas wajib **P1 hasil verifikasi final → P2 sampel independen → P3 benchmark jalur GPU**. Seluruh perintah di dokumen ini untuk sesi implementasi yang diotorisasi kemudian. Jangan requeue job produksi, mengubah env produksi, menjalankan migrasi, atau deploy dari sesi penulisan rencana ini.

## 1. Baseline dan batas pekerjaan

- Audit produksi 25 November 2026 WIB memverifikasi FFmpeg **9.1**, RTX 4060 Laptop GPU, `av1_nvenc` preset `p7`, output `p010le`, dan filter `libvmaf_cuda`. Ambang aktif mean **85**, P25 **81**. Override kamera masing-masing tetap berlaku.
- Worker memakai sampel maksimum **10 detik**, interval nominal **30 detik**, maksimal **12 chunk**, dan jendela indeks AI **20 detik**. CQ default **18–48**. Lima chunk #2389 memakai cache sehingga 70 detik konten unik dipakai untuk pencarian CQ. Verifikasi VMAF #2389 dan #2390 masing-masing mencakup nominal 120 detik. Decode integritas akhir tetap meliputi seluruh file.
- Log pada saat audit mencatat 48 iterasi CQ sukses berlabel CUDA dengan rerata **4,28 detik per iterasi**. Ini durasi gabungan, sehingga CPU dan GPU perlu diukur per tahap. Aktivitas staging FFV1, decode sampel pada CPU, upload CUDA, dan NVENC teramati dalam worker.
- Gunakan pipeline PTS VFR saat ini sebagai baseline. Pertahankan window setengah terbuka, urutan frame, keutuhan concat/audio, dan pemeriksaan decode penuh. Hindari perubahan default CQ, preset, model VMAF, kebijakan retensi, dan strategi seek dalam satu rilis dengan perubahan kualitas.
- File #2389 dan #2390 hanya boleh dibaca sebagai fixture. Worker isolasi menggunakan DB, Redis, container, dan direktori output tersendiri. Di worker isolasi, set `DELETE_RAW_AFTER_VERIFY=false` dan nonaktifkan juga penghapusan RAW tertunda pada pengaturan worker. Untuk benchmark tahap filter, gunakan `--network none` dan mount fixture `readonly`.

Rujukan internal: [Pipeline](../apps/api-server/src/transcode/pipeline.ts), [Media runner dan window PTS](../apps/api-server/src/transcode/media-runner.ts), [VMAF runner](../apps/api-server/src/vmaf/runner.ts), [Pemilihan sampel](../apps/api-server/src/transcode/window-selection.ts), [Pemulihan publikasi](../apps/api-server/src/transcode/enqueue.ts), dan [rencana regresi VFR](../QUANTIS_VFR_TRANSCODE_FIX_PLAN.md).

## 2. P1 | Jadikan hasil verifikasi final sumber `quality_gate_met`

### 2.1 Tetapkan kontrak hasil sebelum mengubah kode

| Keadaan setelah verifikasi kandidat final | Hasil yang harus disimpan |
|---|---|
| Seluruh chunk memiliki hasil final valid, mean/P25 masing-masing memenuhi ambang, decode integritas lolos, output lebih kecil | Publikasikan `COMPLETED`, `quality_gate_met=1`, termasuk jika probe awal gagal. |
| Hasil final valid, satu atau lebih chunk masih di bawah ambang setelah retry | Tandai `FAILED` dengan alasan `FINAL_VMAF_GATE_UNMET`. Jangan rename kandidat ke nama publik. Simpan RAW. Keluarkan ID chunk, ambang, nilai aktual, dan CQ terakhir dalam bukti kegagalan. |
| Sampel tidak bisa dipasangkan, proses scoring gagal, hasil tidak lengkap, atau decode akhir gagal | `FAILED` lewat jalur kegagalan yang berlaku. Simpan RAW. Bedakan kesalahan alignment/eksekusi dari skor di bawah ambang. |
| Hasil akhir tidak menghemat ruang | Pertahankan jalur `SKIPPED` dan RAW. Jangan publikasikan MP4 yang lebih besar. |

Kebijakan `FAILED` untuk hasil di bawah ambang adalah **perubahan perilaku yang direncanakan** dari cabang lama yang kadang menerbitkan `COMPLETED` dengan gate gagal. Tunjukkan dampaknya dalam hasil tes isolasi sebelum rollout. Jangan mengubah status atau memperbarui gate rekaman historis secara massal.

### 2.2 Ubah `pipeline.ts` dan jalur pemulihan dalam urutan ini

1. Jadikan `recheckResults` hasil **pass terakhir** untuk artefak yang sama. Setiap hasil membawa `chunkIndex`, CQ aktual, mean, P25, backend, frame count, dan hasil gate. Sebelum mengambil keputusan, pastikan setiap chunk yang memang di-encode memiliki tepat satu hasil valid. Gunakan ambang efektif rekaman. Bandingkan skor sebelum pembulatan tampilan.
2. Hapus ketergantungan keputusan publikasi pada `allChunksProbeGateMet`. Gunakan kondisi bahwa semua hasil final valid dan memenuhi kedua ambang. Pertahankan kegagalan PTS atau frame count sebagai kegagalan struktural. Jangan menggantinya dengan toleransi longgar atau skor rata-rata.
3. Pada retry, turunkan CQ hanya untuk chunk gagal. Lakukan concat ulang dan cek ulang artefak terbaru. Berhenti jika CQ sudah di batas minimum dan iterasi berikutnya tidak akan mengubah kandidat. Setelah retry habis, jalankan cabang `FINAL_VMAF_GATE_UNMET` sebelum rename. Di `worker.ts` dan handler lifecycle, tandai hasil di bawah ambang sebagai kegagalan terminal untuk percobaan tersebut. Gunakan fasilitas BullMQ untuk kegagalan deterministik bila alur saat ini akan mengulang job identik. Timeout atau crash proses tetap boleh mengikuti kebijakan retry yang sudah ada.
4. Pertahankan `vmaf_probe_logs` dengan `iteration_num > 0` sebagai riwayat probe. Setelah verifikasi dan decode penuh lolos, tulis `recording_chunks.gate_met/vmaf_mean/vmaf_p25/optimal_cq` dari hasil final setiap chunk sebelum status `VERIFIED`. Cabang `static_cache` mencatat CQ yang dipakai tanpa mengisi skor probe palsu. Gunakan `NULL` untuk skor/gate probe yang belum diukur. Skema chunk saat ini mengizinkan nilai null.
5. Bungkus penyimpanan hasil chunk, ringkasan `iteration_num=0`, serta metadata kandidat dan gate rekaman dalam transaksi pada connection yang sama. Commit setelah decode integritas lolos dan sebelum rename atomik. Sesudah rename, selesaikan transisi `COMPLETED`. Jangan memindahkan rename ke dalam transaksi dengan asumsi rollback SQL bisa membalik perubahan filesystem.
6. Di `enqueue.ts`, untuk pemulihan `VERIFYING` setelah crash, gunakan nilai gate yang sudah dipersist bersama bukti final. Hapus inferensi bahwa `unmet_chunks=0` berarti lolos ketika nilai header masih `NULL`. Untuk artefak lama dengan bukti tidak lengkap, tahan RAW dan gunakan jalur recovery/revalidate yang ada. Biarkan recovery memvalidasi file hasil di disk sebelum menandai selesai.
7. Audit konsumen gate: return pipeline, progres, peringatan, route detail, dan penghapusan RAW langsung/tertunda. Verifikasi keduanya tetap mensyaratkan status dan gate yang benar. Jangan mengaktifkan penghapusan RAW di konfigurasi untuk membuktikan perubahan ini. Uji dengan fixture sementara.

### 2.3 Tes dan kriteria lulus P1

Tambahkan regresi pada suite yang sesuai. Uji hasil dan efek samping, termasuk file mana yang ada setelah job.

| Kasus | Hasil yang diharapkan |
|---|---|
| Probe gagal, final lolos langsung atau setelah CQ turun | Header dan semua chunk menyimpan hasil final lulus. |
| Probe lolos, final gagal setelah retry | Job gagal, kandidat tidak dipublikasikan dan RAW tetap ada. |
| Probe gagal dan final masih gagal atau CQ telah mencapai minimum | Job gagal, tanpa encode ulang identik dan tanpa publikasi. |
| Cache hit tanpa iterasi CQ | Skor awal null. Gate dan skor menjadi terukur hanya dari verifikasi final. |
| Chunk pertama lulus, chunk berikutnya P25 di bawah target | Seluruh rekaman gagal meskipun agregat mean tinggi. |
| Gagal di tengah penyimpanan metadata, sesudah commit sebelum rename, atau sesudah rename sebelum `COMPLETED` | Tidak muncul `COMPLETED` palsu. Recovery setelah rename hanya memakai metadata final yang sah. RAW tetap tersedia. |
| File lebih besar, timeout, VFR, decode korup, atau DB legacy dengan gate null | Jalur lama yang sesuai tetap berlaku, dan gate null tidak bisa mengizinkan penghapusan RAW. |

Perintah tes tahap ini, dari root repo:

```bash
pnpm --filter @vms/api-server typecheck
pnpm --filter @vms/api-server test \
  src/transcode/pipeline.integration.test.ts \
  src/transcode/pipeline-chunking.test.ts \
  src/transcode/final-artifact-integrity.test.ts \
  src/transcode/publish-recovery.test.ts \
  src/transcode/process-lifecycle.test.ts \
  src/transcode/mount-health.test.ts
```

**Gate P1:** semua skenario di atas lulus. Rekaman hanya diberi gate lulus dari hasil final lengkap. Tidak ada perubahan retensi atau publikasi produksi pada tahap ini.

## 3. P2 | Tambah verifikasi dengan sampel independen

### 3.1 Definisikan kebijakan dan planner

1. Pertahankan satu window utama untuk semua iterasi CQ. Verifikasi akhir tetap membandingkan window itu dengan hasil concat. Tambahkan **maksimal satu** window independen per chunk yang memenuhi pemicu di bawah. Jangan menambahkan window kedua pada setiap iterasi bisection.
2. Mulai dengan pemicu berikut sebagai nilai pilot yang bisa dikalibrasi: cache CQ dipakai, AI jatuh ke `blind_fallback`, chunk berdurasi **≥60 detik**, atau skor mean atau P25 pada verifikasi utama berada **dalam 2 poin** dari ambangnya. Semua pemicu tetap dibatasi satu window tambahan per chunk.
3. Buat planner kecil di `window-selection.ts` atau di dekat perhitungan window PTS. Cari ruang kosong sebelum dan sesudah window utama di dalam chunk. Pilih interval kosong terpanjang, lalu letakkan window kedua di bagian tengahnya. Jika dua interval sama panjang, pilih yang lebih awal agar hasil deterministik. Durasi nominal maksimal durasi probe dan maksimal ruang kosong. Untuk pilot, lewati tambahan yang menyisakan kurang dari **3 detik** atau kurang dari **2 frame** aktual. Log alasan `independent_sample_unavailable` dan jumlah frame/detik yang sempat terukur. Hindari menggeser window kedua kembali ke sampel utama hanya untuk mendapatkan jumlah frame.
4. Validasi hasil planner dengan **indeks frame sumber** setelah membentuk `VideoWindow`. Dua window boleh berbatasan, tetapi tidak boleh memiliki frame yang sama. Gunakan waktu/PTS video, bukan FPS rata-rata atau hitungan detik yang dibulatkan. Terapkan window yang sama ke artefak concat melalui pemetaan indeks chunk yang sudah ada. Pada pasangan yang tidak valid, gagalkan hasil tersebut melalui jalur struktural. Jangan diam-diam melewatkan window independen yang semula dipilih.
5. Bekukan window independen yang telah dipilih selama retry agar perbandingan antarkandidat memakai frame yang sama. Jika chunk awalnya tidak berisiko tetapi masuk zona dekat ambang setelah encode ulang, planner boleh menambah satu window kemudian. Setelah dipilih, window itu tetap dipakai sampai selesai.

### 3.2 Integrasikan ke hasil final dan pelaporan

1. Jalankan scoring utama, tentukan kebutuhan sampel tambahan, lalu jalankan scoring independen jika tersedia. Hasil chunk lolos hanya bila **semua window yang diwajibkan dan tersedia secara struktural** lolos mean dan P25. Chunk pendek dengan ruang yang memang tidak cukup tetap memakai window utama dan dilaporkan sebagai cakupan tunggal.
2. Jangan merata-ratakan skor lulus dan gagal untuk mengambil keputusan. Untuk kolom `recording_chunks.vmaf_mean/vmaf_p25`, gunakan masing-masing nilai terendah dari window pada chunk. Dokumentasikan bahwa dua nilai minimum bisa berasal dari window berbeda. Pada level rekaman, pertahankan agregasi mean berbobot durasi chunk dan P25 minimum antar-chunk, dengan label **estimasi dari sampel**.
3. Pertahankan satu ringkasan verifikasi `iteration_num=0` per job supaya API dan pemulihan publikasi tetap kompatibel. Rekam log terstruktur terpisah per window dengan minimal `recordingId`, `chunkIndex`, `pass`, `sampleRole`, `sourceFirst`, `sourceLastExclusive`, `sampleSec`, `scoredFrames`, `backend`, `mean`, `p25`, `gateMet`, `reason`, dan `elapsedMs`. Ringkasan sebaiknya melaporkan total frame yang dinilai dan hitungan backend per job di log terstruktur. Kolom SQL lama `backend` masih hanya mampu menyimpan satu nilai, jadi jangan memakainya sebagai bukti bahwa semua window memakai backend yang sama.
4. Pisahkan waktu `timeline_source`, `stage_reference`, `encode_probe`, `probe_packet_timeline`, `score_vmaf`, `verify_pair_staging`, `verify_decode_full`, dan `concat` di sekitar pemanggilan yang sudah ada. Gunakan waktu monotonic dan ukur satu percobaan serta total retry. Jangan log kredensial atau URL stream.
5. Perbaiki validitas input AI dalam perubahan terpisah di tahap ini setelah planner stabil. Ikut baca `frames_processed`. Jangan hitung window tanpa frame sebagai bukti statis. Hitung coverage terhadap slot AI yang relevan untuk chunk, termasuk slot di tepi. Pisahkan cache CQ dari alasan pemilihan window dan batalkan cache bila konfigurasi penting berubah. Jika fingerprint cache belum tersedia di skema, turunkan cache lama menjadi hint untuk bisection dan tetap verifikasi. Jangan membiarkan perubahan cache atau indikator AI menunda penerapan P1.

### 3.3 Tes, kalibrasi, dan kriteria lulus P2

1. Tambahkan unit test untuk chunk pendek, tail, dua sisi kosong dengan panjang sama, ruang kosong hanya di satu sisi, offset PTS bukan nol, dan dua window nominal yang ternyata berbagi frame pada VFR. Uji bahwa pemilihan ulang deterministik.
2. Buat fixture dengan window utama bersih dan degradasi di luar window itu. Probe harus tetap lolos, window independen harus menemukan degradasi, dan `quality_gate_met` harus mengikuti P1. Uji dua skenario retry yang berbeda dan pastikan rentang frame tetap.
3. Replay #2389 dan #2390 melalui **worker isolasi** mengikuti pola fixture dari rencana VFR. Tambahkan minimal satu rekaman siang, satu malam/noise tinggi, satu perubahan pencahayaan, dan satu klip pendek. Gunakan encoder, preset, format, dan model sama pada baseline dan kandidat. Bandingkan hash RAW sebelum dan sesudah bila media yang sama dipakai untuk dua run.
4. Sebagai kalibrasi offline, hitung VMAF penuh per chunk pada subset tersebut dengan pairing frame ketat. Laporan berisi checkpoint gate, jumlah false pass dan false fail terhadap full-scan, detik/frame unik yang dinilai, jumlah retry, dan selisih durasi job. Gunakan model, dimensi pengukuran, dan frame sampling yang sama. Laporkan hasil per chunk karena agregat rekaman dapat menyembunyikan kegagalan lokal.
5. Jalankan tes berikut di lingkungan dengan FFmpeg 9.1 aktif. Pastikan tes FFmpeg yang relevan benar-benar berjalan dan hasil uji CUDA tersedia dari GPU uji.

```bash
pnpm --filter @vms/api-server test \
  src/transcode/window-selection.test.ts \
  src/transcode/pipeline-chunking.test.ts \
  src/transcode/final-artifact-integrity.test.ts \
  src/transcode/ffmpeg-real.integration.test.ts \
  src/vmaf/index.test.ts
```

**Gate P2:** fixture degradasi di luar sampel utama terdeteksi, semua pairing tepat, jumlah sampel tambahan dibatasi, dan keputusan final bisa dijelaskan dari log. Sasaran awal pilot adalah **nol false pass pada corpus kecil ini** dan kenaikan p95 durasi job **≤25%** terhadap baseline. Tunjukkan jumlah klip dan cakupan corpus. Bila sasaran gagal, sesuaikan kriteria risiko dan ulangi pilot sebelum melanjutkan.

## 4. P3 | Benchmark jalur GPU

### 4.1 Isolasi dan cara mengukur

1. Pakai image baseline worker yang telah diverifikasi, FFmpeg 9.1, dan GPU NVIDIA dengan NVDEC AV1. Untuk reproduksi di host audit, image baseline adalah `sha256:4a46afaa12cb220496fa96c156c24271d043c62aae29b2713e1f0cf47597a7d4`. Gunakan GPU khusus atau jadwal terpisah dari beban produksi. Jangan menjalankan benchmark pada worker produksi.
2. Bandingkan **A** decode software + upload kedua input dengan **B** NVDEC langsung untuk kandidat AV1 + decode software dan upload untuk referensi FFV1. Staging FFV1 dan pilihan window tetap sama pada A dan B. Jika kandidat berasal dari final yang sudah di-stage menjadi FFV1, jalur GPU ini tidak berlaku untuk input itu.
3. Catat versi driver, GPU, hash image, input, jumlah frame, model, wall time, user/sys CPU, hasil mean/P25, dan error. Gunakan satu pemanasan lalu minimal lima pengulangan berpasangan per skenario. Selang-seling urutan A/B. Kumpulkan setidaknya 30 pasangan total sebelum memakai p95 sebagai dasar keputusan. Rekam utilisasi NVDEC/NVENC/CUDA secara terpisah bila tersedia. Jika driver/WSL mengembalikan `N/A`, tandai metrik tersebut tidak tersedia.
4. Tes contoh di bawah memasukkan satu window 10 detik dari #2390. Jalankan juga untuk #2389, durasi pendek, CFR, VFR nonzero start, dan rekaman >1080p. Pastikan uji 10-bit memakai kandidat nyata yang sesuai. Pada >1080p, replikasi persis aturan scaling baseline selama menguji perubahan decode. Perbaikan aspect ratio atau penggantian model adalah eksperimen lain.

### 4.2 Perintah smoke benchmark yang akan dijalankan di WSL isolasi

Blok ini memakai **pipeline yang sudah ada** untuk membuat pasangan input dari sumber read-only dan menguji dua grafik scoring. Jalankan dengan Bash. `SOURCE` dan `OFFSET` di bawah berasal dari fixture yang sudah diketahui. Container keluar dan menghapus file sementara di dalamnya.

```bash
cd /mnt/d/anothervms
IMAGE=sha256:4a46afaa12cb220496fa96c156c24271d043c62aae29b2713e1f0cf47597a7d4
SOURCE=20261123_054258_1_14.mp4
OFFSET=382
docker image inspect --format '{{.Id}}' "$IMAGE"
test -s "$PWD/data/raw/cam177/$SOURCE"

docker run --rm --pull=never --network none --gpus all -i \
  --mount "type=bind,src=$PWD/data/raw/cam177/$SOURCE,dst=/fixture.mp4,readonly" \
  -e NVIDIA_DRIVER_CAPABILITIES=compute,utility,video \
  -e "BENCH_OFFSET=$OFFSET" \
  --entrypoint node "$IMAGE" --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import {
  TranscodeMediaRunner, videoWindow, sliceVideoWindow, assertVideoCadence
} from "./dist/transcode/media-runner.js";
import { buildVmafArgs, defaultProcessExecutor } from "./dist/vmaf/runner.js";
import { parseVmafJson } from "./dist/vmaf/parser.js";

const media = new TranscodeMediaRunner();
const raw = "/fixture.mp4";
const ref = "/tmp/vmaf-ref.nut";
const dist = "/tmp/vmaf-dist.mp4";
const offset = Number(process.env.BENCH_OFFSET);
assert(Number.isFinite(offset) && offset >= 0);
const metadata = await media.probeMedia(raw);
const timeline = await media.probeVideoTimeline(raw, Math.max(120000, metadata.duration * 1000));
const window = videoWindow(timeline, offset, 10);
const pairedRef = await media.stageVideoWindow(raw, ref, window, "isolated benchmark");
await media.encodeProbeSample8Bit({
  encoder: "av1_nvenc", preset: "p7", cqOrCrf: 40,
  inputPath: ref, outputPath: dist, stagedInput: true
});
const distTimeline = await media.probeVideoTimeline(dist);
assertVideoCadence(
  pairedRef, sliceVideoWindow(distTimeline, 0, distTimeline.pts.length), "A/B input"
);
const expectedFrames = window.last - window.first;
assert(expectedFrames >= 2);
const dimensions = { width: metadata.width, height: metadata.height };

async function measure(mode, iteration) {
  const jsonPath = "/tmp/vmaf-" + mode + "-" + iteration + ".json";
  const args = buildVmafArgs(dist, ref, jsonPath, "cuda", dimensions, undefined, true);
  args[args.indexOf("-loglevel") + 1] = "info";
  args.unshift("-benchmark");
  if (mode === "B") {
    args.splice(args.indexOf("-i"), 0, "-hwaccel", "cuda", "-hwaccel_output_format", "cuda");
    const graph = args.indexOf("-filter_complex") + 1;
    const cpuUpload = "[0:v]settb=1/1000,setpts=N*40,format=yuv420p,hwupload_cuda";
    assert(args[graph].startsWith(cpuUpload));
    args[graph] = args[graph].replace(
      cpuUpload, "[0:v]settb=1/1000,setpts=N*40,scale_cuda=format=yuv420p"
    );
  }
  const started = performance.now();
  const process = await defaultProcessExecutor("ffmpeg", args, 60000);
  const elapsedMs = performance.now() - started;
  assert(!process.timedOut && process.exitCode === 0, process.stderr.slice(-2500));
  const content = await readFile(jsonPath, "utf8");
  const indices = JSON.parse(content).frames
    .filter((frame) => Number.isFinite(frame.metrics?.vmaf))
    .map((frame) => frame.frameNum);
  assert.equal(indices.length, expectedFrames);
  assert(indices.every((value, index) => value === index));
  const { mean, p25 } = parseVmafJson(content);
  const pass = mean >= 85 && p25 >= 81;
  console.log(JSON.stringify({
    mode, iteration, elapsedMs, mean, p25, pass, expectedFrames,
    ffmpegBenchmark: process.stderr.split("\n").filter((line) => line.includes("bench:"))
  }));
  return { mean, p25, pass };
}

await measure("A", 0);
await measure("B", 0);
for (let iteration = 1; iteration <= 5; iteration++) {
  const order = iteration % 2 ? ["A", "B"] : ["B", "A"];
  const data = {};
  for (const mode of order) data[mode] = await measure(mode, iteration);
  assert.equal(data.A.pass, data.B.pass, "A/B changed quality-gate decision");
  assert(Math.abs(data.A.mean - data.B.mean) <= 0.05, "mean drift exceeds pilot threshold");
  assert(Math.abs(data.A.p25 - data.B.p25) <= 0.05, "P25 drift exceeds pilot threshold");
}
JS
```

Smoke test ini membandingkan dua jalur scoring pada pasangan frame yang sudah dibentuk. Ia tidak menggantikan replay job dan tidak memasukkan waktu staging dalam angka A/B. Pada >1080p, bila B melakukan dua langkah scaling karena menyiapkan format planar sebelum resize, ukur itu apa adanya. Uji optimasi penyatuan konversi dan resize sebagai varian berikutnya, setelah perilaku baseline lolos. [Contoh jalur langsung menuju libvmaf_cuda di dokumentasi FFmpeg](https://www.ffmpeg.org/ffmpeg-filters.html#libvmaf_005fcuda)

### 4.3 Implementasi eksperimen dan keputusan

1. Jika smoke lulus, tambahkan opsi internal untuk varian B dengan default **off**. Batasi penerapannya ke kandidat yang codec/pixel format-nya telah dibuktikan. Jangan menerapkannya pada FFV1, encoder CPU yang belum diuji, atau integritas video penuh. Atur argumen decode pada input yang tepat. Di FFmpeg, opsi input harus muncul sebelum `-i` yang terkait.
2. Jika NVDEC gagal karena codec atau perangkat tidak tersedia, pakai jalur CUDA baseline yang sudah ada dan catat alasannya. Jika ada mismatch frame/PTS, perlakukan sebagai masalah pasangan. Pertahankan verifikasi ketat, dan lakukan pembandingan ulang dengan baseline pada pasangan yang sama untuk diagnosis. Jangan memberi pengecualian frame count untuk memaksa skor keluar.
3. Buat unit test untuk argumen A/B, fallback hardware, dan batas retry. Di tes integrasi, konfirmasi kembali frame count, urutan frame VFR, serta output identik secara keputusan gate. GPU bukan persyaratan untuk unit test perintah. Gunakan smoke dan benchmark GPU untuk membuktikan jalur hardware.
4. Jalankan set A/B minimal 30 pasangan dan replay worker end-to-end pada corpus P2. Ambang rekomendasi adopsi: **tidak ada perbedaan keputusan gate atau mismatch frame**, drift absolut mean/P25 maksimal **0,05** pada pasangan yang sama, p95 waktu tahap scoring membaik **≥15%**, dan p95 durasi job tidak memburuk **>5%**. Bila skor berbeda lebih jauh, cari perubahan filter/format sebelum mengubah ambang. Bila bottleneck utama ternyata staging atau decode integritas, pertahankan baseline dan gunakan angka profil untuk mendesain eksperimen berikutnya.
5. Setelah itu, evaluasi secara terpisah latensi retry, perbedaan probe 8-bit dengan output 10-bit dekat ambang, dan subsampling fallback CPU. Untuk fallback CPU, uji `n_subsample=1` pada keputusan gate agar subset frame sebanding, lalu ukur biaya runtime. Jangan mencampur perubahan ini dalam pengukuran A/B NVDEC.

**Gate P3:** lampirkan perbandingan wall time, CPU time, frame, kualitas, fallback, serta dampak durasi job. Keputusan akhirnya boleh **mempertahankan jalur baseline** jika peningkatannya tidak terukur atau ketepatan menurun.

## 5. Hasil yang harus diserahkan sebelum membahas rollout

1. Diff P1, P2, dan P3 yang dapat ditinjau per tahap, hasil test suite, daftar perubahan perilaku, dan bukti tidak ada penghapusan RAW.
2. Tabel produksi simulasi dari worker isolasi, termasuk #2389 dan #2390, hasil per chunk, skor awal dan final, window utama/independen, percobaan retry, serta output yang dipublikasikan atau ditahan.
3. Tabel benchmark A/B beserta konfigurasi, jumlah pengulangan, error, alasan fallback, dan hasil pengukuran per tahap. Jangan menyimpulkan persentase pekerjaan GPU hanya dari label backend.
4. Catat image yang lulus dan image rollback, lalu minta keputusan rollout terpisah setelah hasil isolasi ditinjau. Dokumen ini tidak mengotorisasi deployment, perubahan data produksi, maupun eksekusi benchmark.
