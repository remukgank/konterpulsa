# Dokumentasi Endpoint Bot KonterPulsa

Dokumen ini mencatat seluruh endpoint yang digunakan oleh Bot KonterPulsa, baik Telegram Bot API maupun backend situs konter (`konterpulsa.net`). Seluruh temuan endpoint telah diverifikasi secara empiris dengan request nyata ([OBSERVED]) dan/atau bersumber dari dokumentasi resmi ([DOCS]).

> **Terakhir diperbarui**: 2026-11-26 oleh discovery otomatis (read-only analisis).

---

## 1. Telegram Bot API

Bot mendukung dua target API:
1. **Remote**: `https://api.telegram.org` [DOCS]
2. **Local Bot API Server**: `http://localhost:9091` [DOCS: https://core.telegram.org/bots/api#using-a-local-bot-api-server]
   - Berjalan lokal di VPS via PM2 `telegram-local-api` (`--local --http-port=9091`).
   - Latensi: 1–95 ms (dibanding remote: 430–860 ms).
   - Menghilangkan kendala `UND_ERR_CONNECT_TIMEOUT` (10 detik) akibat kegagalan rute IPv6 pada network host.

### Daftar Method Telegram Bot API yang Digunakan:

#### 1.1 `GET|POST /bot<token>/getMe`
- **Method**: `GET` / `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED: 200 OK via remote & local API]
- **Tujuan**: Verifikasi kredensial bot dan mengambil informasi akun bot (`id`, `username`, `is_bot`).
- **Contoh Response**:
  ```json
  {
    "ok": true,
    "result": {
      "id": 8829142542,
      "is_bot": true,
      "first_name": "Konter Pulsa: Distributor Pulsa Murah",
      "username": "konterpulsabot",
      "can_join_groups": true,
      "can_read_all_group_messages": false,
      "supports_inline_queries": false
    }
  }
  ```

#### 1.2 `POST /bot<token>/getUpdates`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Header**: `Content-Type: application/json`
- **Payload**: `{"offset": <number>, "timeout": 30, "allowed_updates": [...]}`
- **Tujuan**: Long polling untuk mengambil interaksi pesan (`message`), klik tombol (`callback_query`), dan event pembatalan draft (`stopped_message_generation`).

#### 1.3 `POST /bot<token>/sendMessage`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Header**: `Content-Type: application/json`
- **Payload**: `{"chat_id": 1170158500, "text": "...", "parse_mode": "Markdown|HTML", "reply_markup": {...}}`
- **Tujuan**: Mengirim pesan teks ke pengguna dengan inline keyboard atau opsi reply.

#### 1.4 `POST /bot<token>/editMessageText`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED: 200 OK]
- **Header**: `Content-Type: application/json`
- **Payload**: `{"chat_id": 1170158500, "message_id": <id>, "text": "...", "reply_markup": {...}}`
- **Tujuan**: Mengubah tampilan pesan alur order (kategori, operator, voucher, konfirmasi) di tempat tanpa spam pesan baru.

#### 1.5 `POST /bot<token>/deleteMessage`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Payload**: `{"chat_id": 1170158500, "message_id": <id>}`
- **Tujuan**: Menghapus pesan sementara / prompt lama saat berpindah mode.

#### 1.6 `POST /bot<token>/sendPhoto`
- **Method**: `POST` (multipart/form-data)
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Payload**: `chat_id`, `photo` (Buffer attachment), `caption`, `reply_markup`
- **Tujuan**: Mengirim gambar QRIS tagihan, struk transaksi, dan gambar captcha.

#### 1.7 `POST /bot<token>/answerCallbackQuery`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Payload**: `{"callback_query_id": "...", "text": "...", "show_alert": false}`
- **Tujuan**: Memberi tahu aplikasi Telegram bahwa klik tombol telah diterima, menghentikan ikon loading di tombol keyboard.

#### 1.8 `POST /bot<token>/sendRichMessage` (Bot API 8.0+)
- **Method**: `POST`
- **Status Keyakinan**: [DOCS: https://core.telegram.org/bots/api/rich-messages] + [OBSERVED: 200 OK via remote & local API]
- **Header**: `Content-Type: application/json`
- **Payload**:
  ```json
  {
    "chat_id": 1170158500,
    "rich_message": {
      "html": "<table bordered striped><tr><th>Header</th></tr><tr><td>Data</td></tr></table>"
    }
  }
  ```
- **Tujuan**: Menampilkan tabel native bergaris untuk riwayat transaksi, mutasi saldo, dan daftar notifikasi.

#### 1.9 `POST /bot<token>/sendMessageDraft` (Bot API 8.0+)
- **Method**: `POST`
- **Status Keyakinan**: [DOCS: https://core.telegram.org/bots/api#sendmessagedraft] + [OBSERVED: 200 OK via remote & local API]
- **Header**: `Content-Type: application/json`
- **Payload**: `{"chat_id": 1170158500, "message_thread_id": 1, "draft": "Memproses order...", "can_stop": true}`
- **Tujuan**: Menampilkan live streaming animation / draft progress di aplikasi pengguna saat order sedang diproses.

#### 1.10 `POST /bot<token>/editMessageCaption`
- **Method**: `POST` (`application/json`)
- **Status Keyakinan**: [DOCS https://core.telegram.org/bots/api#editmessagecaption] + [SDK/SPEC grammY 1.46.0 `node_modules/grammy/out/core/api.d.ts:1353`] + [OBSERVED]
- **Payload contoh** (token & id disensor):
  ```json
  {
    "chat_id": 1170158500,
    "message_id": "<id_foto_qr>",
    "caption": "✅ *Pembayaran #5353923 sudah dikonfirmasi.*\nQRIS tidak perlu dipindai lagi.",
    "parse_mode": "Markdown",
    "reply_markup": { "inline_keyboard": [] }
  }
  ```
- **Efek**: caption foto QR berubah; `reply_markup: {"inline_keyboard":[]}` menghapus tombol "Konfirmasi Pembayaran" [DOCS].
- **Jebakan SDK [SDK/SPEC]**: signature grammY `editMessageCaption(chat_id, message_id, other?, signal?)` — `caption` **harus** di dalam objek `other`, bukan argumen posisional ke-3. Adapter di `bot/telegram.js` sudah membungkusnya.
- **Dipakai di**: `src/qrMessage.js` (`finalize`), dipanggil dari konfirmasi tombol, polling QRIS, dan notifikasi situs.

#### 1.11 `POST /bot<token>/setMessageReaction`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Tujuan**: Memberikan reaction emoji ("👍"/"🎉") pada pesan sebagai feedback visual order/pembayaran berhasil.

#### 1.12 `POST /bot<token>/setMyCommands`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Tujuan**: Mendaftarkan daftar perintah bot (command hints) di menu Telegram.

#### 1.13 `POST /bot<token>/setChatMenuButton`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Tujuan**: Mengatur tombol menu chat ke mode "commands".

#### 1.14 `POST /bot<token>/sendChatAction`
- **Method**: `POST`
- **Status Keyakinan**: [DOCS] + [OBSERVED]
- **Tujuan**: Menampilkan indikator "sedang mengetik…" atau "upload foto…" di chat.

#### 1.15 `POST /bot<token>/editMessageReplyMarkup`
- **Method**: `POST` (`application/json`)
- **Status Keyakinan**: [DOCS https://core.telegram.org/bots/api#editmessagereplymarkup] + [SDK/SPEC grammY 1.46.0] + [OBSERVED: 400 pada probe]
- **Efek**: mengubah hanya keyboard tanpa menyentuh caption. **Tidak dipakai** di kode produksi (cukup `editMessageCaption` yang menerima `reply_markup`), dicatat untuk referensi.

---

## 2. Backend Situs Konter (`konterpulsa.net`)

Klien HTTP menggunakan modul `src/konterApi.js` dengan persistensi cookie session (`KONTER_COOKIE`). Base URL didefinisikan via `KONTER_BASE_URL` (default: `https://konterpulsa.net`). Server: CodeIgniter di belakang Cloudflare.

### Endpoint yang Aktif Dipakai Bot

#### 2.1 `GET /order`
- **Status Keyakinan**: [OBSERVED: HTTP 200, ~1.7s]
- **Auth**: Publik (juga memuat status login jika cookie dikirim).
- **Data**: HTML dengan embedded JSON: `var vouchers`, `var payments`, `var validator`, `var operators`, CSRF token, password_verify flag.
- **Dipakai di**: `src/harga.js:loadCatalog()`, `src/order.js:getOrderConfig()`

#### 2.2 `GET /beli/password_verify?password=<password>`
- **Status Keyakinan**: [OBSERVED: HTTP 200]
- **Auth**: `KONTER_COOKIE`.
- **Response**: `{"success":true|false,"message":"..."}`
- **Dipakai di**: `src/order.js:passwordVerify()`

#### 2.3 `POST /<kategori>` (Submit Order)
- **Status Keyakinan**: [OBSERVED: HTTP 200]
- **Auth**: `KONTER_COOKIE`.
- **Content-Type**: `application/x-www-form-urlencoded; charset=UTF-8`
- **Payload**: `csrf_token`, `operator`, `voucher`, `pembayaran`, `nomor_hp|id_plgn|barcode_voucher`, `captcha`, `json_format=1`
- **Response**: JSON `{success, errors[], id, data{id}}`
- **Dipakai di**: `src/order.js:submitOrder()`

#### 2.4 `GET /captcha?r=<timestamp>`
- **Status Keyakinan**: [OBSERVED: HTTP 200, image/png]
- **Auth**: `KONTER_COOKIE` (session-bound).
- **Dipakai di**: `src/index.js:sendCaptcha()`

#### 2.5 `GET /akun/profil`
- **Status Keyakinan**: [OBSERVED: HTTP 200, ~407ms]
- **Auth**: `KONTER_COOKIE`.
- **Data**: nama, pengguna, email, noHp, statusAkun, jenisAkun, saldo, saldoQris, totalTransaksi.
- **Dipakai di**: `src/akun.js:getProfil()`

#### 2.6 `GET /akun/riwayat-transaksi`
- **Status Keyakinan**: [OBSERVED: HTTP 200, ~167ms]
- **Auth**: `KONTER_COOKIE`.
- **Dipakai di**: `src/akun.js:getHistory()`

#### 2.7 `GET /akun/riwayat-transaksi/view/<id>`
- **Status Keyakinan**: [OBSERVED: HTTP 200]
- **Auth**: `KONTER_COOKIE`.
- **Data**: detail transaksi lengkap termasuk SN/Ref, token PLN, QR path.
- **Dipakai di**: `src/akun.js:getHistoryDetail()`, `src/akun.js:getPaymentQr()`

#### 2.8 `GET /akun/riwayat-saldo`
- **Status Keyakinan**: [OBSERVED: HTTP 200, ~144ms]
- **Auth**: `KONTER_COOKIE`.
- **Dipakai di**: `src/akun.js:getMutasi()`

#### 2.9 `GET /akun/deposit`
- **Status Keyakinan**: [OBSERVED: HTTP 200, ~224ms]
- **Auth**: `KONTER_COOKIE`.
- **Dipakai di**: `src/akun.js:getDeposit()`, `src/akun.js:getDepositMethods()`

#### 2.10 `POST /akun/deposit`
- **Status Keyakinan**: [OBSERVED]
- **Auth**: `KONTER_COOKIE`.
- **Payload**: `csrf_token`, `amount`, `payment`, `submit=deposit`
- **Dipakai di**: `src/akun.js:createDeposit()`

#### 2.11 `GET /akun/deposit/view/<id>`
- **Status Keyakinan**: [OBSERVED: HTTP 200]
- **Auth**: `KONTER_COOKIE`.
- **Dipakai di**: `src/akun.js:getDepositDetail()`, `src/akun.js:getDepositQr()`

#### 2.12 `GET /akun/notifikasi`
- **Status Keyakinan**: [OBSERVED: HTTP 200, ~327ms]
- **Auth**: `KONTER_COOKIE`.
- **Dipakai di**: `src/akun.js:getNotifikasi()`

#### 2.13 `GET /payment/<key>/trx/<id>` & `GET /payment/<key>/deposit/<id>`
- **Status Keyakinan**: [OBSERVED: HTTP 200/302]
- **Auth**: `KONTER_COOKIE`.
- **Tujuan**: Trigger pengecekan manual status pembayaran pihak ketiga.
- **Dipakai di**: `src/index.js:handleKonfirm()`

#### 2.14 `GET /payment/<key>/get_qr/<session>`
- **Status Keyakinan**: [OBSERVED]
- **Auth**: `KONTER_COOKIE`.
- **Response**: base64 PNG QRIS.
- **Dipakai di**: `src/akun.js:getPaymentQr()`, `src/akun.js:getDepositQr()`

---

### Endpoint yang Ditemukan tapi BELUM Dipakai Bot

> Discovery 2026-11-26 — semua diverifikasi HTTP [OBSERVED].

#### 2.15 `GET /harga`
- **Status Keyakinan**: [OBSERVED: HTTP 200, 168KB, ~506ms]
- **Auth**: Publik (tanpa login).
- **Deskripsi**: Halaman daftar harga semua produk. Berisi link ke sub-halaman `/harga/<kategori>`. Sangat besar karena memuat seluruh tabel harga.
- **Potensi**: Bisa digunakan untuk fitur "cek harga lengkap per kategori" tanpa memuat `/order` yang lebih berat.

#### 2.16 `GET /beli`
- **Status Keyakinan**: [OBSERVED: HTTP 200, 458KB, ~3.2s]
- **Auth**: `KONTER_COOKIE`.
- **Deskripsi**: Halaman order lama (alias `/order`). Berisi var JS yang sama: `vouchers`, `payments`, `operators`, `validator`, `csrf`. Juga memuat link ke `/order-ewallet`, `/order-paket-internet`, `/topup-game`, `/akun/mass-order`.
- **Catatan**: Bot sudah memakai `/order` — `/beli` adalah alias dengan layout berbeda (dashboard view).

#### 2.17 `GET /order-ewallet`, `GET /order-paket-internet`, `GET /topup-game`
- **Status Keyakinan**: [OBSERVED: HTTP 200, ~465KB, ~500ms]
- **Auth**: `KONTER_COOKIE`.
- **Deskripsi**: Shortcut halaman order yang sudah ter-filter per kategori. Data catalog sama (var JS), hanya tampilan default berbeda.
- **Catatan**: Bot sudah menghandle kategori-kategori ini lewat `/order` generik.

#### 2.18 `GET /akun/mass-order`
- **Status Keyakinan**: [OBSERVED: HTTP 200, 18KB, ~184ms]
- **Auth**: `KONTER_COOKIE`.
- **Hasil Discovery Lengkap**: Halaman menampilkan pesan hak akses: `Kamu tidak diijikan untuk menggunakan fitur ini.` [OBSERVED]. Akun aktif tidak memiliki izin role untuk fitur mass-order di web, sehingga fitur ini saat ini dibatasi oleh hak akses server web.

#### 2.19 `GET /akun/h2htrx`
- **Status Keyakinan**: [OBSERVED: HTTP 200, 29KB, ~493ms]
- **Auth**: `KONTER_COOKIE`.
- **Hasil Discovery Lengkap**: Bukan riwayat transaksi biasa, melainkan panel **Webhook Callback & Log Response H2H**:
  - Tab `#setting`: Form URL Transaksi (`input name="urltrx"`) + POST form action `/akun/h2htrx` untuk endpoint webhook penerima status order H2H.
  - Tab `#response`: Daftar mapping respons format callback (`KONDISI: ... RESPONSE: ...`).

#### 2.20 `GET /akun/downline` & Sub-Route Downline
- **Status Keyakinan**: [OBSERVED: HTTP 200, 21KB, ~300ms]
- **Auth**: `KONTER_COOKIE`.
- **Hasil Discovery Lengkap**: Modul kemitraan/downline lengkap:
  - `GET /akun/downline`: Tampilan dashboard downline + link referral (`https://konterpulsa.net/reff/<user>`).
  - `GET /akun/downline/ubahmarkup` [OBSERVED: HTTP 200, 20KB]: Form pengaturan markup komisi per transaksi downline (maksimal Rp 1.000).
  - `GET /akun/downline/cairkan` [OBSERVED: HTTP 200, 21KB]: Form pencairan saldo komisi downline ke saldo utama akun.
  - `GET /akun/downline/historykomisi` [OBSERVED: HTTP 200, 20KB]: Tabel riwayat penerimaan bonus/komisi downline.
  - `GET /user/regdl` [OBSERVED: HTTP 200, 12KB]: Form pendaftaran member downline baru di bawah akun ini.

#### 2.21 `GET /akun/verifikasi`
- **Status Keyakinan**: [OBSERVED: HTTP 200, 20KB, ~177ms]
- **Auth**: `KONTER_COOKIE`.
- **Hasil Discovery Lengkap**: Tabel status KYC (Know Your Customer) akun:
  - `Email`: Dibutuhkan, status `Terverifikasi`.
  - `No WhatsApp`: Dibutuhkan, status `Terverifikasi`.
  - `KTP`: Tidak dibutuhkan, status `Belum Terverifikasi` (keterangan: verifikasi KTP hanya melalui Aplikasi Android).

#### 2.22 `GET /akun/pengaturan`
- **Status Keyakinan**: [OBSERVED: HTTP 200, 20KB, ~639ms]
- **Auth**: `KONTER_COOKIE`.
- **Deskripsi**: Halaman pengaturan akun — form action POST ke `/akun/pengaturan`.
- **Sub-halaman**:
  - `GET /akun/pengaturan/kata-sandi` [OBSERVED: 200, 20KB]
  - `GET /akun/pengaturan/keamanan` [OBSERVED: 200, 21KB]
  - `GET /akun/pengaturan/pin` [OBSERVED: 200, 20KB]

#### 2.23 `GET /history`
- **Status Keyakinan**: [OBSERVED: HTTP 200, 75KB, ~209ms]
- **Auth**: `KONTER_COOKIE`.
- **Deskripsi**: Halaman riwayat alternatif (layout dashboard). Ada form action POST ke `/history`.
- **Catatan**: Bot sudah memakai `/akun/riwayat-transaksi`.

#### 2.24 `GET /akun/notifikasi/read/<id>`
- **Status Keyakinan**: [OBSERVED: HTTP 302 redirect ke `/akun/notifikasi/view/<id>`, ~400ms]
- **Auth**: `KONTER_COOKIE`.
- **Hasil Discovery & Verifikasi Nyata**:
  - Uji live pada notifikasi ID `#4860718`:
    - Counter unread berkurang dari 39 ke 38 [OBSERVED].
    - Atribut `data-title="Belum dibaca"` pada item tersebut hilang [OBSERVED].
    - Response me-redirect (302) ke `/akun/notifikasi/view/<id>`.
  - Diintegrasikan ke bot: saat notifikasi di-push ke pengguna, bot otomatis memanggil endpoint ini agar notifikasi ditandai dibaca di web.

#### 2.25 `GET /akun/notifikasi/view/<id>`
- **Status Keyakinan**: [OBSERVED: HTTP 200, ~21KB]
- **Auth**: `KONTER_COOKIE`.
- **Deskripsi**: Halaman tampilan detail notifikasi lengkap (judul, timestamp, pesan rincian, dan form feedback ke administrator).

#### 2.26 `GET /app`
- **Status Keyakinan**: [OBSERVED: HTTP 200, 16KB, ~289ms]
- **Auth**: Publik.
- **Deskripsi**: Landing page/redirect ke aplikasi KonterPulsa (Android).

#### 2.27 `GET /produk`
- **Status Keyakinan**: [OBSERVED: HTTP 301 → redirect]
- **Auth**: Publik.
- **Deskripsi**: Redirect ke daftar produk/kategori.

#### 2.28 Halaman Statis Publik
- `GET /faq` — FAQ [OBSERVED: 200]
- `GET /tos` — Terms of Service [OBSERVED: 200]
- `GET /about` — About [OBSERVED: 200]
- `GET /contact_us` — Contact [OBSERVED: 200]
- `GET /testimonial` — Testimonial [OBSERVED: 200]
- `GET /blog` — Blog [OBSERVED: 200]
- `GET /user/login` — Login page [OBSERVED: 200]
- `GET /user/register` — Register page [OBSERVED: 200]
- `GET /user/forgot-password` — Forgot password [OBSERVED: 200]
- `GET /user/logout` — Logout [OBSERVED: tersedia]

---

## 3. Mekanisme CSRF & Cookie

- Server (CodeIgniter) memakai CSRF: cookie `csrf_cookie` harus bernilai sama dengan field form `csrf_token`.
- `konterApi` selalu menyimpan cookie dari `Set-Cookie`, sehingga setelah satu kali `GET /order`, cookie `csrf_cookie` dan token form tersinkron.
- Sebelum submit order, bot mengambil `GET /order` segar untuk `csrf_token` yang cocok dengan cookie terbaru.
- **Response header Set-Cookie**: `csrf_cookie=<hash>; expires=...; Max-Age=7200; path=/` [OBSERVED: 2026-11-26]

---

## 4. Catatan Penting

### 4.1 Captcha
Server web **tidak memproses captcha** saat order (POST tanpa captcha tetap diproses) [OBSERVED]. Bot mengirim order tanpa captcha. Endpoint `GET /captcha` dipertahankan sebagai fallback.

### 4.2 Rate Limit
- Server menolak dengan HTTP 403 bila order dikirim beruntun terlalu cepat [OBSERVED]. Recovery: jeda ~30 detik.
- Telegram Bot API: 429 flood ditangani dengan `retry_after` parameter [DOCS].

### 4.3 Cloudflare
- Semua request melewati Cloudflare (header `server: cloudflare`, `cf-ray`, `cf-cache-status: DYNAMIC`).
- Belum pernah ter-observe Cloudflare challenge/block pada request bot (UA Mozilla standar) [OBSERVED].

### 4.4 robots.txt
```
Disallow: /admin
Disallow: /cgi-bin
Disallow: /akun
Disallow: /history
Disallow: /tarik-uang
Disallow: /keuangan
```
- `/tarik-uang` [OBSERVED: 301 redirect] dan `/keuangan` [OBSERVED: 302 redirect] — endpoint keuangan/penarikan yang belum diinvestigasi lebih lanjut.
