import { existsSync } from 'node:fs';

// Load .env kalau ada (Node 20.12+ punya process.loadEnvFile bawaan)
if (existsSync('.env') && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile('.env'); } catch { /* abaikan, pakai default */ }
}

export const config = {
  packName: process.env.PACK_NAME || 'MikuSticker',
  packAuthor: process.env.PACK_AUTHOR || 'Miku',
  prefix: process.env.PREFIX || '.',
  maxFileBytes: (Number(process.env.MAX_FILE_MB) || 15) * 1024 * 1024,
  rateLimitPerMinute: Number(process.env.RATE_LIMIT_PER_MINUTE) || 10,
  autoConvert: (process.env.AUTO_CONVERT ?? 'true').toLowerCase() !== 'false',
  // Nomor cadangan bot format internasional tanpa + (contoh 62812xxxxxxx).
  // Kalau diisi dan belum terdaftar, bot minta pairing code, bukan QR.
  // Path binary yt-dlp untuk link video sosial (Facebook/IG/TikTok/X/YouTube).
  ytDlpPath: process.env.YTDLP_PATH || 'yt-dlp',
  pairingNumber: (process.env.PAIRING_NUMBER || '').replace(/\D/g, ''),
};
