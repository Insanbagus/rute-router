# rute

Router LLM pribadi. Lu masukin base URL + API key dari platform gratisan atau trial, terus rute ngegabungin semuanya jadi satu base URL + satu API key. Kalau satu platform kena limit, request otomatis pindah ke platform lain.

Tanpa dependency, cukup Node 22 ke atas. Bisa jalan di laptop atau di VPS.

Pertama kali jalan, rute bikin `rute.config.json` sendiri: API key + admin key baru (acak), belum ada platform sama sekali. Semua platform lu tambahin sendiri dari dashboard.

## Mulai cepet (laptop)

1. Pasang Node 22 ke atas.
2. Jalanin `node rute.mjs` di folder ini (di Windows bisa dobel klik `rute.cmd`).
3. Buka http://127.0.0.1:20200/. Dari laptop sendiri dashboard ga minta admin key.
4. `node rute.mjs key` buat liat API key (buat agent) sama admin key (buat dashboard).

Mau dipakai terus atau dibuka dari luar? Pasang di VPS, lihat **Pasang di VPS** di bawah.

## Cara pakai

1. Buka dashboard. Kalau dibuka dari luar server, masuk pakai **admin key**.
2. Di kotak **Tambah platform**, tempel base URL sama API key dari platformnya, terus klik **Simpan**. rute langsung ngecek key-nya dan baca daftar model platform itu.
3. Di agent, pakai **base URL + API key kita** dari kotak **Endpoint kita**.
4. Nama model buat agent ada di tabel **Model**.

Ulangi langkah 2 buat tiap platform atau key baru. Ga perlu restart apa-apa.

**Filter model** (di atas tabel Model): kalau modelnya kebanyakan, isi kata kuncinya, misal `deepseek, glm>=5.2`. Yang masih bisa dipakai cuma model yang namanya ngandung salah satu kata itu. `glm>=5.2` artinya GLM versi 5.2 ke atas aja: `glm-5.3-flash` lolos, `glm-4.7` sama `glm-5` ga, model yang versinya ga kebaca juga ga. Format versinya angka langsung setelah `>=` (`deepseek>=4`, bukan `deepseek>=v4`). Model lain ga muncul di `/v1/models` dan ditolak kalau dipanggil, termasuk lewat `platform/model`. Berlaku buat semua platform, juga platform yang ditambah belakangan. Kosongin terus simpan buat balik ke semua model.

## Tambah platform

- **Base URL** biasanya berakhiran `/v1`, misal `https://api.contoh.com/v1`. Kalau yang ketempel alamat lengkap kayak `.../v1/chat/completions`, ujungnya dibuang otomatis. Kalau lupa `/v1`, rute nyoba nambahin sendiri.
- **API key** boleh dikosongin kalau platformnya ga butuh key.
- **Base URL yang udah ada**: key-nya ditambahin ke platform itu, terus key-key di situ dipakai gantian.
- **Key dicek dulu** ke `/models` platformnya. Kalau ditolak (401/403), key ga disimpan. Ada platform yang `/models`-nya kebuka tanpa key. Di platform kayak gitu, key yang salah baru ketahuan pas dipakai, dan statusnya jadi "key ditolak" di dashboard.
- **Opsi tambahan**:
  - **Nama**: default dari nama domain (`api.contoh.com` jadi `contoh`).
  - **Pakai model gratis aja**: cuma model yang namanya ada "free" yang dipakai, biar saldo trial ga kepotong.
  - **Model manual**: buat platform yang ga punya daftar model, atau buat nambah nama yang ga ke-list.
- **Proxy** (opsional): request ke platform ini keluar lewat proxy. Format `http://user:pass@host:port`, `host:port:user:pass` (gaya provider residential), atau `host:port` tanpa auth. Kosong = langsung, atau ikut `server.proxy` kalau yang itu diisi.
- **Cek ulang**: baca ulang daftar model platform itu.
- **Hapus**: klik dua kali (klik pertama jadi "yakin hapus?"). Di baris detail, key bisa dihapus satu-satu.

## Proxy

Request ke platform bisa dikeluarin lewat proxy: per platform, atau satu proxy global buat semua platform yang ga punya proxy sendiri.

```json
{
  "server": { "proxy": "http://user:pass@proxy.contoh.com:1337" },
  "providers": [
    {
      "id": "contoh",
      "baseUrl": "https://api.contoh.com/v1",
      "keys": ["sk-..."],
      "proxy": "host:port:user:pass"
    }
  ]
}
```

- `providers[].proxy` menang di atas `server.proxy`.
- Format yang didukung: `http://user:pass@host:port`, `https://user:pass@host:port`, `host:port:user:pass`, `host:port`.
- SOCKS belum didukung.
- Proxy dipakai buat semua request ke platform itu: baca `/models` waktu nambah platform atau cek ulang, dan request chat.
- Kredensial proxy ga pernah ditampilin di dashboard, cuma `host:port`.
- Kalau proxy-nya mati, key itu dihitung gagal dan rute pindah jalur, sama kayak error jaringan biasa.
- Tanpa dependency baru: tunnel `CONNECT`-nya pakai `node:net` / `node:tls` bawaan Node.

## Nama model gabungan

Tiap platform nulis nama model beda-beda. rute nyamain otomatis, jadi agent cukup pakai satu nama:

| di platform | nama buat agent |
|---|---|
| `deepseek/deepseek-v4.1-flash-1017-free` | `deepseek-v4.1-flash-1017` |
| `DeepSeek-V4.1-Flash-1017-Free` | `deepseek-v4.1-flash-1017` |
| `zai/glm-4.7-flash`, `glm-4-7-flash:free` | `glm-4.7-flash` |

Yang disamain: huruf besar kecil, awalan vendor (`deepseek/`), akhiran free (`-free`, `:free`), sama titik atau strip. Versi yang beda tetap dipisah, jadi `deepseek-v4.1-flash` ga digabung sama `deepseek-v4.1-flash-1017`. Kalau satu platform punya versi free dan berbayar dari model yang sama, yang dipakai versi free.

Agent boleh nulis varian mana aja (misal `DeepSeek-V4.1-Flash-1017`), hasilnya sama. Kalau mau maksa satu platform: `namaplatform/nama-asli`, misal `contoh/deepseek/deepseek-v4.1-flash-1017-free`.

`GET /v1/models` ngasih daftar nama gabungan.

## Pembagian dan limit

- **Gantian rata**: kalau satu model ada di beberapa platform, request dibagi giliran ke semuanya. Satu percakapan tetap nempel di platform + key yang sama selama 60 mnt, biar cache prompt kena.
- **Kena limit, pindah**: request yang gagal langsung dicoba di platform atau key berikutnya, sebelum jawaban mulai dikirim. Selama masih ada jalur lain, agent ga liat error-nya.
- **Lama istirahat** dibaca dari respons platform:
  - header `Retry-After`, atau `x-ratelimit-remaining: 0` plus waktu reset-nya
  - teks kayak "try again in 20s"
  - limit harian ("per day", "daily"): istirahat sampai 00:00 UTC
  - limit per jam: 1 jam. Per minggu atau bulan: 24 jam, terus dicoba lagi
  - selain itu backoff 10 dtk sampai 10 mnt
- **Sukses tapi kuota abis**: kalau header bilang sisa kuota 0, key itu langsung diistirahatin sampai reset, sebelum platformnya sempat nolak.
- **Key ditolak (401)**: istirahat 30 mnt.
- **Saldo habis (402)**: cuma model itu yang istirahat 60 mnt. Model gratis di key yang sama tetap jalan.
- **Model ga ada**: 30 mnt, buat model itu aja.
- **Error 400**: kalau model itu ada di platform lain, dicoba di sana (`retryOn400`, default 1 kali), soalnya ada platform yang nolak format tertentu. Kalau tetap 400, error-nya diterusin ke agent.
- **Semua jalur penuh**: request ngantre sampai 30 dtk. Kalau tetap ga ada yang kosong, agent dapet 429 + `Retry-After`.
- **Terjemah format**: platform format Anthropic (`/messages`) bisa dipakai agent format OpenAI, dan sebaliknya. Stream, tool call, sama thinking ikut diterjemahin.

Status tiap platform dan key (siap, atau istirahat sampai jam berapa dan kenapa) keliatan di dashboard. Status istirahat cuma disimpan di memori, jadi restart rute ngereset semuanya.

**Status 499** di log artinya agent nutup koneksi sebelum jawabannya selesai dikirim, misalnya dibatalin. Begitu platform ngirim penanda akhir (`[DONE]` atau `message_stop`), rute langsung nutup respons, jadi agent yang langsung nutup koneksi pas dapet `[DONE]` tetap kecatet 200.

## Nyambungin agent

**Format OpenAI** (OpenCode, Cline, script python, dll):

- base URL: `https://<alamat rute lu>/v1` (di laptop: `http://127.0.0.1:20200/v1`)
- API key: API key kita, bukan admin key
- model: nama dari tabel Model

**Format Anthropic**: base URL tanpa `/v1`, API key sama (lewat `x-api-key` atau `Authorization: Bearer`).

Agent yang jalan di server yang sama bisa langsung ke `http://127.0.0.1:20200/v1`, lebih cepet.

Claude Code (set di terminal tempat agent jalan, bukan di settings global):

```
ANTHROPIC_BASE_URL=https://<alamat rute lu>
ANTHROPIC_AUTH_TOKEN=<API key rute>
ANTHROPIC_MODEL=auto
```

`ANTHROPIC_MODEL=auto` butuh combo `auto` (lihat bawah). Tanpa combo, isi pakai salah satu nama dari tabel Model.

Header respons `x-rute-provider` nunjukin platform + model yang ngejawab.

### Combo `auto` (opsional)

Combo itu satu nama model yang nyoba beberapa model berurutan. Kalau satu jalur error (limit, key ditolak, saldo habis, server error, ga nyambung), langsung pindah ke jalur berikutnya sebelum jawaban mulai dikirim. Combo belum bisa diatur dari dashboard, jadi tambahin langsung di `rute.config.json` (kebaca otomatis tanpa restart):

```json
"combos": {
  "auto": {
    "strategy": "fallback",
    "targets": ["deepseek-v4.1-flash-1017", "glm-5.2", "contoh/nama-model-asli"]
  }
},
"aliases": { "*": "auto" }
```

- `targets` boleh nama gabungan dari tabel Model atau `platform/model`. Urutannya urutan nyoba.
- Nama gabungan di combo ngikutin `priority` platform (kecil = duluan), jadi platform yang paling murah bisa ditaruh di depan.
- Alias `{ "*": "auto" }`: nama model yang ga dikenal atau kefilter (misal `claude-haiku-...` dari Claude Code) dialihin ke `auto`, jadi ga dibalas 404. Model yang kefilter tetap ga pernah dipakai.
- Kalau combo-nya panjang, naikin `server.maxAttempts` (misal 12) sama `server.retryOn400` (misal 3).

Error tetap bisa nyampe ke agent kalau: stream putus setelah jawaban mulai dikirim, semua jalur gagal atau cooldown barengan, request-nya ditolak semua model, atau agent maksa satu platform (`platform/model`). Platform yang nge-hang ditunggu sampai `firstByteTimeoutMs` (120 detik) baru ditinggal.

## Pasang di VPS

Butuh VPS Ubuntu x86_64 (installer ngambil Node resmi versi linux-x64) dan akses root atau sudo. Spek kecil cukup: rute sama Caddy cuma makan sekitar 100 MB RAM.

1. Buka port TCP 80 dan 443. Cek juga firewall di console provider cloud-nya, bukan cuma di server. Port 80 dipakai Let's Encrypt buat bikin dan perpanjang sertifikat.
2. Kalau pakai domain sendiri, bikin record A ke IP VPS dulu. Kalau DNS-nya di Cloudflare, set **DNS only** (awan abu-abu): kalau di-proxy, request yang jalan lebih dari 100 detik diputus Cloudflare. Tanpa domain, installer pakai `<ip-pakai-strip>.sslip.io` yang otomatis nunjuk ke IP VPS.
3. Copy folder ini ke VPS, terus jalanin:

```
cd rute
sudo bash deploy/pasang-vps.sh <IP publik VPS> [domain]
```

4. Liat key-nya:

```
sudo runuser -u rute -- env RUTE_CONFIG=/var/lib/rute/rute.config.json /opt/rute/node/bin/node /opt/rute/app/rute.mjs key
```

5. Buka `https://<domain atau sslip.io>/`, masuk pakai admin key, terus tambah platform.

Kalau file-nya sempet lewat Windows dan installer error aneh (`$'\r'`), buang CRLF dulu: `sed -i "s/\r$//" deploy/*`.

| apa | di mana |
|---|---|
| kode | `/opt/rute/app` |
| Node khusus rute | `/opt/rute/node` |
| config + key | `/var/lib/rute/rute.config.json` (izin 600, user `rute`) |
| log request | `/var/lib/rute/data/logs` |
| service | `systemctl status rute` |
| HTTPS | Caddy (`/etc/caddy/Caddyfile`), sertifikat Let's Encrypt otomatis |

rute cuma dengerin `127.0.0.1:20200`, jadi dari internet cuma bisa lewat Caddy (HTTPS). Di VPS, dashboard selalu minta admin key, termasuk dari dalam server sendiri (`localAdmin: false`), soalnya "localhost" di VPS itu semua program yang jalan di situ.

Kalau `/etc/caddy/Caddyfile` udah ada isinya dan bukan bikinan rute, installer ga nimpa. Tambahin sendiri blok `__HOST__ { ... }` dari `deploy/Caddyfile` (ganti `__HOST__` pakai domain lu), terus `sudo systemctl reload caddy`.

Perintah di VPS:

```
systemctl status rute            status
sudo journalctl -u rute -f       log langsung
sudo systemctl restart rute      restart
```

**Update kode**: ganti `rute.mjs`, `dashboard.html`, sama `deploy/` di folder tadi pakai versi baru, terus jalanin installer lagi dengan argumen yang sama. Installer aman dijalanin ulang. Config, platform, sama key yang udah ada ga disentuh.

Restart rute ga mutus request yang lagi jalan:

- Installer nunggu momen ga ada request yang lagi jalan ke platform (maks 120 detik), baru restart.
- Waktu berhenti, rute ga nerima koneksi baru dan nyelesaiin request yang masih jalan dulu (maks 60 detik). Ini juga berlaku buat `systemctl restart rute`.
- Selama itu Caddy nahan request baru dan nyoba lagi sampai rute nyala (`lb_try_duration`, maks 75 detik), jadi agent cuma kena jeda, bukan 502.

Stream yang lebih lama dari 60 detik pas restart tetap keputus. Agent yang langsung ke `127.0.0.1:20200` (tanpa Caddy) bisa kena tolak sebentar pas restart.

Kalau test pakai script python `urllib`, set User-Agent sendiri. Beberapa platform (yang di belakang Cloudflare) nolak User-Agent bawaan `Python-urllib`, terus key-nya malah diistirahatin rute karena dikira ditolak.

## Config (buat yang mau ngulik)

Semua bisa diatur dari dashboard, kecuali combo, alias, sama `priority`. Kalau `rute.config.json` diedit langsung, perubahannya kebaca otomatis tanpa restart. Kalau JSON-nya rusak, rute tetap pakai config lama.

Field platform (`providers[]`):

| field | arti |
|---|---|
| `id` | nama pendek platform |
| `baseUrl` | sampai `/v1` |
| `format` | `openai` atau `anthropic`, kebaca otomatis |
| `keys` | daftar key, dipakai gantian |
| `anonymous` | `true` kalau ga butuh key |
| `freeOnly` | `true` = cuma model "free" |
| `models` | daftar model dari platform (diisi otomatis) |
| `rename` | `{ "nama-buat-agent": "nama-di-platform" }` |
| `limits` | `{ "rpm": 20, "concurrency": 2 }`, per key |
| `priority` | urutan platform (kecil = duluan, default 100). Kepake di `strategy` = `fallback` dan di combo |
| `price` | USD per 1 juta token (`in`, `cacheRead`, `cacheWrite`, `out`, `perRequest`), buat estimasi biaya |
| `maxTokensCap` | batasi `max_tokens` |
| `headers`, `extraBody` | header atau field body tambahan |
| `enabled` | `false` = matiin tanpa hapus |
| `proxy` | egress lewat proxy (opsional), lihat bagian Proxy |

`server`: `publicUrl`, `apiKeys`, `adminKey`, `proxy` (egress global, opsional), `localAdmin` (true), `modelFilter` (`["deepseek", "glm"]`, kosong = semua model), `strategy` (`roundrobin` atau `fallback`), `retryOn400` (1), `stickyMinutes` (60), `logDays` (14), `queueTimeoutMs` (30000), `firstByteTimeoutMs` (120000), `nonStreamTimeoutMs` (290000), `maxAttempts` (6), `maxTriesPerTarget` (2), `host`, `port`. Ganti `host` atau `port` baru berlaku setelah restart.

`combos` (`{ "nama": { "strategy": "fallback", "targets": ["platform/model", "nama-gabungan"] } }`) sama `aliases` (`{ "nama": "combo atau model" }`, boleh pakai `*` di akhir) buat yang mau ngatur urutan sendiri. Alias cuma dipakai kalau namanya ga punya jalur sama sekali.

## Perintah

```
node rute.mjs                  jalanin server
node rute.mjs key              API key (buat agent) + admin key (buat dashboard)
node rute.mjs check [platform] tes key platform ke /models (--all buat semua key)
node rute.mjs ping [model]     1 request kecil lewat server yang lagi jalan (--anthropic)
node test/selftest.mjs         41 tes pakai platform palsu
node test/e2e-claude.mjs       tes pakai Claude Code beneran ke platform palsu (butuh `claude` terpasang)
```

## Keamanan

- API key kita dipakai agent. Admin key dipakai dashboard (tambah atau hapus platform). Dua-duanya acak 144 bit.
- `rute.config.json` nyimpen semua key (punya rute dan punya platform) dalam bentuk teks biasa. Jangan dibagi, jangan di-commit, jangan ditaruh di folder yang ke-sync cloud (OneDrive dll). Kalau mau bagi rute ke orang lain, bagi kodenya aja, tanpa `rute.config.json` sama folder `data/`.
- Log nyatet token, status, sama jalurnya. Isi prompt ga disimpan.
- Masukin key dari akun lu sendiri aja.

## Belum ada

- Login OAuth atau akun langganan. Baru platform yang pakai API key.
- Endpoint `/v1/responses` (OpenAI Responses API) sama embeddings.
- Ngatur combo, alias, sama `priority` dari dashboard. Sekarang masih lewat edit `rute.config.json`.
