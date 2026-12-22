import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import { mkdir, chmod, rm } from 'node:fs/promises';
import { config } from './config.js';
import { imageToSticker, videoToStickerWithSound, textToSticker } from './converter.js';
import { downloadMedia, extractUrl } from './downloader.js';
import { classifySocialUrl, downloadSocialVideo } from './social.js';
import { GreetedStore, isPrivateJid, welcomeText } from './welcome.js';

const greetedStore = new GreetedStore('greeted.json');

const logger = pino({ level: 'silent' });

// Rate limit sederhana per pengirim: timestamp request dalam 60 detik terakhir.
const hits = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k);
}, 60_000).unref();
function rateLimited(jid) {
  const now = Date.now();
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k);
    if (hits.size > 10000 && !hits.has(jid)) return true; // hard cap anti memory exhaustion
  }
  const list = (hits.get(jid) || []).filter((t) => now - t < 60_000);
  if (list.length >= config.rateLimitPerMinute) {
    hits.set(jid, list);
    return true;
  }
  list.push(now);
  hits.set(jid, list);
  return false;
}

function mediaOf(message) {
  const m = normalizeMessageContent(message);
  if (!m) return null;
  if (m.imageMessage) return { kind: 'image', node: m.imageMessage, caption: m.imageMessage.caption || '' };
  if (m.videoMessage) {
    return {
      kind: m.videoMessage.gifPlayback ? 'gif' : 'video',
      node: m.videoMessage,
      caption: m.videoMessage.caption || '',
    };
  }
  if (m.documentMessage && /image|video/.test(m.documentMessage.mimetype || '')) {
    return {
      kind: (m.documentMessage.mimetype || '').startsWith('video') ? 'video' : 'image',
      node: m.documentMessage,
      caption: m.documentMessage.caption || '',
    };
  }
  return null;
}

function textOf(message) {
  const m = normalizeMessageContent(message);
  return (
    m?.conversation ||
    m?.extendedTextMessage?.text ||
    m?.imageMessage?.caption ||
    m?.videoMessage?.caption ||
    ''
  );
}

function quotedMessage(message) {
  const m = normalizeMessageContent(message);
  return m?.extendedTextMessage?.contextInfo?.quotedMessage || null;
}

const HELP =
  `Halo! Kirim gambar, video, GIF, atau link gambar/GIF langsung, nanti kubalas jadi stiker.\n\n` +
  `Command:\n` +
  `${config.prefix}sticker / ${config.prefix}s - reply gambar/video pakai ini, atau jadikan caption\n` +
  `${config.prefix}sticker <link> - stiker dari link gambar/GIF/video, termasuk Facebook/Instagram/TikTok/X/YouTube\n` +
  `${config.prefix}sticker pack|author - atur nama pack stiker ini, contoh: ${config.prefix}s Kucing Lucu|Miku\n` +
  `${config.prefix}text <tulisan> - stiker teks\n` +
  `${config.prefix}ping - cek bot hidup\n` +
  `${config.prefix}help - bantuan ini\n\n` +
  `Built by chmt x miku`;

// Kirim stiker; kalau ada suara, lampirkan sebagai sound sticker asli
// (stickerMessage + audioMessage, bisa disimpan penerima ke Favorites/pack).
// Kalau jalur bersuara ditolak, ulangi bisu supaya stiker tetap sampai.
async function sendSticker(reply, sticker, sound) {
  if (!sound) return reply({ sticker });
  try {
    return await reply({ sticker, sound });
  } catch (e) {
    console.error('kirim sound sticker gagal, ulangi bisu:', e.message);
    return reply({ sticker });
  }
}

async function handleInner(sock, msg) {
  const jid = msg.key.remoteJid;
  if (!jid || jid === 'status@broadcast' || msg.key.fromMe) return;
  const sender = msg.key.participant || jid;
  const text = textOf(msg.message).trim();
  const prefix = config.prefix;
  const prefixRe = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const isStickerCmd = new RegExp(`^${prefixRe}(sticker|s)(\\s|$)`, 'i').test(text);
  const isTextCmd = new RegExp(`^${prefixRe}text(\\s|$)`, 'i').test(text);
  const isHelpCmd = new RegExp(`^${prefixRe}(help|menu)(\\s|$)`, 'i').test(text);
  const isPingCmd = new RegExp(`^${prefixRe}ping(\\s|$)`, 'i').test(text);

  const reply = (content) => sock.sendMessage(jid, content, { quoted: msg });

  // Sambutan chat pertama, chat pribadi saja, sekali per user.
  // Media/link di pesan pertama tetap diproses setelah sambutan.
  let welcomed = false;
  if (isPrivateJid(jid)) {
    welcomed = await greetedStore.mark(jid);
    if (welcomed) await reply({ text: welcomeText(prefix) }).catch(() => {});
  }

  if (isPingCmd) return reply({ text: 'Pong! MikuSticker hidup, kirim gambar/video/GIF/link aja.' });
  if (isHelpCmd) return welcomed ? undefined : reply({ text: HELP });

  // Nama pack kustom: ".sticker Nama Pack|Author" pada media/quote.
  let packName = config.packName;
  let packAuthor = config.packAuthor;
  const cmdArg = isStickerCmd ? text.replace(new RegExp(`^${prefixRe}(sticker|s)\\s*`, 'i'), '') : '';
  if (cmdArg.includes('|')) {
    const [p, a] = cmdArg.split('|').map((s) => s.trim());
    if (p) packName = p.slice(0, 50);
    if (a) packAuthor = a.slice(0, 50);
  }
  const opts = { packName, packAuthor };

  // 1) Stiker teks
  if (isTextCmd) {
    const body = text.replace(new RegExp(`^${prefixRe}text\\s*`, 'i'), '');
    if (!body) return reply({ text: `Tulis teksnya ya, contoh: ${prefix}text halo dunia` });
    if (rateLimited(sender)) return reply({ text: 'Sabar dulu ya, kebanyakan request. Tunggu sebentar.' });
    try {
      return await reply({ sticker: await textToSticker(body, opts) });
    } catch (e) {
      console.error('text sticker gagal:', e.message);
      return reply({ text: 'Yah gagal bikin stiker teksnya, coba lagi ya.' });
    }
  }

  // 2) Media langsung, media dengan caption command, atau quoted media.
  const ownMedia = mediaOf(msg.message);
  const quoted = quotedMessage(msg.message);
  const quotedMedia = quoted ? mediaOf(quoted) : null;
  const media = ownMedia || (isStickerCmd ? quotedMedia : null);

  if (media && (config.autoConvert || isStickerCmd)) {
    if (Number(media.node.fileLength || 0) > config.maxFileBytes) {
      return reply({ text: 'File-nya kegedean, maksimal 15MB ya.' });
    }
    if (rateLimited(sender)) return reply({ text: 'Sabar dulu ya, kebanyakan request. Tunggu sebentar.' });
    try {
      const source = ownMedia ? msg : { key: msg.key, message: quoted };
      const buffer = await downloadMediaMessage(source, 'buffer', {}, { logger });
      if (buffer.length > config.maxFileBytes) {
        return reply({ text: 'File-nya kegedean, maksimal 15MB ya.' });
      }
      if (media.kind === 'image') return await reply({ sticker: await imageToSticker(buffer, opts) });
      const { sticker, sound } = await videoToStickerWithSound(buffer, opts);
      return await sendSticker(reply, sticker, sound);
    } catch (e) {
      console.error('convert media gagal:', e.message);
      return reply({ text: 'Yah gagal convert jadi stiker, coba file lain ya.' });
    }
  }

  // 3) Link gambar/GIF/video di chat, tanpa command pun auto convert.
  const url = extractUrl(text);
  if (url && (config.autoConvert || isStickerCmd)) {
    if (rateLimited(sender)) return reply({ text: 'Sabar dulu ya, kebanyakan request. Tunggu sebentar.' });
    try {
      const social = classifySocialUrl(url);
      const { buffer, kind } = social
        ? await downloadSocialVideo(url, { ytDlpPath: config.ytDlpPath })
        : await downloadMedia(url, { maxBytes: config.maxFileBytes });
      if (kind === 'image') return await reply({ sticker: await imageToSticker(buffer, opts) });
      const { sticker, sound } = await videoToStickerWithSound(buffer, opts);
      return await sendSticker(reply, sticker, sound);
    } catch (e) {
      console.error('convert link gagal:', e.message);
      return reply({
        text: 'Gagal ambil dari link itu. Pastikan videonya publik ya, yang privat atau butuh login tidak bisa kuambil.',
      });
    }
  }

  if (isStickerCmd) {
    return reply({
      text: `Kirim gambar/video/GIF, reply media pakai ${prefix}sticker, atau kasih link gambar/GIF ya.`,
    });
  }
}

// Batasi konversi bersamaan supaya spam tidak menghabiskan CPU/RAM VPS.
let activeJobs = 0;
const jobQueue = [];
async function handle(sock, msg) {
  if (activeJobs >= 2) {
    if (jobQueue.length >= 10) {
      const jid = msg.key.remoteJid;
      if (jid && !msg.key.fromMe) {
        await sock.sendMessage(jid, { text: 'Bot lagi rame, coba lagi sebentar ya.' }, { quoted: msg }).catch(() => {});
      }
      return;
    }
    await new Promise((resolve) => jobQueue.push(resolve));
  }
  activeJobs++;
  try {
    await handleInner(sock, msg);
  } finally {
    activeJobs--;
    const next = jobQueue.shift();
    if (next) next();
  }
}

let lastPairingRequestAt = 0;

async function start() {
  await mkdir('auth', { recursive: true, mode: 0o700 }).catch(() => {});
  await chmod('auth', 0o700).catch(() => {});
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: ['MikuSticker', 'Chrome', '1.0.0'],
    markOnlineOnConnect: false,
  });

  sock.ev.on('creds.update', saveCreds);

  // Pairing code mode: nomor cadangan di PAIRING_NUMBER, belum terdaftar.
  // Minta kode sekali per 2 menit supaya reconnect tidak mengganti kode
  // yang sedang mau dimasukkan user.
  if (config.pairingNumber && !sock.authState.creds.registered) {
    const wait = Math.max(3000, 120_000 - (Date.now() - lastPairingRequestAt));
    setTimeout(async () => {
      if (sock.authState.creds.registered) return;
      lastPairingRequestAt = Date.now();
      try {
        const code = await sock.requestPairingCode(config.pairingNumber);
        const pretty = code?.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        console.log(`PAIRING_CODE=${pretty}`);
        console.log('Masukkan di WhatsApp nomor cadangan: Perangkat tertaut > Tautkan perangkat > Tautkan dengan nomor telepon.');
      } catch (e) {
        console.error('minta pairing code gagal:', e.message);
      }
    }, wait).unref?.();
  }

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr && !config.pairingNumber) {
      console.log('\nScan QR ini pakai nomor CADANGAN (jangan nomor utama):');
      console.log('WhatsApp > Perangkat tertaut > Tautkan perangkat\n');
      qrcode.generate(qr, { small: true });
      QRCode.toFile('qr.png', qr, { width: 640, margin: 2 })
        .then(() => chmod('qr.png', 0o600))
        .then(() => console.log('QR PNG tersimpan di qr.png'))
        .catch((e) => console.error('gagal simpan qr.png:', e.message));
    }
    if (connection === 'open') {
      console.log('Bot terhubung, siap convert stiker.');
      rm('qr.png', { force: true }).catch(() => {});
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      console.log('Koneksi putus, kode:', code, loggedOut ? '(logged out, hapus folder auth/ lalu scan ulang)' : '(reconnect...)');
      if (!loggedOut) setTimeout(start, 3000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        await handle(sock, msg);
      } catch (e) {
        console.error('handle pesan gagal:', e.message);
      }
    }
  });
}

start().catch((e) => {
  console.error('Bot gagal start:', e);
  process.exit(1);
});
