# Hasil benchmark P3 VMAF NVDEC

**25 November 2026 WIB. Keputusan: pertahankan jalur P2.** NVDEC langsung mempercepat scoring pada corpus uji, tetapi peningkatan p95 belum mencapai 15% dan selisih skor pada fixture 10-bit serta klip pendek melampaui batas 0,05 poin. Tidak ada perubahan kode worker atau deployment.

## Lingkungan dan metode

- Container sekali pakai memakai image `sha256:4a46afaa12cb220496fa96c156c24271d043c62aae29b2713e1f0cf47597a7d4`, FFmpeg 9.1, RTX 4060 Laptop GPU, driver 617.14, dan build TypeScript P2 dipasang read-only. Container memakai `--network none`. GPU fisik dipakai bersama beban normal host, sehingga angka latensi bersifat indikatif.
- A memakai jalur P2, yaitu decode CPU dan upload CUDA untuk kedua input. B memakai NVDEC dan `scale_cuda` pada kandidat AV1, sementara referensi FFV1 tetap didekode CPU dan diunggah ke CUDA. Kedua jalur memakai file kandidat, referensi, model, dan window yang sama.
- Satu pemanasan per jalur dan lima pasangan terukur per fixture. Urutan A/B diselang-seling. P95 dihitung dengan nearest rank atas 30 pengamatan per jalur. Wall time mengukur subprocess scoring FFmpeg, termasuk decode dan perpindahan frame dalam subprocess. Pembuatan referensi, NVENC, dan decode integritas penuh berada di luar pengukuran.
- Window nyata berasal dari #2389 pada sekitar detik 600 dan #2390 pada sekitar detik 382 melalui seek terbatas lalu staging lossless. Sampel #2390 berasal dari file sumber yang memiliki start time 1,780211 detik. Hasil ini mencakup pairing window dan bukan replay rekaman penuh.

## Hasil per fixture

| Fixture | Frame | Median A → B | Selisih maksimum mean | Selisih maksimum P25 | Keputusan |
|---|---:|---:|---:|---:|---|
| #2389, 1080p | 301 | 3,766 → 3,400 s | 0,0013 | 0,0009 | Lulus di keduanya |
| #2390, 1080p VFR | 255 | 2,713 → 2,496 s | 0,0037 | 0,0024 | Lulus di keduanya |
| CFR 720p | 150 | 1,165 → 1,105 s | 0,0164 | 0,0159 | Lulus di keduanya |
| Klip pendek 360p | 30 | 0,915 → 0,848 s | 0,1019 | 0,0874 | Lulus di keduanya |
| 1440p dengan scaling model | 90 | 1,565 → 1,323 s | 0,0002 | 0,0000 | Lulus di keduanya |
| Kandidat AV1 10-bit 1080p | 120 | 1,923 → 1,719 s | 0,3235 | 0,3640 | Lulus di keduanya |

- **P95 tahap scoring** 3,861 → 3,463 detik (**10,3% lebih cepat**). Median gabungan 1,578 → 1,363 detik.
- **CPU rata-rata per subprocess** 7,346 → 6,335 detik CPU (**13,8% lebih rendah**), terdiri dari user time 6,659 → 5,836 detik dan system time 0,687 → 0,498 detik.
- **Gate** tidak berubah pada 30 pasangan dengan target mean 85/P25 81. Kontrol negatif terpisah berupa klip yang disengaja dibuat blur dinilai 0/0 dan ditolak kedua jalur, dengan 90 frame.
- **Pairing** tidak menunjukkan perubahan jumlah, PTS, atau urutan indeks frame. Setelah memisahkan metadata baris `framehash` dari checksum piksel, seluruh fixture 8-bit cocok, termasuk #2389 dan #2390. Pada 10-bit, checksum piksel native cocok 120/120, tetapi berbeda pada 120/120 frame setelah konversi ke 8-bit. Mean/P25 rata-rata turun dari 94,9448/93,9601 ke 94,6233/93,5976. Drift klip pendek juga melewati ambang walaupun checksum piksel cocok. Penyebab variasi skor klip pendek belum dipastikan.
- **RAW** #2389 dan #2390 dipasang read-only, ukuran dan mtime sama sebelum dan sesudah pengujian. Tidak ada requeue, koneksi ke DB produksi, ataupun perubahan konfigurasi.

## Keputusan terhadap syarat P3

| Syarat | Status |
|---|---|
| Frame dan gate sama | Lulus pada corpus uji dan kontrol negatif |
| Selisih mean/P25 ≤0,05 | Gagal pada 10-bit dan klip pendek |
| P95 scoring membaik ≥15% | Gagal pada corpus gabungan |
| P95 job end-to-end tidak memburuk >5% | Belum diukur karena kandidat scoring gagal memenuhi syarat awal |

Tahan varian NVDEC langsung sebagai eksperimen. Tidak ada flag baru atau perubahan default. Jalur ini juga tidak dapat langsung diterapkan pada input final yang sudah di-stage menjadi FFV1. Untuk meneruskan investigasi, samakan konversi 10-bit ke 8-bit dan ulangi klip pendek dengan kontrol variasi A/A sebelum mengukur ulang performa.
