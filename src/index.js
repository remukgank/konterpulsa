"use strict";

const { initBot, isAllowed, guard, reply, inlineButtons, removeKeyboard, startStream, stopStream } = require("../bot/telegram");
const { loadCatalog, searchProducts, formatHarga } = require("./harga");
const akun = require("./akun");
const order = require("./order");
const ledger = require("./ledger");
const depLedger = require("./depLedger");
const { generateStruk, roundSell, formatRp } = require("./struk");
const { getBuffer, request } = require("./konterApi");
const { BASE_URL, LOADED_FROM_FILE, PASSWORD } = require("./config");
const util = require("./util");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const { fmt, escHtml, escMd, statusIcon, isPendingStatus, tgTimeCell, checkNomorPrefix, formatHargaCompact, voucherBtnLabel } = util;
const { createQrMessageTracker } = require("./qrMessage");

const bot = initBot();

const BOT_COMMANDS = [
  { command: "start", description: "Mulai / sapaan" },
  { command: "menu", description: "Menu utama" },
  { command: "order", description: "Mulai transaksi" },
  { command: "harga", description: "Cari produk & harga" },
  { command: "riwayat", description: "Riwayat transaksi" },
  { command: "deposit", description: "Deposit / top-up saldo" },
  { command: "saldo", description: "Cek saldo (admin)" },
  { command: "mutasi", description: "Mutasi saldo (admin)" },
  { command: "notifikasi", description: "Notifikasi order (admin)" },
  { command: "batal", description: "Batalkan proses" },
  { command: "help", description: "Bantuan" },
];
bot.setMyCommands(BOT_COMMANDS).catch((e) => console.log("[CMD] setMyCommands gagal:", e.message));
bot.setChatMenuButton({ menu_button: { type: "commands" } }).catch((e) => console.log("[CMD] setChatMenuButton gagal:", e.message));
bot.on("stopped_message_generation", (upd) => {
  const s = upd && upd.stopped_message_generation;
  if (s) {
    stopStream(s.draft_id);
    console.log("[STREAM] draft", s.draft_id, "dihentikan user");
  }
});

const states = new Map();
const STATE_TTL = 30 * 60 * 1000; // 30 minutes
const STATE_CLEANUP_INTERVAL = 5 * 60 * 1000; // 5 minutes

function cleanupStates() {
  const now = Date.now();
  for (const [chatId, st] of states.entries()) {
    if (st.updatedAt && now - st.updatedAt > STATE_TTL) {
      states.delete(chatId);
    }
  }
  qrMessages.prune(now);
}

setInterval(cleanupStates, STATE_CLEANUP_INTERVAL);

const rateLimits = new Map();
const RATE_LIMIT_WINDOW = 1000; // 1 second
const RATE_LIMIT_MAX = 3; // max 3 requests per window

function isRateLimited(chatId) {
  const now = Date.now();
  const timestamps = rateLimits.get(chatId) || [];
  const recent = timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW);
  if (recent.length >= RATE_LIMIT_MAX) return true;
  recent.push(now);
  rateLimits.set(chatId, recent);
  return false;
}

bot.on("message", (msg) => {
  const chatId = msg.chat && msg.chat.id;
  const txt = (msg.text || "").replace(/\n/g, " ");
  console.log(`[MSG] chat=${chatId} ${JSON.stringify(txt)}`);
});

bot.on("callback_query", (q) => {
  const chatId = q.message && q.message.chat && q.message.chat.id;
  console.log(`[CB] chat=${chatId} data=${JSON.stringify(q.data)}`);
});

function getState(chatId) {
  if (!states.has(chatId)) states.set(chatId, {});
  const st = states.get(chatId);
  st.updatedAt = Date.now();
  return st;
}

function clearState(chatId) {
  // Clear QRIS polls if any
  if (QRIS_POLLS[chatId]) {
    clearTimeout(QRIS_POLLS[chatId].timer);
    delete QRIS_POLLS[chatId];
  }
  states.delete(chatId);
}

function clearDep(chatId) {
  const st = states.get(chatId);
  if (st) {
    delete st.dep;
    delete st.depStep;
    delete st.depMsg;
  }
}

async function depEdit(msg, st, text, rows) {
  if (!st) st = getState(msg.chat.id);
  const kb =
    rows && rows.length
      ? inlineButtons(rows).reply_markup
      : { inline_keyboard: [] };
  const body = { parse_mode: "Markdown", reply_markup: kb };
  if (!st.depMsg) {
    const sent = await reply(msg, text, body);
    st.depMsg = sent.message_id;
    return sent;
  }
  try {
    return await bot.editMessageText(msg.chat.id, st.depMsg, text, body);
  } catch (e) {
    const desc = ((e && (e.description || e.message)) || "").toLowerCase();
    if (desc.includes("not modified")) return null;
    const sent = await reply(msg, text, body);
    st.depMsg = sent.message_id;
    return sent;
  }
}

async function depNew(msg, st, text, rows) {
  if (!st) st = getState(msg.chat.id);
  const kb =
    rows && rows.length
      ? inlineButtons(rows).reply_markup
      : { inline_keyboard: [] };
  if (st.depMsg) await bot.deleteMessage(msg.chat.id, st.depMsg).catch(() => {});
  const body = { parse_mode: "Markdown", reply_markup: kb, reply_to_message_id: msg.message_id };
  let sent;
  try {
    sent = await reply(msg, text, body);
  } catch (e) {
    sent = await bot.sendMessage(msg.chat.id, text, { reply_markup: kb, reply_to_message_id: msg.message_id });
  }
  st.depMsg = sent.message_id;
  return sent;
}

async function flowEdit(msg, st, text, rows) {
  if (!st) st = getState(msg.chat.id);
  const kb =
    rows && rows.length
      ? inlineButtons(rows).reply_markup
      : { inline_keyboard: [] };
  const body = { parse_mode: "Markdown", reply_markup: kb };
  if (!st.flowMsg) {
    const sent = await reply(msg, text, body);
    st.flowMsg = sent.message_id;
    return sent;
  }
  try {
    return await bot.editMessageText(msg.chat.id, st.flowMsg, text, body);
  } catch (e) {
    const desc = ((e && (e.description || e.message)) || "").toLowerCase();
    if (desc.includes("not modified")) return null;
    const sent = await reply(msg, text, body);
    st.flowMsg = sent.message_id;
    return sent;
  }
}

async function flowNewRich(msg, st, html, fallback, rows) {
  if (!st) st = getState(msg.chat.id);
  const kb =
    rows && rows.length
      ? inlineButtons(rows).reply_markup
      : { inline_keyboard: [] };
  if (st.flowMsg) await bot.deleteMessage(msg.chat.id, st.flowMsg).catch(() => {});
  const opts = { parse_mode: "Markdown", reply_markup: kb, reply_to_message_id: msg.message_id };
  const sent = await bot.sendRichMessage(msg.chat.id, html, fallback, opts);
  st.flowMsg = sent.message_id;
  return sent;
}

function chatAction(chatId, action = "typing") {
  return bot.sendChatAction(chatId, action).catch(() => {});
}

async function showBusy(msg, st, label) {
  if (!st) st = getState(msg.chat.id);
  const text = "⏳ " + label + "…";
  const body = { parse_mode: "Markdown" };
  if (st.flowMsg) {
    return bot.editMessageText(msg.chat.id, st.flowMsg, text, body).catch(() => {});
  }
  if (st.depMsg) {
    return bot.editMessageText(msg.chat.id, st.depMsg, text, body).catch(() => {});
  }
  return reply(msg, text, body).catch(() => {});
}

function orderCatLabel(st, key) {
  const c = (st.cfg.categories || []).find((x) => x.key === key);
  return (c && c.label ? c.label.trim() : key) || String(key || "");
}

function orderTableHtml(title, pairs) {
  return (
    "<b>" + escHtml(title) + "</b>\n<table bordered>" +
    pairs.map(([k, v]) => "<tr><th>" + escHtml(k) + "</th><td>" + escHtml(v) + "</td></tr>").join("") +
    "</table>"
  );
}

function orderTableFallback(title, pairs) {
  return "*" + title + "*\n" + pairs.map(([k, v]) => k + ": " + fmt(v)).join("\n");
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out.length ? out : [[]];
}

function userName(msg) {
  const u = msg && msg.from;
  if (!u) return "";
  return u.username ? "@" + u.username : [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
}

const QRIS_POLLS = {};

/* ===== Satu pesan status per transaksi (anti-spam) =====
 * STATUS_MSG: "chatId:trx" -> { msgId, text, at }  (pesan status yang di-edit, bukan dikirim baru)
 * CONFIRM_STATE: "chatId:trx" -> { at }            (cooldown tekan tombol konfirmasi)
 * ACKED_QUERIES: callback query yang sudah dijawab sendiri lewat ackWithToast(). */
const STATUS_MSG = new Map();
const CONFIRM_STATE = new Map();
const ACKED_QUERIES = new Set();
const STATUS_TTL_MS = 24 * 60 * 60 * 1000;

/* Foto QR punya lifecycle sendiri: disimpan saat dikirim, caption-nya diubah
 * dan tombol konfirmasinya dihapus begitu transaksi mencapai status akhir. */
const qrMessages = createQrMessageTracker(bot, { log: (...a) => console.log(...a) });

function statusKey(chatId, trx) {
  return String(chatId) + ":" + String(trx);
}

function trackQr(chatId, trx, sent) {
  const msgId = qrMessages.track(chatId, trx, sent);
  if (msgId) console.log("[QRMSG] simpan foto QR #" + trx + " chat=" + chatId + " msg=" + msgId);
  return msgId;
}

function finalizeQr(chatId, trx, caption) {
  return qrMessages.finalize(chatId, trx, caption);
}

function qrPaidCaption(trx) {
  return "✅ *Pembayaran #" + trx + " sudah dikonfirmasi.*\nQRIS tidak perlu dipindai lagi. Cek /riwayat untuk detail.";
}

function qrClosedCaption(trx) {
  return "⚠️ *Transaksi #" + trx + " sudah tidak aktif.*\nQRIS dibatalkan. Cek /riwayat untuk status terakhir.";
}

function pruneStatusState(now) {
  for (const [k, v] of STATUS_MSG) if (now - v.at > STATUS_TTL_MS) STATUS_MSG.delete(k);
  for (const [k, v] of CONFIRM_STATE) if (now - v.at > STATUS_TTL_MS) CONFIRM_STATE.delete(k);
  qrMessages.prune(now);
}

/* Jawab callback query sekaligus tampilkan toast. Dipakai untuk kasus yang
 * tidak perlu pesan baru (status sama / sudah final / masih cooldown). */
function ackWithToast(q, text) {
  if (!q || !q.id) return;
  ACKED_QUERIES.add(String(q.id));
  const body = { text: String(text || "").slice(0, 200) };
  // Callback wajib dijawab; satu retry singkat bila percobaan pertama gagal.
  bot
    .answerCallbackQuery(q.id, body)
    .catch(() => bot.answerCallbackQuery(q.id, body).catch(() => {}));
}

/* Kirim ATAU edit pesan status transaksi.
 * - teks sama -> tidak melakukan apa pun (hindari pesan duplikat)
 * - sudah ada pesan -> editMessageText
 * - pesan hilang/tidak bisa diedit -> kirim pesan baru sebagai fallback
 * opts.finish: fungsi spin.finish (dipakai saat pertama kali agar draft streaming diganti). */
async function updateStatusOnce(chatId, trxId, text, opts = {}) {
  const key = statusKey(chatId, trxId);
  const now = Date.now();
  pruneStatusState(now);
  const parse = opts.parse_mode || "Markdown";
  const cur = STATUS_MSG.get(key);
  const closeSpin = () => {
    if (typeof opts.close === "function") opts.close();
  };
  if (cur && cur.text === text) {
    closeSpin();
    return { skipped: true, msgId: cur.msgId };
  }
  if (cur && cur.msgId) {
    try {
      await bot.editMessageText(chatId, cur.msgId, text, { parse_mode: parse });
      cur.text = text;
      cur.at = now;
      closeSpin();
      return { edited: true, msgId: cur.msgId };
    } catch (e) {
      const d = ((e && (e.description || e.message)) || "").toLowerCase();
      if (d.includes("not modified")) {
        cur.text = text;
        cur.at = now;
        closeSpin();
        return { skipped: true, msgId: cur.msgId };
      }
      console.log("[STATUS] edit #" + trxId + " gagal (" + (e && e.message) + "), kirim pesan baru");
      STATUS_MSG.delete(key);
    }
  }
  const m =
    typeof opts.finish === "function"
      ? await opts.finish(text, { parse_mode: parse })
      : await reply({ chat: { id: chatId } }, text, { parse_mode: parse });
  if (m && m.message_id) STATUS_MSG.set(key, { msgId: m.message_id, text, at: now });
  return { sent: true, msgId: m && m.message_id };
}


function gracefulShutdown() {
  console.log("[SHUTDOWN] Cleaning up...");
  // Clear all QRIS polls
  for (const chatId of Object.keys(QRIS_POLLS)) {
    clearTimeout(QRIS_POLLS[chatId].timer);
    delete QRIS_POLLS[chatId];
  }
  // Clear all states
  states.clear();
  console.log("[SHUTDOWN] Cleanup complete. Exiting.");
  process.exit(0);
}

process.on("SIGTERM", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);

function startQrisPoll(chatId, trx) {
  const prev = QRIS_POLLS[chatId];
  if (prev) {
    clearTimeout(prev.timer);
    delete QRIS_POLLS[chatId];
  }
  const entry = { trx: String(trx), tries: 0, last: "" };
  QRIS_POLLS[chatId] = entry;
  entry.timer = setTimeout(qrisTick, 30000, chatId, entry);
}

async function qrisTick(chatId, entry) {
  if (QRIS_POLLS[chatId] !== entry) return;
  entry.tries += 1;
  try {
    const isDep = !!depLedger.get(entry.trx);
    const d = isDep
      ? await akun.getDepositDetail(entry.trx)
      : await akun.getHistoryDetail(entry.trx);
    const stNow = isDep ? (d.status || "-") : (d.statusPembayaran || "-") + " / " + (d.statusPengisian || "-");
    if (stNow !== entry.last) {
      entry.last = stNow;
      if (!isDep) {
        await ledger.updateStatus(entry.trx, {
          statusPembayaran: d.statusPembayaran,
          statusPengisian: d.statusPengisian,
          status: d.statusPengisian || d.statusPembayaran,
        });
      }
      if (/sukses/i.test(stNow)) {
        const res = await updateStatusOnce(
          chatId,
          entry.trx,
          isDep
            ? "✅ *Deposit terbayar!*\nTrx *#" + entry.trx + "* — Status: Sukses\nCek /deposit."
            : "✅ *Pembayaran diterima & pengisian sukses!*\nTrx *#" + entry.trx + "*\nStatus: " + stNow
        );
        if (res && res.msgId) bot.setMessageReaction(chatId, res.msgId, "👍").catch(() => {});
        await finalizeQr(chatId, entry.trx, qrPaidCaption(entry.trx));
        clearTimeout(entry.timer);
        delete QRIS_POLLS[chatId];
        return;
      }
      if (/batal|dibatalkan|gagal/i.test(stNow)) {
        await updateStatusOnce(chatId, entry.trx, "⚠️ Trx *#" + entry.trx + "* dibatalkan/gagal.\nStatus: " + stNow);
        await finalizeQr(chatId, entry.trx, qrClosedCaption(entry.trx));
        clearTimeout(entry.timer);
        delete QRIS_POLLS[chatId];
        return;
      }
    }
  } catch (e) {
    console.log("[QRIS] poll #" + entry.trx + " error (coba " + entry.tries + "/25): " + (e && e.message));
  }
  if (entry.tries < 25) {
    entry.timer = setTimeout(qrisTick, 30000, chatId, entry);
  } else {
    console.log("[QRIS] polling trx #" + entry.trx + " dihentikan (maks 25×30s ~12.5 menit), status terakhir: " + entry.last || "-");
    await updateStatusOnce(
      chatId,
      entry.trx,
      "⏳ *Polling QRIS dihentikan*\nTrx *#" + entry.trx + "* — status terakhir: *" + (entry.last || "-") + "*\nCek kembali via /riwayat atau tekan *Konfirmasi Pembayaran*."
    ).catch(() => {});
    delete QRIS_POLLS[chatId];
  }
}

function isOngoing(chatId) {
  return !!QRIS_POLLS[chatId];
}

function upscalePng(buf, size = 640) {
  return new Promise((resolve) => {
    const t1 = path.join(os.tmpdir(), "q" + Date.now() + Math.random().toString(36).slice(2) + ".png");
    const t2 = path.join(os.tmpdir(), "o" + Date.now() + Math.random().toString(36).slice(2) + ".png");
    fs.writeFile(t1, buf, () => {
      execFile("magick", [t1, "-filter", "point", "-resize", size + "x" + size, "-background", "white", "-flatten", t2], (err) => {
        fs.readFile(t2, (e, out) => {
          fs.unlink(t1, () => {});
          fs.unlink(t2, () => {});
          if (err || e || !out || !out.length) return resolve(buf);
          resolve(out);
        });
      });
    });
  });
}

async function buildQrSet(id, entry) {
  let qr = { ok: false, error: "QR tidak tersedia" };
  try {
    qr = await akun.getPaymentQr(id);
  } catch (e) {
    qr = { ok: false, error: e.message };
  }
  let buffer = null;
  if (qr.ok && qr.buffer) {
    try {
      buffer = await upscalePng(qr.buffer, 640);
    } catch (e) {
      buffer = qr.buffer;
    }
  }
  let d = null;
  try {
    d = await akun.getHistoryDetail(id);
  } catch (e) {
    d = null;
  }
  const row = (label, val) => (val === "" || val == null ? "" : label + val);
  const info = [
    "Trx: *#" + id + "*",
    row("Jenis: ", d && d.jenisProduk),
    row("Paket: ", d && d.nominal ? d.nominal : entry && entry.voucher),
    row("Nomor: ", d && d.noHp ? d.noHp : entry && entry.nomor),
    row("Harga: ", d && d.harga ? d.harga : entry && entry.harga),
    row("Bayar: ", d && d.pembayaran ? d.pembayaran : entry && entry.pembayaran),
    row("Status Bayar: ", d && d.statusPembayaran ? d.statusPembayaran : entry && entry.statusPembayaran),
    row("Status Isi: ", d && d.statusPengisian ? d.statusPengisian : entry && entry.statusPengisian),
    entry && entry.user ? "Pelanggan: " + entry.user : "",
  ].filter(Boolean).join("\n");
  const buyer = [
    "Trx: *#" + id + "*",
    row("Paket: ", d && d.nominal ? d.nominal : entry && entry.voucher),
    row("Nomor: ", d && d.noHp ? d.noHp : entry && entry.nomor),
    row("Total: ", d && d.harga ? d.harga : entry && entry.harga),
    row("Status: ", d && d.statusPembayaran ? d.statusPembayaran : entry && entry.statusPembayaran),
  ].filter(Boolean).join("\n");
  return { ok: !!buffer, buffer, error: qr.error, d, info, buyer };
}

function confirmButton(id) {
  return [[{ text: "✅ Konfirmasi Pembayaran", data: "konfirm:" + id }]];
}

function qrisKey(payments) {
  if (!payments || typeof payments !== "object") return "";
  return Object.keys(payments).find((k) => /^qris/i.test(k)) || "";
}

function isQrisPay(key) {
  return /^qris/i.test(String(key || ""));
}

/* ==================== Menu utama + reply keyboard ==================== */

const HELP_NORMAL = [
  "❓ <b>Bantuan</b>",
  "<blockquote expandable>Ketik /batal kapan saja untuk membatalkan proses yang sedang berjalan. Tips &amp; info penting ada di sini — ketuk untuk buka.</blockquote>",
  "",
  "🛒 <b>Belanja</b>",
  "• <code>/order</code> — mulai transaksi",
  "• <code>/harga &lt;kata&gt;</code> — cari produk & harga",
  "",
  "📋 <b>Akun</b>",
  "• <code>/riwayat</code> — riwayat transaksi",
  "• <code>/deposit</code> — deposit / top-up saldo",
  "",
  "🛠 <b>Lainnya</b>",
  "• <code>/menu</code> — menu utama",
  "",
  "<i>🛍 KonterPulsa · order, cek harga & riwayat bisa untuk semua orang</i>",
].join("\n");

const HELP_ADMIN = [
  "❓ <b>Bantuan — Admin</b>",
  "<blockquote expandable>Ketik /batal kapan saja untuk membatalkan proses yang sedang berjalan. Tips &amp; info penting ada di sini — ketuk untuk buka.</blockquote>",
  "",
  "🛒 <b>Belanja</b>",
  "• <code>/order</code> — mulai transaksi",
  "• <code>/harga &lt;kata&gt;</code> — cari produk & harga",
  "",
  "💰 <b>Akun</b>",
  "• <code>/saldo</code> · <code>/mutasi</code> — saldo & mutasi",
  "• <code>/riwayat</code> · <code>/deposit</code> — riwayat & top-up",
  "• <code>/notifikasi</code> — status order terbaru",
  "",
  "🛠 <b>Lainnya</b>",
  "• <code>/menu</code> — menu utama",
  "• <code>/kirimqr &lt;id&gt;</code> — kirim ulang QR pembayaran",
  "",
  "<i>🛍 KonterPulsa · ketik /menu untuk kembali</i>",
].join("\n");

function mainMenuRows(admin) {
  const rows = [
    [{ text: "🛒 Order", data: "menu:order" }, { text: "🔍 Cari Harga", data: "menu:cari" }],
  ];
  rows.push([{ text: "📋 Riwayat", data: "menu:riwayat" }, { text: "➕ Deposit", data: "menu:deposit" }]);
  if (admin) {
    rows.push([{ text: "💰 Saldo Saya", data: "menu:saldo" }, { text: "🧾 Mutasi", data: "menu:mutasi" }]);
    rows.push([{ text: "🔔 Notifikasi", data: "menu:notifikasi" }]);
  }
  rows.push([{ text: "❓ Bantuan", data: "menu:bantuan" }]);
  return rows;
}

function replyKeyboardKeys(admin) {
  const rows = [
    ["🛒 Order", "🔍 Cari Harga"],
    ["📋 Riwayat", "➕ Deposit"],
  ];
  if (admin) {
    rows.push(["💰 Saldo Akun", "🧾 Mutasi"]);
    rows.push(["🔔 Notifikasi"]);
  }
  rows.push(["❓ Bantuan"]);
  return rows;
}

function replyKeyboardMarkup(admin) {
  return {
    reply_markup: {
      keyboard: replyKeyboardKeys(admin),
      one_time_keyboard: false,
      persistent: true,
      resize_keyboard: true,
    },
  };
}

async function showMainMenu(chatId, label) {
  const admin = isAllowed(chatId);
  const text =
    label ||
    "🛍 <b>KonterPulsa</b>\n<blockquote>Belanja digital: pulsa, kuota, token, game, tagihan — cepat &amp; otomatis.</blockquote>\n<i>Pilih menu di bawah · /batal untuk membatalkan proses</i>";
  return bot.sendMessage(chatId, text, {
    parse_mode: "HTML",
    ...inlineButtons(mainMenuRows(admin)),
  });
}

function helpFor(chatId) {
  return isAllowed(chatId) ? HELP_ADMIN : HELP_NORMAL;
}

async function doStart(msg) {
  const admin = isAllowed(msg.chat.id);
  await bot.sendMessage(msg.chat.id, helpFor(msg.chat.id), { parse_mode: "HTML", ...replyKeyboardMarkup(admin) });
  return showMainMenu(msg.chat.id);
}

bot.onText(/^\/start$/, doStart);
bot.onText(/^\/help$/, doStart);
bot.onText(/^\/menu$/, (msg) => showMainMenu(msg.chat.id));

/* ==================== /harga & /cari (read-only, public) ==================== */

async function handleCari(msg, q) {
  if (!q) {
    await reply(msg, "Gunakan: /harga `<kata>`\nContoh: `/harga axis 5` atau `/harga 10 gb telkomsel`\n\nMencari dari katalog produk KonterPulsa (tanpa login).", { parse_mode: "Markdown" });
    return showMainMenu(msg.chat.id);
  }
  const chatId = msg.chat.id;
  chatAction(chatId);
  const spin = await startStream(chatId, "Mencari...");
  try {
    const cat = await loadCatalog();
    const res = searchProducts(cat, q);
    if (!res.length) return spin.fail("Tidak ada produk cocok dengan " + util.mdEmphasize(q), { parse_mode: "Markdown" });

    const lines = res.slice(0, 12).map((p) => {
      const status = p.status === 0 ? " *(Kosong)*" : "";
      return `• ${p.operatorName} — ${p.nama}: ${formatHarga(p.harga)}${status}`;
    });
    let out = `Ditemukan ${res.length} produk untuk ${util.mdEmphasize(q)}:\n\n` + lines.join("\n");
    if (res.length > 12) out += `\n... dan ${res.length - 12} lainnya.`;

    const rows = [];
    const orderable = res.filter((p) => p.status === 1).slice(0, 6);
    for (let i = 0; i < orderable.length; i += 2) {
      rows.push(
        orderable.slice(i, i + 2).map((p) => ({
          text: `🛒 ${p.nama}`,
          data: `ord:${p.operatorId}:${p.voucherId}`,
        }))
      );
    }
    rows.push([{ text: "⬅️ Menu Utama", data: "menu" }]);
    return spin.finish(out, { parse_mode: "Markdown", ...inlineButtons(rows) });
  } catch (e) {
    return spin.fail("Gagal mengambil katalog: " + e.message);
  }
}
bot.onText(/^\/harga\s+(.+)$/, (msg, m) => handleCari(msg, m[1].trim()));
bot.onText(/^\/cari\s+(.+)$/, (msg, m) => handleCari(msg, m[1].trim()));
bot.onText(/^\/harga$/, (msg) => handleCari(msg, ""));
bot.onText(/^\/cari$/, (msg) => handleCari(msg, ""));

/* ==================== /saldo & /profil (login) ==================== */

async function doSaldo(msg) {
  const chatId = msg.chat.id;
  chatAction(chatId);
  const spin = await startStream(chatId, "Mengambil data akun...");
  try {
    const p = await akun.getProfil();
    if (p.status !== 200) {
      return spin.fail("Gagal (status " + p.status + "). Cek KONTER_COOKIE / sesi login.");
    }
    const name = p.nama || p.pengguna || "Akun";
    const pairs = [
      ["User", p.pengguna],
      ["No. HP", p.noHp],
      ["Jenis", p.jenisAkun ? p.jenisAkun + " (" + fmt(p.statusAkun) + ")" : fmt(p.statusAkun)],
      ["Saldo", p.saldo],
      ["Saldo QRIS", p.saldoQris],
      ["Total Transaksi Sukses", p.totalTransaksi],
    ];
    const html =
      "<b>👤 " + escHtml(name) + "</b>\n<table bordered>" +
      pairs.map(([k, v]) => "<tr><th>" + escHtml(k) + "</th><td>" + escHtml(v) + "</td></tr>").join("") +
      "</table>";
    const rows = [
      [
        { text: "🧾 Mutasi", data: "menu:mutasi" },
        { text: "⬅️ Menu", data: "menu" },
        { text: "💰 Top Up", data: "dep:new" },
      ],
    ];
    return spin.finishRich(html, {
      reply_markup: inlineButtons(rows).reply_markup,
    });
  } catch (e) {
    return spin.fail("Gagal: " + e.message);
  }
}
bot.onText(/^\/(saldo|profil)$/, guard(doSaldo));

/* ==================== /riwayat & /mutasi (login) ==================== */

function renderRiwayat(msg, adm, list, spin, page, total, offset) {
  const slice = list;
  if (!slice.length) {
    const opts = inlineButtons([[{ text: "⬅️ Menu", data: "menu" }]]);
    return spin ? spin.fail("Belum ada transaksi.", opts) : reply(msg, "Belum ada transaksi.", opts);
  }
  const p = Math.max(0, Number(page) || 0);
  const off = Math.max(0, Number(offset) || p * slice.length);
  const tot = total != null ? Number(total) : slice.length;
  const btns = [];
  for (let i = 0; i < slice.length; i++) {
    const e = slice[i];
    if (!e.trx) continue;
    const row = [];
    if (isPendingStatus(e)) row.push({ text: "🖼️ Kirim QR #" + e.trx, data: "qr:" + e.trx });
    const label = (off + i + 1) + " — " + (e.voucher || "Produk");
    row.push({ text: label, data: "hist:" + e.trx });
    btns.push(row);
  }
  const nav = [];
  if (p > 0) nav.push({ text: "⬅️ Sebelumnya", data: "riw:p:" + (p - 1) });
  if (tot > off + slice.length) nav.push({ text: "Selanjutnya ➡️", data: "riw:p:" + (p + 1) });
  if (nav.length) btns.push(nav);
  btns.push([{ text: "⬅️ Menu Utama", data: "menu" }]);
  const head = adm ? "🗂 *Riwayat Transaksi (Semua User)*" : "🗂 *Riwayat Transaksi*";
  const lines = slice.map((e) => {
    const who = adm ? ` 👤 ${e.user || "akun/web"}` : "";
    const st = e.statusPembayaran && e.statusPengisian ? `${e.statusPembayaran}/${e.statusPengisian}` : e.statusPembayaran || e.status || "-";
    return `#${e.trx} | ${e.tanggal}${who}\n  ${e.voucher} — ${e.harga} (${e.pembayaran})\n  No: ${e.nomor} | ${statusIcon(st)} ${st}`;
  });

  const headers = ["No", "Tanggal", "Produk", "Nomor", "Harga", "Bayar", "Status"];
  if (adm) headers.push("Sumber");
  const thead = "<tr>" + headers.map((c) => "<th>" + escHtml(c) + "</th>").join("") + "</tr>";
  const body = slice
    .map((e, i) => {
      const st = e.statusPembayaran && e.statusPengisian ? `${e.statusPembayaran}/${e.statusPengisian}` : e.statusPembayaran || e.status || "-";
      const cells = [String(i + 1), e.tanggal, e.voucher, e.nomor, e.harga, e.pembayaran, statusIcon(st) + " " + st];
      if (adm) cells.push(e.user || "akun/web");
      return "<tr>" + cells.map((c) => "<td>" + escHtml(c) + "</td>").join("") + "</tr>";
    })
    .join("");
  const html = `<b>${escHtml(head.replace(/\*/g, ""))}</b>\n<table bordered striped>${thead}${body}</table>`;
  const opts = {
    reply_markup: inlineButtons(btns).reply_markup,
  };
  if (spin) return spin.finishRich(html, opts);
  return bot.sendRichMessage(msg.chat.id, html, head + "\n\n" + lines.join("\n\n"), {
    parse_mode: "Markdown",
    ...opts,
  });
}

async function doRiwayat(msg, m) {
  const chatId = msg.chat.id;
  chatAction(chatId);
  const adm = isAllowed(chatId);
  const limit = util.clampInt(m && m[1], 1, 25, 10);
  if (!adm) {
    const st = getState(chatId);
    st.riwayatPage = 0;
    const list = ledger.listByChat(chatId, limit);
    return renderRiwayat(msg, adm, list, null, 0, list.length, 0);
  }
  const spin = await startStream(chatId, "Mengambil riwayat transaksi...");
  // admin: gabung ledger + transaksi akun (web), dedup per id transaksi
  const led = ledger.listAll(100);
  const byTrx = new Map(led.map((e) => [String(e.trx), e]));
  let web = [];
  try {
    const h = await akun.getHistory(100);
    web = (h.rows || []).map((r) => {
      const L = byTrx.get(String(r.id));
      return {
        trx: r.id,
        tanggal: r.tanggal,
        voucher: `${r.provider} ${r.voucher}`.trim(),
        nomor: r.noHp,
        harga: r.harga,
        pembayaran: r.pembayaran,
        statusPembayaran: r.status,
        statusPengisian: "",
        user: L ? L.user : "akun/web",
      };
    });
  } catch (e) {
    web = [];
  }
  const seen = new Set(web.map((e) => String(e.trx)));
  const extra = led.filter((e) => !seen.has(String(e.trx)));
  const all = web.concat(extra).sort((a, b) => String(b.trx).localeCompare(String(a.trx)));
  const st = getState(chatId);
  const p = Math.max(0, Number(st.riwayatPage) || 0);
  const from = p * limit;
  const pageList = all.slice(from, from + limit);
  st.riwayatPage = p;
  return renderRiwayat(msg, adm, pageList, spin, p, all.length, from);
}
bot.onText(/^\/riwayat(?:\s+(\d+))?$/, doRiwayat);

async function doMutasi(msg, m) {
  const chatId = msg.chat.id;
  chatAction(chatId);
  const limit = Math.min(parseInt(m && m[1] ? m[1] : "5", 10) || 5, 15);
  const spin = await startStream(chatId, "Mengambil mutasi saldo...");
  try {
    const { status, rows } = await akun.getMutasi(limit);
    if (status !== 200) return spin.fail("Gagal (status " + status + "). Cek sesi login.");
    if (!rows.length) {
      return spin.fail("Belum ada mutasi.", inlineButtons([[{ text: "⬅️ Menu", data: "menu" }]]));
    }
    const thead = "<tr>" + ["Tanggal", "Jumlah", "Keterangan", "Saldo Akhir"].map((c) => "<th>" + escHtml(c) + "</th>").join("") + "</tr>";
    const body = rows
      .map(
        (r) =>
          "<tr><td>" + escHtml(r.tanggal) + "</td><td>" + escHtml(r.jumlah) + "</td><td>" + escHtml(r.keterangan) + "</td><td>" +
          escHtml(r.saldoAkhir) + "</td></tr>"
      )
      .join("");
    const html = "<b>🧾 Mutasi Saldo</b>\n<table bordered striped>" + thead + body + "</table>";
    return spin.finishRich(html, {
      reply_markup: inlineButtons([[{ text: "⬅️ Menu Utama", data: "menu" }]]).reply_markup,
    });
  } catch (e) {
    return spin.fail("Gagal: " + e.message);
  }
}
bot.onText(/^\/mutasi(?:\s+(\d+))?$/, guard(doMutasi));

/* ==================== Notifikasi (admin + push otomatis) ==================== */

async function doNotifikasi(msg) {
  const chatId = msg.chat.id;
  chatAction(chatId);
  const spin = await startStream(chatId, "Mengambil notifikasi...");
  try {
    const { status, items } = await akun.getNotifikasi(10);
    if (status !== 200) return spin.fail("Gagal (status " + status + "). Cek sesi login.");
    if (!items.length) return spin.fail("Belum ada notifikasi.");
    const rendered = util.notifBlocksHtml(items, { maxItems: 6, maxText: 400, head: "🔔 <b>Notifikasi Terbaru</b>" });
    return spin.finish(rendered.html, { parse_mode: "HTML" });
  } catch (e) {
    return spin.fail("Gagal mengambil notifikasi: " + e.message);
  }
}

bot.onText(/^\/notifikasi$/, guard(doNotifikasi));

const SEEN_NOTIF_FILE = path.join(__dirname, "..", "data", "seen_notif.json");
const NOTIF_POLL_INTERVAL = 3 * 60 * 1000;
let notifSeen = new Set();
let notifBaselineReady = false;

function loadSeenNotif() {
  try {
    return new Set(JSON.parse(fs.readFileSync(SEEN_NOTIF_FILE, "utf8")).map(String));
  } catch (e) {
    return null;
  }
}

function saveSeenNotif() {
  try {
    fs.mkdirSync(path.dirname(SEEN_NOTIF_FILE), { recursive: true });
    fs.writeFileSync(SEEN_NOTIF_FILE, JSON.stringify([...notifSeen]));
  } catch (e) {}
}

function notifStatusIcon(t) {
  if (/SUKSES|berhasil/i.test(t)) return "✅";
  if (/GAGAL|ditolak|dibatalkan/i.test(t)) return "❌";
  if (/diproses|diterima|menunggu/i.test(t)) return "⏳";
  return "🔔";
}

async function notifBaseline() {
  try {
    const r = await akun.getNotifikasi(50);
    for (const n of r.items || []) notifSeen.add(String(n.id));
    notifBaselineReady = true;
    saveSeenNotif();
    console.log("[NOTIF] baseline " + notifSeen.size + " notifikasi lama ditandai (tanpa push)");
  } catch (e) {
    console.log("[NOTIF] baseline gagal, coba lagi di siklus berikutnya: " + e.message);
  }
}

async function pollNotifikasi() {
  if (!notifBaselineReady) return notifBaseline();
  let items = [];
  try {
    const r = await akun.getNotifikasi(20);
    items = r.items || [];
  } catch (e) {
    return;
  }
  const fresh = items.filter((n) => !notifSeen.has(String(n.id)));
  if (!fresh.length) return;
  for (const n of fresh) notifSeen.add(String(n.id));
  saveSeenNotif();
  for (const n of fresh) {
    if (!/status order/i.test(n.judul)) continue;
    const tm = (n.judul + " " + n.teks).match(/#(\d{4,})/);
    if (!tm) continue;
    const entry = ledger.get(tm[1]);
    if (!entry || !entry.chat) continue;
    const text =
      notifStatusIcon(n.teks) + " <b>Update Transaksi</b>\n" +
      "📦 Trx <b>#" + escHtml(tm[1]) + "</b> — " + escHtml(n.waktu) + "\n" +
      "<blockquote>" + escHtml(n.teks.slice(0, 600)) + "</blockquote>";
    // Satu pesan status per transaksi: notifikasi situs meng-edit pesan status
    // yang sama (bukan menambah pesan baru). Dedupe id notifikasi sudah di atas.
    updateStatusOnce(entry.chat, tm[1], text, { parse_mode: "HTML" }).catch(() => {});
    // Notifikasi situs bisa mendahului polling/konfirmasi tombol — tutup QR juga.
    if (/SUKSES|berhasil/i.test(n.teks)) {
      await finalizeQr(entry.chat, tm[1], qrPaidCaption(tm[1]));
    }
    console.log("[NOTIF] push trx #" + tm[1] + " -> chat " + entry.chat);
    akun.markNotifikasiRead(n.id).catch(() => {});
  }
}

(function initNotifPoll() {
  const loaded = loadSeenNotif();
  if (loaded && loaded.size) {
    notifSeen = loaded;
    notifBaselineReady = true;
    console.log("[NOTIF] seen dipuat: " + notifSeen.size + " id dari disk");
  } else {
    notifBaseline();
  }
  setInterval(pollNotifikasi, NOTIF_POLL_INTERVAL);
})();

/* ==================== /deposit (riwayat + buat deposit, admin) ==================== */

async function doDeposit(msg) {
  const chatId = msg.chat.id;
  chatAction(chatId);
  const adm = isAllowed(chatId);
  const spin = await startStream(chatId, "Mengambil riwayat deposit...");
  try {
    const { status, rows } = await akun.getDeposit(50);
    if (status !== 200) return spin.fail("Gagal (status " + status + "). Cek sesi login.");
    const mine = new Set(depLedger.listByChat(chatId).map((e) => String(e.depId)));
    const shown = adm ? rows : rows.filter((r) => mine.has(String(r.id))).slice(0, 10);
    const btns = [
      { text: "➕ Buat Deposit", data: "dep:new" },
      { text: "⬅️ Menu Utama", data: "menu" },
    ];
    if (!shown.length) {
      return spin.fail(
        adm
          ? "Belum ada riwayat deposit."
          : "Belum ada deposit yang kamu buat.\nKlik *Buat Deposit* untuk top-up saldo.",
        { parse_mode: "Markdown", ...inlineButtons([btns]) }
      );
    }
    const thead = "<tr>" + ["No", "Tanggal", "Jumlah", "Metode", "Status"].map((c) => "<th>" + escHtml(c) + "</th>").join("") + "</tr>";
    const body = shown
      .map(
        (r, i) =>
          "<tr><td>" + (i + 1) + "</td><td>" + escHtml(r.tanggal) + "</td><td>" + escHtml(r.jumlah) + "</td><td>" +
          escHtml(r.metode) + "</td><td>" + escHtml(statusIcon(r.status) + " " + r.status) + "</td></tr>"
      )
      .join("");
    const html = `<b>➕ Deposit (Riwayat)</b>\n<table bordered striped>${thead}${body}</table>`;
    return spin.finishRich(html, {
      reply_markup: inlineButtons([btns]).reply_markup,
    });
  } catch (e) {
    return spin.fail("Gagal: " + e.message);
  }
}
bot.onText(/^\/deposit$/, doDeposit);

async function startDeposit(chatId, msg, st) {
  st.dep = {};
  st.depStep = "amount";
  return depEdit(msg, st, "💰 *Buat Deposit*\nKetik *nominal* (minimal Rp 10.000). Contoh: `50000`", []);
}

async function handleDepPay(chatId, msg, st, methodKey) {
  if (!st.dep || !st.dep.amount || !st.depMsg || msg.message_id !== st.depMsg) {
    return reply(msg, "Sesi deposit sudah habis atau bukan pesan terbaru. Ketik /deposit untuk mulai lagi.");
  }
  const method = (st.dep.methods || []).find((m) => m.value === methodKey);
  const mlabel = method ? method.label : methodKey;
  const amount = st.dep.amount;
  await depEdit(msg, st, `Membuat deposit *${formatHarga(amount)}* via *${mlabel}*...`, []);
  let res;
  try {
    res = await akun.createDeposit({ amount, payment: methodKey, csrfToken: st.dep.csrf });
  } catch (e) {
    clearDep(chatId);
    await depEdit(msg, st, "❌ Gagal membuat deposit: " + e.message, []);
    return reply(msg, "Silakan coba lagi /deposit.");
  }
  clearDep(chatId);
  console.log(`[DEP] create res ok=${res.ok} status=${res.status} id=${res.id} loc=${res.location || "-"} msg=${res.message || "-"}`);
  if (!res.ok) {
    await depEdit(msg, st, "❌ Gagal membuat deposit (status " + res.status + ").", []);
    return reply(msg, "Silakan coba lagi /deposit. Pastikan metode & nominal valid." + (res.message ? "\n\n_Situs_: " + res.message : ""));
  }
  try {
    await depLedger.add({
      depId: String(res.id),
      chat: chatId,
      user: userName(msg) || String(chatId),
      jumlah: formatHarga(amount),
      metode: mlabel,
      metodeKey: methodKey,
      tanggal: new Date().toLocaleString("id-ID", { dateStyle: "short", timeStyle: "short" }),
      createdAt: Date.now(),
    });
  } catch (e) {}
  await depEdit(msg, st, `✅ Deposit dibuat: *#${res.id}*\nCek status via /deposit.`, []);
  const info = res.detail
    ? `Jumlah: ${res.detail.jumlah}\nMetode: ${res.detail.metode}\nStatus: ${res.detail.status}`
    : `Jumlah: ${formatHarga(amount)}\nMetode: ${mlabel}`;
  if (res.qr && res.qr.ok && res.qr.buffer) {
    const big = await upscalePng(res.qr.buffer, 1024);
    const depositQrSent = await bot.sendPhoto(chatId, big || res.qr.buffer, {
      caption: `🧾 *Scan & bayar Deposit #${res.id}*\n${info}\n\nScan QR, bayar, lalu tekan *Konfirmasi Pembayaran*. Bot akan mengabari begitu lunas.`,
      parse_mode: "Markdown",
      ...inlineButtons(confirmButton(res.id)),
    });
    trackQr(chatId, res.id, depositQrSent);
    startQrisPoll(chatId, res.id);
    return;
  }
  return reply(msg, `🧾 *Deposit #${res.id}*\n${info}${res.qr && res.qr.error ? "\nQR: " + res.qr.error : ""}`, { parse_mode: "Markdown" });
}

/* ==================== /order (interactive, login) ==================== */

const ORDER_MENU = [
  { key: "pulsa", label: "📱 Pulsa" },
  { key: "paket_internet", label: "📦 Paket Internet" },
  { key: "game", label: "🎮 Topup Game" },
  {
    // Opsi B: 4 provider Token PLN flat (tanpa layer channel), urut termurah.
    // Fakta [OBSERVED] GET https://konterpulsa.net/beli (17-10-2026):
    //   785 "PLN Prabayar" & 784 "Token PLN (Tanpa WA)" -> kategori token_listrik
    //   709 "Token PLN" -> kategori token_pln_h2h
    //   654 "Token PLN" -> kategori pln_prabayar
    key: "pln",
    label: "⚡ Token PLN",
    flat: [
      { key: "token_pln_h2h", op: "709", label: "⚡ Token PLN H2H" },
      { key: "token_listrik", op: "785", label: "🏷️ PLN Prabayar" },
      { key: "token_listrik", op: "784", label: "🏷️ Token PLN Tanpa WA" },
      { key: "pln_prabayar", op: "654", label: "⚡ Token PLN Reguler" },
    ],
  },
  { key: "tagihan:88,732", label: "🧾 Tagihan PLN" },
  { key: "ewallet_bebas_nominal", label: "💰 Topup e-Wallet" },
  { key: "lainnya", label: "📂 Kategori Lainnya", autoRest: true },
];

const ORDER_MENU_USED_KEYS = ["pulsa", "paket_internet", "game", "token_listrik", "pln_prabayar", "token_pln_h2h", "tagihan", "ewallet_bebas_nominal"];

/* Judul layar kategori. Sengaja satu sumber agar /order dan "⬅️ Kategori" konsisten. */
const KATEGORI_HEAD = "Pilih *kategori produk*:\n_(⚡/🏷️ = Token PLN, sudah urut termurah)_";

function menuEntryCatKey(x) {
  return String(x.key).split(":")[0];
}

/* Harga termurah provider dari daftar voucher live (hanya paket aktif), atau null.
 * Dipakai agar tombol Token PLN menampilkan harga nyata, bukan angka statis. */
function cheapestFor(cfg, opId) {
  const list = (cfg && cfg.vouchers && cfg.vouchers[opId]) || [];
  let min = null;
  for (const v of list) {
    if (!v || v.status === 0) continue;
    const n = parseInt(v.harga, 10);
    if (isNaN(n)) continue;
    if (min === null || n < min) min = n;
  }
  return min;
}

/* Tombol datar (kategori + operator sekaligus) untuk entri `flat`.
 * - lewati kategori/provider yang sudah hilang dari config server,
 * - urutkan termurah dulu; yang harga-nya tidak diketahui di akhir,
 * - label dibatasi 64 karakter (limit label tombol Telegram [DOCS]). */
function flatRows(cfg, entry) {
  const items = [];
  for (const it of entry.flat || []) {
    const cat = order.categoryByKey(cfg, it.key);
    if (!cat) continue;
    const op = String(it.op);
    // Operator harus benar-benar dijual kategori ini (sumber: categoryBlock parser).
    if (!Object.prototype.hasOwnProperty.call(cat.operators || {}, op)) continue;
    const min = cheapestFor(cfg, op);
    let text = min === null ? it.label : it.label + " · " + formatHarga(min);
    if (text.length > 64) text = it.label.slice(0, 64);
    items.push({ op, key: it.key, min, text });
  }
  items.sort((a, b) => {
    if (a.min === null) return b.min === null ? 0 : 1;
    if (b.min === null) return -1;
    return a.min - b.min;
  });
  return items.map((x) => ({ text: x.text, data: "catop:" + x.key + ":" + x.op }));
}

function orderMenuRows(cfg) {
  const rows = [];
  for (const x of ORDER_MENU) {
    if (x.flat) {
      rows.push(...flatRows(cfg, x));
    } else if (x.group) {
      if (x.group.some((it) => cfg.categories.some((c) => c.key === it.key))) rows.push({ text: x.label, data: "submenu:" + x.key });
    } else if (x.autoRest) {
      rows.push({ text: x.label, data: "submenu:" + x.key });
    } else if (cfg.categories.some((c) => c.key === menuEntryCatKey(x))) {
      rows.push({ text: x.label, data: "cat:" + x.key });
    }
  }
  return chunk(rows, 2);
}

function submenuItems(cfg, entry) {
  if (entry.autoRest) {
    return cfg.categories
      .filter((c) => !ORDER_MENU_USED_KEYS.includes(c.key))
      .map((c) => ({ label: c.label, key: c.key }));
  }
  return (entry.group || []).filter((it) => cfg.categories.some((c) => c.key === it.key));
}

async function handleSubmenu(chatId, msg, st, menuKey) {
  const cfg = st.cfg;
  if (!cfg) return reply(msg, "Sesi expired. Ketik /order untuk mulai lagi.");
  const entry = ORDER_MENU.find((x) => x.key === menuKey);
  if (!entry) return reply(msg, "Menu tidak ditemukan.");
  // Entri datar (Token PLN Opsi B): tombol submenu lama tetap berfungsi — daftar provider ditampilkan.
  if (entry.flat) {
    const flat = flatRows(cfg, entry);
    if (!flat.length) return reply(msg, "Provider Token PLN tidak tersedia. Coba /order.");
    const rows = chunk(flat, 1);
    rows.push([{ text: "⬅️ Menu Order", data: "back:kategori" }]);
    return flowEdit(msg, st, "⚡ *Token PLN*\nPilih *provider* (harga termurah lebih dulu):", rows);
  }
  const items = submenuItems(cfg, entry);
  if (!items.length) return reply(msg, "Tidak ada submenu tersedia.");
  const rows = chunk(items.map((it) => ({ text: it.label, data: "cat:" + it.key })), 2);
  rows.push([{ text: "⬅️ Menu Order", data: "back:kategori" }]);
  return flowEdit(msg, st, `${entry.label}\nPilih *sub-menu* (${items.length}):`, rows);
}

function brandOf(name) {
  const n = (name || "").toLowerCase();
  if (n.includes("axis")) return "Axis";
  if (n.includes("indosat") || n.includes("freedom")) return "Indosat";
  if (n.includes("smartfren")) return "Smartfren";
  if (n.includes("telkomsel")) return "Telkomsel";
  if (n.includes("three")) return "Three";
  if (n.includes("by.u")) return "by.U";
  if (n.includes("xl")) return "XL";
  return "Lainnya";
}

function brandIcon(b) {
  return { Axis: "🟢", Indosat: "🟡", Smartfren: "⚪", Telkomsel: "🟠", Three: "🔵", XL: "🟣", "by.U": "🔷", Lainnya: "▫️" }[b] || "▫️";
}

function brandGroupsFor(cat, ids) {
  const groups = {};
  const src = ids
    ? ids.map((id) => [id, (cat.operators || {})[id] || id])
    : Object.entries(cat.operators || {});
  src.forEach(([id, name]) => {
    const b = brandOf(name);
    (groups[b] = groups[b] || []).push(id);
  });
  return groups;
}

function renderBrands(msg, st) {
  const cfg = st.cfg;
  const cat = order.categoryByKey(cfg, st.order.kategori);
  if (!cat) return reply(msg, "Kategori tidak ditemukan.");
  const groups = st.opGroups || brandGroupsFor(cat);
  st.opGroups = groups;
  const rows = Object.keys(groups).map((b) => ({ text: brandIcon(b) + " " + b + " (" + groups[b].length + ")", data: "brand:" + b }));
  rows.push([{ text: "⬅️ Kategori", data: "back:kategori" }]);
  return flowEdit(msg, st, `Kategori *${cat.label.trim()}*\nPilih *merek*:`, chunk(rows, 2));
}

function renderProviderList(msg, st, opIds, backTo, notice) {
  const cfg = st.cfg;
  const rows = chunk(opIds.map((id) => ({ text: cfg.operators[id] || id, data: "op:" + id })), 2);
  const back = backTo === "brand" ? { text: "⬅️ Merek", data: "back:brand" } : { text: "⬅️ Kategori", data: "back:kategori" };
  rows.push([back]);
  const cat = order.categoryByKey(cfg, st.order.kategori);
  const head = notice ? notice + "\n" : "";
  const title =
    backTo === "brand" && st.order.brand
      ? `${head}Merek *${st.order.brand}*\nPilih *provider* (${opIds.length}):`
      : `${head}Kategori *${(cat && cat.label.trim()) || ""}*\nPilih *provider* (${opIds.length}):`;
  return flowEdit(msg, st, title, rows);
}

async function handleBrandPick(chatId, msg, st, brand) {
  const groups = st.opGroups || {};
  const ids = groups[brand];
  if (!ids || !ids.length) return reply(msg, "Merek tidak ditemukan.");
  st.order.brand = brand;
  st.voucherList = null;
  return renderProviderList(msg, st, ids, "brand");
}

async function handleBackBrand(chatId, msg, st) {
  if (!st.cfg || !st.opGroups || !st.order.kategori) return reply(msg, "Sesi expired. Ketik /order untuk mulai lagi.");
  st.step = "brand";
  delete st.order.brand;
  return renderBrands(msg, st);
}

async function doOrder(msg) {
  const chatId = msg.chat.id;
  if (isOngoing(chatId)) {
    return reply(msg, "Masih ada pembayaran QRIS yang berjalan (#" + QRIS_POLLS[chatId].trx + "). Tunggu sampai selesai atau hubungi admin.");
  }
  const spin = await startStream(chatId, "Menyiapkan menu order...");
  let cfg;
  try {
    cfg = await order.getOrderConfig();
  } catch (e) {
    return spin.fail("Gagal memuat config order: " + e.message);
  }
  if (cfg.status !== 200) return spin.fail("Sesi tidak valid (status " + cfg.status + "). Cek login.");

  const st = getState(chatId);
  st.step = "kategori";
  st.cfg = cfg;
  st.cfgAt = Date.now();
  st.order = {};
  st.voucherList = null;

  const rows = orderMenuRows(cfg);
  rows.push([{ text: "⬅️ Menu Utama", data: "menu" }]);
  const sent = await spin.finish(KATEGORI_HEAD, { parse_mode: "Markdown", ...inlineButtons(rows) });
  if (!sent) return null;
  st.flowMsg = sent.message_id;
  return sent;
}
bot.onText(/^\/order$/, doOrder);

bot.onText(/^\/batal$/, (msg) => {
  clearState(msg.chat.id);
  return reply(msg, "Proses order dibatalkan.", removeKeyboard());
});

bot.onText(/^\/kirimqr\s+(\d+)$/, guard((msg, m) => doKirimQr(msg, m[1])));

function parseId(str) {
  return str.replace(/^\D+/, "");
}

async function doKirimQr(msg, trx) {
  const chatId = msg.chat.id;
  const id = parseId(String(trx));
  const entry = ledger.get(id);
  chatAction(chatId, "upload_photo");
  const spin = await startStream(chatId, "Mengambil QR untuk #" + id + "...");
  const s = await buildQrSet(id, entry);
  if (!s.buffer) return spin.fail("QR belum tersedia: " + (s.error || "belum ada sesi pembayaran."));

  const adminQrSent = await spin.finishPhoto(s.buffer, {
    caption: "🖼️ *QR Pembayaran QRIS*\n" + s.info + "\n\nScan QR, bayar, lalu tekan tombol konfirmasi. Status dipantau otomatis.",
    parse_mode: "Markdown",
    ...inlineButtons(confirmButton(id)),
  });
  trackQr(chatId, id, adminQrSent);
  const target = entry ? Number(entry.chat) : chatId;
  if (target !== chatId) {
    const buyerQrSent = await bot.sendPhoto(target, s.buffer, {
      caption: "🧾 *Scan & bayar QRIS*\n" + s.buyer + "\n\nScan QR, bayar, lalu tekan *Konfirmasi Pembayaran*. Bot akan mengabari begitu lunas.",
      parse_mode: "Markdown",
      ...inlineButtons(confirmButton(id)),
    }).catch(() => null);
    trackQr(target, id, buyerQrSent);
  }
  if (isOngoing(target)) {
    return reply(msg, "QR #" + id + " terkirim. Polling untuk pengguna itu sudah berjalan.");
  }
  startQrisPoll(target, id);
  return reply(msg, "QR #" + id + " terkirim" + (target !== chatId ? " ke pengguna." : "") + " Polling status dimulai.");
}

async function handleKonfirm(chatId, msg, trx, q) {
  const id = parseId(String(trx));
  const isDep = !!depLedger.get(id);
  if (!isAllowed(chatId)) {
    const e = isDep ? depLedger.get(id) : ledger.get(id);
    if (!e || String(e.chat) !== String(chatId)) {
      return reply(msg, "🔒 Ini bukan transaksi Anda.");
    }
  }
  /* Anti-spam: jangan panggil server / kirim pesan bila status sudah final
   * atau tombol ditekan berulang dalam cooldown. Toast saja (tanpa pesan baru). */
  const knownEnt = isDep ? depLedger.get(id) : ledger.get(id);
  const knownStatus = isDep
    ? (knownEnt && knownEnt.status) || ""
    : [knownEnt && knownEnt.statusPembayaran, knownEnt && knownEnt.statusPengisian]
        .filter(Boolean)
        .join(" / ");
  const cKey = statusKey(chatId, id);
  const gate = util.confirmGate({
    status: knownStatus,
    lastAt: (CONFIRM_STATE.get(cKey) || {}).at,
    now: Date.now(),
  });
  if (gate.blocked) {
    ackWithToast(q, gate.toast);
    return;
  }
  CONFIRM_STATE.set(cKey, { at: Date.now() });

  const spin = await startStream(chatId, "Mengirim konfirmasi pembayaran #" + id + "...");
  const payEnt = isDep ? depLedger.get(id) : ledger.get(id);
  const rawKey = payEnt ? (isDep ? payEnt.metodeKey : payEnt.pembayaranKey) || "" : "";
  const payKey = /^[a-z0-9_]+$/i.test(rawKey) ? rawKey : "qris_dana";
  let r;
  try {
    r = await request(
      "GET",
      (isDep ? "/payment/" + payKey + "/deposit/" : "/payment/" + payKey + "/trx/") + encodeURIComponent(id)
    );
  } catch (e) {
    return spin.fail("Gagal konfirmasi: " + e.message);
  }
  console.log("[KONFIRM] trx=" + id + " http=" + (r && r.status));
  let st = "";
  let stLabel = "-";
  if (isDep) {
    let dd = null;
    try {
      dd = await akun.getDepositDetail(id);
    } catch (e) {
      dd = null;
    }
    st = dd ? dd.status : "";
    stLabel = st || "-";
  } else {
    let d = null;
    try {
      d = await akun.getHistoryDetail(id);
    } catch (e) {
      d = null;
    }
    st = (d ? d.statusPembayaran : "-") + " / " + (d ? d.statusPengisian : "-");
    stLabel = st;
    if (d && d.statusPembayaran) {
      await ledger.updateStatus(id, {
        statusPembayaran: d.statusPembayaran,
        statusPengisian: d.statusPengisian,
        status: d.statusPengisian || d.statusPembayaran,
      });
    }
  }
  /* Satu pesan status per transaksi: pertama dikirim, berikutnya diedit. */
  const res = await updateStatusOnce(chatId, id, util.konfirmHttpHint(r && r.status) + "\nStatus trx *#" + id + "*: " + stLabel, {
    finish: spin.finish,
    close: spin.close,
  });
  const entry = isDep ? depLedger.get(id) : ledger.get(id);
  const target = entry ? Number(entry.chat) : chatId;
  if (/sukses/i.test(st)) {
    if (res && res.msgId) bot.setMessageReaction(chatId, res.msgId, "👍").catch(() => {});
    // Tutup foto QR di chat yang menekan DAN di chat pemilik transaksi.
    await finalizeQr(chatId, id, qrPaidCaption(id));
    if (target !== chatId) await finalizeQr(target, id, qrPaidCaption(id));
    if (target !== chatId) {
      await updateStatusOnce(
        target,
        id,
        isDep
          ? "✅ *Deposit terbayar!*\nTrx *#" + id + "* — Status: Sukses\nCek /deposit."
          : "✅ *Pembayaran diterima & pengisian sukses!*\nTrx *#" + id + "*\nStatus: " + st
      ).catch(() => {});
    }
    // Bersihkan polling QRIS milik pemilik transaksi (target), bukan cuma chat yang menekan tombol.
    const targetPoll = QRIS_POLLS[target];
    if (targetPoll) {
      clearTimeout(targetPoll.timer);
      delete QRIS_POLLS[target];
      console.log("[QRIS] polling trx #" + id + " dihentikan oleh konfirmasi (chat " + target + ")");
    }
    if (target !== chatId && QRIS_POLLS[chatId]) {
      clearTimeout(QRIS_POLLS[chatId].timer);
      delete QRIS_POLLS[chatId];
    }
  }
}

async function handleQrPick(chatId, msg, trx) {
  const id = parseId(String(trx));
  if (!isAllowed(chatId)) {
    const e = ledger.get(id);
    if (!e || String(e.chat) !== String(chatId)) {
      return reply(msg, "🔒 Ini bukan transaksi Anda.");
    }
  }
  return doKirimQr(msg, id);
}

/* ==================== captcha ==================== */

async function sendCaptcha(chatId) {
  const { buffer } = await getBuffer("/captcha?r=" + Date.now());
  if (!buffer) {
    await reply({ chat: { id: chatId } }, "Gagal mengambil gambar captcha. Coba lagi.");
    return false;
  }
  await bot.sendPhoto(chatId, buffer, {
    caption: "Ketik *kode keamanan* (captcha) di atas. Contoh: `a1b2c3`",
    parse_mode: "Markdown",
  });
  return true;
}

/* ==================== callback query ==================== */

bot.on("callback_query", (q) => {
  const chatId = q.message.chat.id;
  if (isRateLimited(chatId)) {
    bot.answerCallbackQuery(q.id, { text: "⏳ Terlalu cepat — tunggu sebentar lagi.", show_alert: false }).catch(() => {});
    return;
  }
  const data = q.data || "";
  const st = getState(chatId);

  // Ack SEDINI MUNGKIN. Telegram menahan ikon loading di tombol sampai
  // answerCallbackQuery diterima; kalau baru dijawab di blok finally (setelah
  // editMessageText ~400ms, atau sampai 10s saat koneksi ke api.telegram.org
  // macet), tombol terlihat menggantung. Dikecualikan: "konfirm:", karena
  // handler-nya bisa mengirim toast lewat ackWithToast() dan satu callback
  // query hanya boleh dijawab sekali [DOCS answerCallbackQuery].
  let acked = false;
  if (!data.startsWith("konfirm:")) {
    acked = true;
    bot.answerCallbackQuery(q.id).catch(() => {});
  }

  (async () => {
    try {
      const FLOW_CB = ["cat:", "submenu:", "brand:", "op:", "vch:", "vchp:", "pay:", "order:cancel"];
    const isFlow = FLOW_CB.some((p) => data.startsWith(p));
    if (isFlow && (!st.step || !st.flowMsg || !st.cfg || q.message.message_id !== st.flowMsg)) {
      return reply(q.message, "Sesi order ini sudah kedaluwarsa atau bukan pesan terbaru. Ketik /order untuk mulai lagi.");
    }
    if (data === "menu") {
      const label = "📋 <b>Menu Utama</b>";
      let target = null;
      if (st && st.step && st.flowMsg) {
        target = st.flowMsg;
        clearState(chatId);
      } else if (st && st.depStep && st.depMsg) {
        target = st.depMsg;
        clearDep(chatId);
      }
      if (target) {
        // Tier 3: edit pesan flow/deposit terakhir menjadi menu (tanpa pesan baru)
        try {
          return await bot.editMessageText(chatId, target, label, {
            parse_mode: "HTML",
            reply_markup: inlineButtons(mainMenuRows(isAllowed(chatId))).reply_markup,
          });
        } catch (e) {
          // jatuh ke pesan baru di bawah
        }
      }
      return showMainMenu(chatId, label);
    }
    if (data === "menu:cari") return handleCari(q.message, "");
    if (data === "menu:saldo") return guard(doSaldo)(q.message);
    if (data === "menu:riwayat") return doRiwayat(q.message);
    if (data === "menu:mutasi") return guard(doMutasi)(q.message);
    if (data === "menu:notifikasi") return guard(doNotifikasi)(q.message);
    if (data === "back:kategori") return handleBackKategori(chatId, q.message, st);
    if (data === "back:operator") return handleBackOperator(chatId, q.message, st);
    if (data === "back:brand") return handleBackBrand(chatId, q.message, st);
    if (data === "menu:order") return doOrder(q.message);
    if (data === "menu:bantuan") {
      await reply(q.message, helpFor(chatId), { parse_mode: "HTML" });
      return showMainMenu(chatId);
    }
    if (data === "menu:deposit") return doDeposit(q.message);
    if (data === "dep:new") return startDeposit(chatId, q.message, st);
    if (data.startsWith("dep:pay:")) return handleDepPay(chatId, q.message, st, data.slice(8));
    if (data.startsWith("ord:")) return handleDirect(chatId, q.message, st, data.slice(4));
    if (data.startsWith("riw:p:")) {
      const page = parseInt(data.slice(6), 10) || 0;
      st.riwayatPage = page;
      return doRiwayat(q.message);
    }
    if (data.startsWith("hist:")) return handleHistoryDetail(chatId, q.message, data.slice(5));
    if (data.startsWith("struk:")) return handleStruk(chatId, q.message, data.slice(6));
    if (data.startsWith("qr:")) return handleQrPick(chatId, q.message, data.slice(3));
    if (data.startsWith("konfirm:")) return handleKonfirm(chatId, q.message, data.slice(8), q);
    if (data.startsWith("submenu:")) return handleSubmenu(chatId, q.message, st, data.slice(8));
    if (data.startsWith("brand:")) return handleBrandPick(chatId, q.message, st, data.slice(6));
    if (data.startsWith("cat:")) return handleCatPick(chatId, q.message, st, data.slice(4));
    if (data.startsWith("catop:")) return handleCatOpPick(chatId, q.message, st, data.slice(6));
    if (data.startsWith("op:")) return handleOpPick(chatId, q.message, st, data.slice(3));
    if (data.startsWith("vch:")) return handleVchPick(chatId, q.message, st, data.slice(4));
    if (data.startsWith("vchp:")) {
      st.vouchPage = parseInt(data.slice(5), 10) || 0;
      return renderVouchers(q.message, st);
    }
    if (data === "noop") return;
    if (data.startsWith("pay:")) return handlePayPick(chatId, q.message, st, data.slice(4));
    if (data === "retry:submit") {
      if (!st || !st.order || !st.order.pembayaran || !st.order.values) {
        return reply(q.message, "⚠️ Sesi order sudah kedaluwarsa. Ketik /order untuk mulai lagi.", removeKeyboard());
      }
      st.lastSubmitAt = 0;
      return doSubmit(chatId, q.message, st);
    }
    if (data === "order:cancel") {
      const target = st.flowMsg;
      clearState(chatId);
      try {
        return await bot.editMessageText(chatId, target, "🛒 Order dibatalkan.", {
          parse_mode: "Markdown",
          reply_markup: { inline_keyboard: [] },
        });
      } catch (e) {
        return reply(q.message, "🛒 Order dibatalkan.", removeKeyboard());
      }
    }
    return reply(q.message, "Perintah tidak dikenal.");
    } finally {
      // Net pengaman: ack akhir hanya bila handler BELUM menjawab sendiri
      // (toast via ackWithToast) dan BELUM di-ack sedini mungkin di atas,
      // supaya tidak ada double answerCallbackQuery [DOCS answerCallbackQuery].
      const qid = String(q.id);
      if (ACKED_QUERIES.has(qid)) ACKED_QUERIES.delete(qid);
      else if (!acked) bot.answerCallbackQuery(q.id).catch(() => {});
    }
  })().catch((e) => reply(q.message, "Error: " + e.message));
});

/* ==================== order flow handlers ==================== */

async function handleCatPick(chatId, msg, st, raw) {
  const [key, opsStr] = String(raw).split(":");
  const cfg = st.cfg;
  const cat = order.categoryByKey(cfg, key);
  if (!cat) return reply(msg, "Kategori tidak ditemukan.");
  st.order = { kategori: key, field: cat.field, opsFilter: opsStr || null };
  st.voucherList = null;
  st.opGroups = null;

  const ops = cat.operators || {};
  let ids = Object.keys(ops);
  if (opsStr) {
    const allow = opsStr.split(",").map((s) => s.trim()).filter(Boolean);
    ids = ids.filter((id) => allow.includes(String(id)));
  }
  if (!ids.length) return reply(msg, "Tidak ada provider untuk kategori ini.");

  const groups = brandGroupsFor(cat, ids);
  const brandNames = Object.keys(groups);
  if (ids.length > 15 && brandNames.length >= 2) {
    st.opGroups = groups;
    st.step = "brand";
    return renderBrands(msg, st);
  }
  return renderProviderList(msg, st, ids, "kategori");
}

async function handleBackKategori(chatId, msg, st) {
  const cfg = st.cfg;
  if (!cfg) return reply(msg, "Sesi expired. Ketik /order untuk mulai lagi.");
  st.step = "kategori";
  st.order = {};
  st.voucherList = null;
  const rows = orderMenuRows(cfg);
  rows.push([{ text: "⬅️ Menu Utama", data: "menu" }]);
  return flowEdit(msg, st, KATEGORI_HEAD, rows);
}

async function handleBackOperator(chatId, msg, st) {
  const cfg = st.cfg;
  const kategori = st.order.kategori;
  if (!cfg || !kategori) return reply(msg, "Sesi expired. Ketik /order untuk mulai lagi.");
  const cat = order.categoryByKey(cfg, kategori);
  if (!cat) return reply(msg, "Kategori tidak ditemukan.");
  st.voucherList = null;
  if (st.order.brand && st.opGroups && st.opGroups[st.order.brand]) {
    return renderProviderList(msg, st, st.opGroups[st.order.brand], "brand");
  }
  let ids = Object.keys(cat.operators || {});
  if (st.order.opsFilter) {
    const allow = String(st.order.opsFilter).split(",").map((s) => s.trim()).filter(Boolean);
    ids = ids.filter((id) => allow.includes(String(id)));
  }
  return renderProviderList(msg, st, ids, "kategori");
}

const VOUCHER_PAGE = 20;

function validatorForOp(st, opId) {
  const vals = (st.cfg && st.cfg.validators) || [];
  for (const v of vals) {
    if ((v.operator || []).some((x) => String(x) === String(opId))) return v;
  }
  return null;
}

function renderVouchers(msg, st, notice) {
  const cfg = st.cfg;
  const opId = st.order.operator;
  const list = st.voucherList || (cfg.vouchers[opId] || []);
  if (!list.length) {
    return flowEdit(msg, st, (notice ? notice + "\n" : "") + "Voucher tidak ditemukan untuk provider ini.");
  }
  st.voucherList = list;
  const page = st.vouchPage || 0;
  const total = list.length;
  const pages = Math.ceil(total / VOUCHER_PAGE);
  const cur = Math.max(0, Math.min(page, pages - 1));
  st.vouchPage = cur;

  const slice = list.slice(cur * VOUCHER_PAGE, (cur + 1) * VOUCHER_PAGE);
  const rows = slice.map((v) => [{ text: voucherBtnLabel(v), data: "vch:" + v.id }]);

  const nav = [];
  if (cur > 0) nav.push({ text: "⬅️ Prev", data: "vchp:" + (cur - 1) });
  nav.push({ text: `Halaman ${cur + 1}/${Math.max(pages, 1)}`, data: "noop" });
  if (cur < pages - 1) nav.push({ text: "Next ➡️", data: "vchp:" + (cur + 1) });
  rows.push(nav);
  rows.push([{ text: "⬅️ Provider", data: "back:operator" }]);

  const header = total > VOUCHER_PAGE ? ` (${total} paket — pakai halaman)` : "";
  return flowEdit(msg, st, (notice ? notice + "\n" : "") + `Provider *${cfg.operators[opId] || opId}*\nPilih *paket*${header}:`, rows);
}

async function handleOpPick(chatId, msg, st, opId) {
  st.order.operator = opId;
  st.voucherList = null;
  st.vouchPage = 0;
  return renderVouchers(msg, st);
}

/* Tombol datar kategori+operator (Opsi B Token PLN): lewati layer kategori,
 * merek dan provider — pengguna langsung melihat daftar paket milik provider itu.
 * Data: "catop:<kategori>:<operator>" [DOCS callback_data 1-64 byte]. */
async function handleCatOpPick(chatId, msg, st, raw) {
  const cfg = st.cfg;
  if (!cfg) return reply(msg, "Sesi expired. Ketik /order untuk mulai lagi.");
  const [key, rawOp] = String(raw).split(":");
  const cat = order.categoryByKey(cfg, key);
  if (!cat) return reply(msg, "Kategori tidak ditemukan. Pilih ulang kategori.");
  const opId = String(rawOp || "");
  const known = Object.prototype.hasOwnProperty.call(cat.operators || {}, opId);
  if (!opId || !known) return reply(msg, "Provider ini sudah tidak tersedia. Pilih ulang kategori.");
  st.order = { kategori: key, field: cat.field, operator: opId };
  st.voucherList = null;
  st.opGroups = null;
  st.vouchPage = 0;
  return renderVouchers(msg, st);
}

async function handleVchPick(chatId, msg, st, vchId) {
  let cfg = st.cfg;
  const opId = st.order.operator;
  if (st.cfgAt && Date.now() - st.cfgAt > 15 * 60 * 1000) {
    try {
      const fresh = await order.getOrderConfig();
      if (fresh && fresh.status === 200) {
        st.cfg = fresh;
        st.cfgAt = Date.now();
        cfg = fresh;
      }
    } catch (e) {
      /* config lama masih dipakai */
    }
  }
  let v = (cfg.vouchers[opId] || []).find((x) => x.id === vchId);
  if (!v) {
    st.voucherList = cfg.vouchers[opId] || [];
    st.vouchPage = 0;
    return renderVouchers(msg, st, "⚠️ Paket sudah tidak tersedia — daftar diperbarui, pilih ulang:");
  }
  if (v.status === 0) return reply(msg, "Paket sedang kosong, pilih yang lain.");

  st.order.voucher = vchId;
  st.order.harga = v.harga;
  st.order.voucherName = v.nama;

  if (st.order.field === "barcode_voucher") {
    st.step = "barcode";
    return flowEdit(msg, st, `Paket: *${cfg.operators[opId]} — ${v.nama}*\nHarga: ${formatHarga(v.harga)}\n\nKetik *Kode/Barcode Voucher*:`);
  }
  const isId = st.order.field === "id_plgn";
  const fieldLabel = isId ? "ID Pelanggan / Nomor Meter / ID Game" : "Nomor HP / tujuan";
  st.step = isId ? "idplgn" : "nomor";
  return flowEdit(msg, st, `Paket: *${cfg.operators[opId]} — ${v.nama}*\nHarga: ${formatHarga(v.harga)}\n\nKetik *${fieldLabel}* (atau /batal untuk batal):`);
}

async function handleDirect(chatId, msg, st, payload) {
  const [opId, vchId] = payload.split(":");
  let cfg = st.cfg;
  if (!cfg) {
    await showBusy(msg, st, "Memuat produk");
    try {
      cfg = await order.getOrderConfig();
    } catch (e) {
      return reply(msg, "Gagal memuat config: " + e.message);
    }
    st.cfg = cfg;
    st.cfgAt = Date.now();
  }
  st.cfgAt = st.cfgAt || Date.now();
  const cat = order.findCategoryForOperator(cfg, opId);
  if (!cat) return reply(msg, "Kategori tidak ditemukan untuk operator ini.");
  const v = (cfg.vouchers[opId] || []).find((x) => x.id === vchId);
  if (!v) return reply(msg, "Paket tidak ditemukan.");
  if (v.status === 0) return reply(msg, "Paket sedang kosong, pilih yang lain.");

  st.order = {
    kategori: cat.key,
    field: cat.field,
    operator: opId,
    voucher: vchId,
    harga: v.harga,
    voucherName: v.nama,
  };
  const opName = cfg.operators[opId] || opId;

  if (cat.field === "barcode_voucher") {
    st.step = "barcode";
    return flowEdit(msg, st, `Paket: *${opName} — ${v.nama}*\nHarga: ${formatHarga(v.harga)}\n\nKetik *Kode/Barcode Voucher*:`);
  }
  const isId = cat.field === "id_plgn";
  const fieldLabel = isId ? "ID Pelanggan / Nomor Meter / ID Game" : "Nomor HP / tujuan";
  st.step = isId ? "idplgn" : "nomor";
  return flowEdit(msg, st, `Paket: *${opName} — ${v.nama}*\nHarga: ${formatHarga(v.harga)}\n\nKetik *${fieldLabel}* (atau /batal untuk batal):`);
}

/* Input ID Pelanggan / Nomor Meter / ID Game (kategori field=id_plgn).
 * Server order juga mewajibkan Nomor HP kontak untuk kategori ini [OBSERVED],
 * jadi setelah ID tersimpan flow lanjut meminta Nomor HP. */
async function handleIdInput(chatId, msg, st, text) {
  const cleaned = String(text).replace(/[^0-9]/g, "");
  if (!/^[0-9]{10,15}$/.test(cleaned)) {
    return reply(msg, "⚠️ ID Pelanggan/ID Game tidak valid. Masukkan 10-15 digit angka.");
  }
  if (!st.order.values) st.order.values = {};
  st.order.values.id_plgn = cleaned;
  st.step = "nomor";
  const op = st.cfg.operators[st.order.operator] || st.order.operator;
  const pairs = [
    ["Jenis", orderCatLabel(st, st.order.kategori)],
    ["Paket", op + " — " + st.order.voucherName],
    ["Harga", formatHarga(st.order.harga)],
    ["ID Pelanggan / Nomor Meter / ID Game", cleaned],
  ];
  return flowNewRich(
    msg,
    st,
    orderTableHtml("Ringkasan Order", pairs) + "\n<b>Sekarang ketik Nomor HP (kontak — untuk pemberitahuan):</b>",
    orderTableFallback("Ringkasan Order", pairs) + "\n\nSekarang ketik *Nomor HP* (kontak — untuk pemberitahuan):",
    []
  );
}

/* ==================== pembayaran & captcha & submit ==================== */

async function handlePayPick(chatId, msg, st, pay) {
  if (pay === "balance" && !isAllowed(chatId)) {
    return reply(msg, "🔒 Pembayaran *Saldo Akun* hanya untuk admin. Pilih QRIS.", { parse_mode: "Markdown" });
  }
  st.order.pembayaran = pay;
  const payName = (st.cfg.payments[pay] && st.cfg.payments[pay].nama) || pay;
  // Server asli tidak wajiban captcha: HTML /order tidak memuat captcha & POST captcha kosong tetap diproses [OBSERVED].
  // Jika server suatu saat mengaktifkan captcha, doSubmit mengirim gambar baru + meminta kode (fallback captchaFail).
  st.order.captcha = "";
  st.step = null;
  await flowEdit(msg, st, `Pembayaran: *${payName}*\n🔄 *Order diproses...*`, []);
  return doSubmit(chatId, msg, st);
}

/* Pesan bantuan verifikasi kata sandi (diminta / ditolak server konter). */
const PWD_NEEDED =
  "🔐 *Verifikasi kata sandi diperlukan.*\n" +
  "Server konter meminta verifikasi kata sandi akun sebelum order diproses.\n" +
  "• *Cara 1 (disarankan):* isi `KONTER_PASSWORD` (kata sandi login web konterpulsa) di Replit Secrets, lalu jalankan ulang bot.\n" +
  "• *Cara 2:* verifikasi kata sandi sekali di web konterpulsa.net, lalu tekan *Coba Lagi*.";
const PWD_DENIED =
  "🔐 *Verifikasi kata sandi ditolak.*\n" +
  "`KONTER_PASSWORD` di Secrets sepertinya bukan kata sandi akun web yang benar.\n" +
  "• Cara lain: buka web konterpulsa.net, verifikasi kata sandi sekali di sana, lalu tekan *Coba Lagi*.";

async function doSubmit(chatId, msg, st, opts = {}) {
  // guard klik ganda / dobel submit dalam <2 detik
  if (st.lastSubmitAt && Date.now() - st.lastSubmitAt < 2000) return;
  st.lastSubmitAt = Date.now();
  const o = st.order;
  const canvas = st.flowMsg;
  const payName = (st.cfg.payments[o.pembayaran] && st.cfg.payments[o.pembayaran].nama) || o.pembayaran;
  const spin = await startStream(chatId, "Memproses order...");
  // ambil csrf token segar dari home agar cocok dengan cookie
  let fresh;
  try {
    fresh = await order.getOrderConfig();
  } catch (e) {
    await bot.deleteMessage(chatId, canvas).catch(() => {});
    return spin.fail(
      "❌ *Gagal memuat konfigurasi order.*\nServer konter tidak merespons atau sesi login Anda kadaluarsa.\n\nCoba lagi dengan /order.",
      { parse_mode: "Markdown" }
    );
  }
  const csrf = fresh.csrfToken || st.cfg.csrfToken;

  // Verifikasi kata sandi akun web otomatis (sekali per sesi login) sebelum submit.
  // Web asli: GET /beli/password_verify?password=... lalu order bisa diproses [OBSERVED].
  if (!opts.noAutoVerify && fresh.passwordVerifyNeeded === true && PASSWORD) {
    const pv = await order.passwordVerify(PASSWORD);
    if (pv.json && pv.json.success === false) {
      await bot.deleteMessage(chatId, canvas).catch(() => {});
      return spin.fail(PWD_DENIED, {
        parse_mode: "Markdown",
        ...inlineButtons([[{ text: "🔄 Coba Lagi", data: "retry:submit" }]]),
      });
    }
  }

  const submit = await order.submitOrder({
    kategori: o.kategori,
    operator: o.operator,
    voucher: o.voucher,
    values: o.values,
    pembayaran: o.pembayaran,
    captcha: o.captcha,
    csrfToken: csrf,
  });

  let out;
  if (submit.json && submit.json.success) {
    let id = submit.json.id || (submit.json.data && submit.json.data.id) || submit.json.trx;
    if (!id && Array.isArray(submit.json.errors) === false) {
      try {
        const h = await akun.getHistory(1);
        id = h.rows[0] && h.rows[0].id;
      } catch (e) {
        id = "";
      }
    }
    const nomor = (o.values && (o.values.id_plgn || o.values.nomor_hp || o.values.barcode_voucher)) || "";
    await ledger.add({
      trx: String(id || ""),
      chat: chatId,
      user: userName(msg) || String(chatId),
      kategori: o.kategori,
      provider: (st.cfg.operators && st.cfg.operators[o.operator]) || o.operator,
      voucher: o.voucherName,
      nomor,
      harga: formatHarga(o.harga),
      pembayaran: payName,
      pembayaranKey: o.pembayaran,
      tanggal: new Date().toLocaleString("id-ID", { dateStyle: "short", timeStyle: "short" }),
      statusPembayaran: isQrisPay(o.pembayaran) ? "Pending" : "Lunas",
      statusPengisian: "Menunggu proses",
      status: "Pending",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const pairs = [
      ["Jenis", o.kategori],
      ["Paket", o.voucherName],
      ["Harga", formatHarga(o.harga)],
      ["Nomor", nomor],
      ["Pembayaran", payName],
      ["ID Transaksi", String(id || "")],
      ["Waktu", new Date().toLocaleString("id-ID", { dateStyle: "short", timeStyle: "short" })],
      ["Status Bayar", isQrisPay(o.pembayaran) ? "Pending" : "Lunas"],
      ["Status Isi", "Menunggu proses"],
    ];
    const note = isQrisPay(o.pembayaran) ? "Kirim QR untuk pembayaran..." : "Cek status: /riwayat";
    const html =
      "<b>✅ Order Sukses!</b>\n<table bordered>" +
      pairs.map(([k, v]) => "<tr><th>" + escHtml(k) + "</th><td>" + escHtml(v) + "</td></tr>").join("") +
      "</table>\n" + note;
    clearState(chatId);
    await spin.finishRich(
      html,
      inlineButtons([[{ text: "🗂 Lihat Riwayat", data: "menu:riwayat" }]])
    );
    bot.setMessageReaction(chatId, msg.message_id, "🎉").catch(() => {});
    await bot.deleteMessage(chatId, canvas).catch(() => {});

    if (isQrisPay(o.pembayaran) && id) {
      chatAction(chatId, "upload_photo");
      const s = await buildQrSet(id, null);
      if (s.buffer) {
        const orderQrSent = await bot.sendPhoto(chatId, s.buffer, {
          caption: "🧾 *Scan & bayar QRIS*\n" + s.buyer + "\n\nScan QR, bayar, lalu tekan *Konfirmasi Pembayaran*. Bot akan mengabari begitu lunas.",
          parse_mode: "Markdown",
          ...inlineButtons(confirmButton(id)),
        });
        trackQr(chatId, id, orderQrSent);
        startQrisPoll(chatId, id);
      } else {
        await reply({ chat: { id: chatId } }, "Order dibuat (#" + id + "). QR belum tersedia saat ini: " + (s.error || "cek /riwayat"), { parse_mode: "Markdown" });
      }
    }
    return;
  } else {
    const errs = submit.json && Array.isArray(submit.json.errors) ? submit.json.errors : ["Gagal memproses order (status " + submit.status + ")"];
    const errText = errs.join(" ").toLowerCase();
    const captchaFail = submit.status === 419 || /captcha|kode keamanan|csrf|token/.test(errText);
    await bot.deleteMessage(chatId, canvas).catch(() => {});
    if (captchaFail && st.order && st.order.pembayaran) {
      st.order.captcha = "";
      st.step = "wait_captcha";
      await spin.fail(
        "⚠️ *Captcha salah / verifikasi kedaluwarsa.*\nGambar baru dikirim di bawah — ketik kodenya lagi. Order tidak perlu diulang.",
        { parse_mode: "Markdown" }
      );
      await sendCaptcha(chatId);
      return;
    }
    // Server meminta verifikasi kata sandi (sesi web belum / tidak terverifikasi).
    if (order.needsPasswordVerify(errs)) {
      if (!opts.noAutoVerify && PASSWORD) {
        const pv = await order.passwordVerify(PASSWORD);
        if (pv.json && pv.json.success) {
          await spin.fail("🔐 Sesi web terverifikasi kata sandi — mengulang order…", { parse_mode: "Markdown" });
          st.lastSubmitAt = 0;
          return doSubmit(chatId, msg, st, { noAutoVerify: true });
        }
        st.lastSubmitAt = 0;
        return spin.fail(PWD_DENIED, {
          parse_mode: "Markdown",
          ...inlineButtons([[{ text: "🔄 Coba Lagi", data: "retry:submit" }]]),
        });
      }
      st.lastSubmitAt = 0;
      return spin.fail(PWD_NEEDED, {
        parse_mode: "Markdown",
        ...inlineButtons([[{ text: "🔄 Coba Lagi", data: "retry:submit" }]]),
      });
    }
    if (o.values && o.values.nomor_hp && order.isPhoneValidationError(errs)) {
      delete o.values.nomor_hp;
      st.step = "nomor";
      const isContact = o.field !== "nomor_hp";
      return spin.fail(
        isContact
          ? "⚠️ *Nomor HP (kontak) ditolak oleh situs.*\nKetik ulang nomor HP yang valid (contoh: `081234567890`). ID & paket Anda tetap tersimpan."
          : "⚠️ *Nomor tujuan ditolak oleh situs.*\nPeriksa nomor yang dimasukkan dan pastikan nomornya sesuai dengan provider/paket yang dipilih. Ketik ulang nomor tujuan (contoh: `081234567890`). Pilihan paket Anda tetap tersimpan.",
        { parse_mode: "Markdown" }
      );
    }
    // Status 403 dari server konter = pembatasan kirim beruntun (rate limit),
    // pulih setelah jeda ±30 detik [OBSERVED].
    if (submit.status === 403) {
      st.lastSubmitAt = 0;
      return spin.fail(
        "⏳ *Server menolak sementara (batas kirim).*\nOrder belum terkirim — permintaan terlalu cepat. Tunggu ±30 detik, lalu tekan *Coba Lagi*.",
        { parse_mode: "Markdown", ...inlineButtons([[{ text: "🔄 Coba Lagi", data: "retry:submit" }]]) }
      );
    }
    out = "❌ *Order gagal:*\n" + errs.map((e) => "• " + e).join("\n") + "\n\nSilakan coba lagi /order.";
    clearState(chatId);
    return spin.fail(out, { parse_mode: "Markdown" });
  }
}

/* ==================== detail riwayat ==================== */

async function handleHistoryDetail(chatId, msg, id) {
  if (!isAllowed(chatId)) {
    const e = ledger.get(id);
    if (!e || String(e.chat) !== String(chatId)) {
      return reply(msg, "🔒 Detail transaksi ini bukan milik Anda.");
    }
  }
  const spin = await startStream(chatId, "Mengambil detail transaksi...");
  try {
    const d = await akun.getHistoryDetail(id);
    const pairs = [
      ["Jenis Produk", d.jenisProduk],
      ["Provider", d.provider],
      ["Nominal", d.nominal],
      ["Nomor HP", d.noHp],
      ["Harga", d.harga],
      ["Pembayaran", d.pembayaran],
      ["Tgl Beli", tgTimeCell(d.tanggal)],
      ["Tgl Bayar", tgTimeCell(d.tanggalBayar)],
      ["Status Bayar", d.statusPembayaran],
      ["Status Isi", d.statusPengisian],
      ["SN/Ref", d.snRef],
      ["ID Pelanggan", d.idPelanggan],
      ["Token", d.token],
    ].filter(([k, v]) => v && v !== "-");
    const html =
      `<b>🔍 Detail Transaksi #${escHtml(id)}</b>\n<table bordered>` +
      pairs
        .map(([k, v]) => {
          const cell = String(v).includes("<tg-time ") ? v : escHtml(v);
          return `<tr><th>${escHtml(k)}</th><td>${cell}</td></tr>`;
        })
        .join("") +
      "</table>";
    const btns = [[{ text: "🖨️ Cetak Struk", data: "struk:" + id }], [{ text: "⬅️ Riwayat", data: "menu:riwayat" }]];
    return spin.finishRich(html, {
      reply_markup: inlineButtons(btns).reply_markup,
    });
  } catch (e) {
    return spin.fail("Gagal: " + e.message);
  }
}

async function handleStruk(chatId, msg, id) {
  const idn = parseId(String(id));
  if (!isAllowed(chatId)) {
    const e = ledger.get(idn);
    if (!e || String(e.chat) !== String(chatId)) {
      return reply(msg, "🔒 Ini bukan transaksi Anda.");
    }
  }
  const spin = await startStream(chatId, "Membuat struk pembayaran...");
  chatAction(chatId, "upload_photo");
  try {
    const entry = ledger.get(idn);
    const d = await akun.getHistoryDetail(idn);
    const sell = roundSell(d.harga);
    const buf = await generateStruk({
      trx: idn,
      tanggal: d.tanggal,
      produk: (d.jenisProduk ? d.jenisProduk + " — " : "") + (d.nominal || d.paket || "-"),
      provider: d.provider,
      nomor: d.noHp,
      idPelanggan: d.idPelanggan,
      pelanggan: entry && entry.user ? entry.user : "",
      metode: d.pembayaran,
      harga: formatRp(sell),
      snRef: d.snRef,
      token: d.token,
      status: d.statusPengisian || d.statusPembayaran,
    });
    if (!buf) return spin.fail("Gagal membuat gambar struk.");
    return spin.finishPhoto(buf, {
      caption: "🧾 *Struk pembayaran #" + idn + "*\nKirim gambar ini ke pelanggan.",
      parse_mode: "Markdown",
      reply_markup: inlineButtons([[{ text: "⬅️ Detail", data: "hist:" + idn }]]).reply_markup,
    });
  } catch (e) {
    return spin.fail("Gagal membuat struk: " + e.message);
  }
}

/* ==================== message capture (reply keyboard, nomor & captcha) ==================== */

function startCari(msg) {
  const st = getState(msg.chat.id);
  st.cariWait = true;
  return reply(
    msg,
    "🔍 *Cari Harga*\nKetik *kata kunci* yang mau dicari.\nContoh: `axis 5`, `10 gb telkomsel`\n\nKetik /batal untuk membatalkan.",
    { parse_mode: "Markdown" }
  );
}

const REPLY_ACTION = {
  "🔍 Cari Harga": startCari,
  "💰 Saldo Akun": (msg) => guard(doSaldo)(msg),
  "📋 Riwayat": (msg) => doRiwayat(msg),
  "🧾 Mutasi": (msg) => guard(doMutasi)(msg),
  "🔔 Notifikasi": (msg) => guard(doNotifikasi)(msg),
  "🛒 Order": (msg) => doOrder(msg),
  "➕ Deposit": (msg) => doDeposit(msg),
  "❓ Bantuan": async (msg) => {
    await reply(msg, helpFor(msg.chat.id), { parse_mode: "HTML" });
    return showMainMenu(msg.chat.id);
  },
};

bot.on("message", async (msg) => {
  if (!msg.text) return;
  const chatId = msg.chat.id;
  if (isRateLimited(chatId)) {
    console.log("[RL] chat=" + chatId + " pesan di-rate-limit (tanpa balasan, anti-spam)");
    return;
  }
  const st = getState(chatId);
  const text = msg.text.trim();

  const action = REPLY_ACTION[text];
  if (action) {
    if (st && st.step) {
      return reply(msg, "Masih dalam proses order. Ketik /batal untuk batal, lalu gunakan menu lagi.");
    }
    if (st && st.cariWait && action !== startCari) delete st.cariWait;
    return action(msg);
  }

  if (text.startsWith("/")) {
    if (text === "/batal" && st && st.cariWait) {
      delete st.cariWait;
      return reply(msg, "Pencarian dibatalkan.");
    }
    const hint = util.suggestCommand(text, BOT_COMMANDS);
    return reply(
      msg,
      "❓ Perintah tidak dikenal" + (hint ? ". Maksud Anda: /" + hint + "?" : "") +
      "\nKetik /help untuk daftar lengkap perintah.",
      { parse_mode: "Markdown", reply_markup: { remove_keyboard: true } }
    );
  }

  if (st && st.cariWait) {
    delete st.cariWait;
    return handleCari(msg, text);
  }

  if (st.depStep === "amount") {
    const nominal = parseInt(text.replace(/[^0-9]/g, ""), 10);
    if (!nominal || nominal < 10000) {
      return reply(msg, "Nominal minimal *Rp 10.000*. Ketik ulang nominal (atau /batal):", { parse_mode: "Markdown", ...removeKeyboard() });
    }
    st.dep.amount = nominal;
    st.depStep = "choose_pay";
    chatAction(chatId);
    try {
      const m = await akun.getDepositMethods();
      st.dep.methods = m.methods;
      st.dep.csrf = m.csrf;
    } catch (e) {
      clearDep(chatId);
      return reply(msg, "Gagal memuat metode pembayaran: " + e.message);
    }
    if (!(st.dep.methods || []).length) {
      clearDep(chatId);
      return reply(msg, "Tidak ada metode pembayaran deposit tersedia saat ini.");
    }
    const rows = chunk(st.dep.methods.map((x) => ({ text: x.label, data: "dep:pay:" + x.value })), 2);
    rows.push([{ text: "⬅️ Menu Utama", data: "menu" }]);
    return depNew(msg, st, `Nominal deposit: *${formatHarga(nominal)}*\nPilih *metode pembayaran*:`, rows);
  }

  if (!st.step) return;

  if (st.step === "barcode") {
    st.order.values = { barcode_voucher: text };
    st.step = "nomor";
    const op = st.cfg.operators[st.order.operator] || st.order.operator;
    const pairs = [
      ["Jenis", orderCatLabel(st, st.order.kategori)],
      ["Paket", op + " — " + st.order.voucherName],
      ["Harga", formatHarga(st.order.harga)],
      ["Kode/Barcode", text],
    ];
    return flowNewRich(
      msg,
      st,
      orderTableHtml("Ringkasan Order", pairs) + "\n<b>Sekarang ketik Nomor HP tujuan:</b>",
      orderTableFallback("Ringkasan Order", pairs) + "\n\nSekarang ketik *Nomor HP* tujuan:",
      []
    );
  }

  if (st.step === "idplgn") {
    return handleIdInput(chatId, msg, st, text);
  }

  if (st.step === "nomor") {
    if (!st.order.values) st.order.values = {};
    const field = st.order.field || "nomor_hp";
    const isIdCat = field === "id_plgn";
    // Kategori ID (PLN/game/tagihan dsb.): ID dulu, lalu Nomor HP kontak.
    // Bila ID belum tersimpan (sesi lama), input di step ini dianggap ID.
    if (isIdCat && !st.order.values.id_plgn) {
      return handleIdInput(chatId, msg, st, text);
    }

    let cleaned = text.replace(/[^0-9]/g, "");
    if (cleaned.startsWith("62") && cleaned.length >= 11) cleaned = "0" + cleaned.slice(2);
    if (!/^[0-9]{10,13}$/.test(cleaned)) {
      return reply(msg, "⚠️ Nomor HP tidak valid. Masukkan 10-13 digit angka.\nContoh: 081234567890");
    }
    if (!isIdCat) {
      // Nomor tujuan (pulsa/barcode): cocokkan prefix provider bila validator tersedia.
      const vx = validatorForOp(st, st.order.operator);
      const vres = vx ? checkNomorPrefix(vx, cleaned) : true;
      if (vres !== true) {
        return reply(
          msg,
          "⚠️ Nomor *" + cleaned + "* tidak cocok untuk *" + (vx.nama || "provider ini") + "*.\nPrefix contoh: `" + vres.examples + "`\n\nKetik ulang nomor yang benar (atau /batal):",
          { parse_mode: "Markdown" }
        );
      }
    }

    st.order.values.nomor_hp = cleaned;
    const pay = st.cfg.payments;
    const rows = [];
    if (isAllowed(chatId) && pay.balance) rows.push([{ text: "Saldo Akun (" + formatHarga(st.order.harga) + ")", data: "pay:balance" }]);
    const qk = qrisKey(pay);
    if (qk) rows.push([{ text: "QRIS (" + formatHarga(st.order.harga) + ")", data: "pay:" + qk }]);
    if (!rows.length) {
      bot.editMessageText(chatId, st.flowMsg, "⚠️ Pembayaran tidak tersedia.", {
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {});
      clearState(chatId);
      return reply(msg, "Tidak ada metode pembayaran tersedia untuk user biasa saat ini (QRIS tidak tersedia).", removeKeyboard());
    }
    st.step = "pembayaran";
    const op = st.cfg.operators[st.order.operator] || st.order.operator;
    const pairs = [
      ["Jenis", orderCatLabel(st, st.order.kategori)],
      ["Paket", op + " — " + st.order.voucherName],
      ["Harga", formatHarga(st.order.harga)],
    ];
    if (st.order.values.id_plgn) pairs.push(["ID Pelanggan / Nomor Meter / ID Game", st.order.values.id_plgn]);
    pairs.push([isIdCat ? "Nomor HP" : "Nomor", cleaned]);
    return flowNewRich(
      msg,
      st,
      orderTableHtml("Ringkasan Order", pairs) + "\n<b>Pilih metode pembayaran:</b>",
      orderTableFallback("Ringkasan Order", pairs) + "\n\nPilih *metode pembayaran*:",
      rows
    );
  }

  if (st.step === "wait_captcha") {
    st.order.captcha = text;
    return doSubmit(chatId, msg, st);
  }
});

/* ==================== boot ==================== */

console.log("KonterBot sedang berjalan.");
console.log(
  LOADED_FROM_FILE
    ? "Konfigurasi dibaca dari file .env"
    : "Konfigurasi dibaca dari environment/Replit Secrets"
);
if (!process.env.TELEGRAM_BOT_TOKEN && !require("./config").BOT_TOKEN) {
  console.error("WARNING: TELEGRAM_BOT_TOKEN belum diisi.");
}
if (!require("./config").BASE_URL) {
  console.error("WARNING: KONTER_BASE_URL belum diisi (isi di .env / secrets).");
}
const cfgCheck = require("./config");
if (!cfgCheck.ALLOWED_CHAT_IDS || cfgCheck.ALLOWED_CHAT_IDS.length === 0) {
  console.warn("WARNING: ALLOWED_CHAT_IDS kosong — /saldo, /mutasi, /notifikasi DIBUKA untuk semua chat (TIDAK disarankan).");
}