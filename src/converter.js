import sharp from 'sharp';
import webp from 'node-webpmux';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';

const execFileAsync = promisify(execFile);

// Pakai ffmpeg sistem kalau ada, fallback ke ffmpeg-static bawaan paket.
async function resolveFfmpeg() {
  try {
    await execFileAsync('ffmpeg', ['-version']);
    return 'ffmpeg';
  } catch {
    return ffmpegStatic;
  }
}

/**
 * Sisipkan metadata pack stiker WhatsApp (EXIF) ke buffer WebP.
 * Format JSON yang dibaca WhatsApp: sticker-pack-id/name/publisher.
 */
export async function addExif(webpBuffer, { packName = 'MikuSticker', packAuthor = 'Miku' } = {}) {
  const json = {
    'sticker-pack-id': 'com.mikusticker.bot',
    'sticker-pack-name': packName,
    'sticker-pack-publisher': packAuthor,
    'emojis': [''],
  };
  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf-8');
  // Header TIFF minimal yang menunjuk ke JSON di atas (cara standar stiker WA).
  const exif = Buffer.concat([
    Buffer.from([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57,
      0x07, 0x00,
    ]),
    Buffer.from([
      jsonBuffer.length & 0xff,
      (jsonBuffer.length >> 8) & 0xff,
      (jsonBuffer.length >> 16) & 0xff,
      (jsonBuffer.length >> 24) & 0xff,
    ]),
    Buffer.from([0x16, 0x00, 0x00, 0x00]),
    jsonBuffer,
  ]);
  const img = new webp.Image();
  await img.load(webpBuffer);
  img.exif = exif;
  return img.save(null);
}

/**
 * Gambar (PNG/JPG/WebP/dll) -> stiker statis 512x512 WebP.
 * Aspek dipertahankan, sisa ruang diisi transparan.
 * Target di bawah 100KB (batas stiker statis WhatsApp), quality diturunkan bertahap.
 */
export async function imageToSticker(buffer, opts = {}) {
  const base = sharp(buffer, { animated: false, limitInputPixels: 40_000_000, failOn: 'error' })
    .rotate() // hormati EXIF orientation foto HP
    .resize(512, 512, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    });

  let out = null;
  for (const quality of [85, 70, 55, 40, 25]) {
    out = await base.clone().webp({ quality, alphaQuality: 90 }).toBuffer();
    if (out.length <= 100 * 1024) break;
  }
  return addExif(out, opts);
}

/**
 * Video/GIF -> stiker animasi 512x512 WebP.
 * Maksimal 6 detik pertama, target di bawah 480KB supaya penerima bisa
 * menyimpan stiker ke Favorites/pack (plafon database favorites ~500KB).
 * Kalau masih kegedean, fps dan quality diturunkan bertahap.
 */
export async function videoToSticker(buffer, opts = {}) {
  const { sticker } = await videoToStickerWithSound(buffer, { ...opts, sound: false });
  return sticker;
}

/**
 * Video -> stiker animasi + suara asli (sound sticker WhatsApp).
 * Suara diekstrak jadi Ogg Opus mono 32kbps, maksimal 6 detik mengikuti
 * stikernya, jauh di bawah batas Baileys/WhatsApp (1MB, 30 detik) dan
 * batas pack (256KB, 10 detik) supaya tetap bisa disimpan penerima.
 * GIF / video tanpa trek audio -> sound null, stiker bisu seperti biasa.
 */
export async function videoToStickerWithSound(buffer, opts = {}) {
  const ffmpeg = await resolveFfmpeg();
  const dir = await mkdtemp(join(tmpdir(), 'sticker-'));
  const input = join(dir, 'input');
  const output = join(dir, 'output.webp');
  await writeFile(input, buffer);
  // Tolak dimensi ekstrem sebelum decode penuh (video bomb).
  let hasAudio = false;
  try {
    const probe = await execFileAsync(ffmpeg, ['-nostdin', '-i', input], { timeout: 15_000, maxBuffer: 1024 * 1024 }).catch((e) => e);
    const info = String(probe.stderr || probe.stdout || '');
    const dim = info.match(/Video:[^\n]*?\b(\d{2,6})x(\d{2,6})\b/);
    if (dim && (Number(dim[1]) > 4096 || Number(dim[2]) > 4096)) {
      throw new Error('dimensi video kegedean');
    }
    hasAudio = /Stream #[^\n]*Audio:/.test(info);
  } catch (e) {
    if (e.message === 'dimensi video kegedean') { await rm(dir, { recursive: true, force: true }); throw e; }
  }

  const attempts = [
    { fps: 15, quality: 60 },
    { fps: 12, quality: 45 },
    { fps: 10, quality: 35 },
    { fps: 8, quality: 25 },
    { fps: 6, quality: 18 },
  ];

  try {
    let out = null;
    for (const { fps, quality } of attempts) {
      const vf =
        `fps=${fps},` +
        'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,' +
        'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,' +
        'format=yuva420p';
      await execFileAsync(ffmpeg, [
        '-nostdin', '-protocol_whitelist', 'file',
        '-y', '-i', input,
        '-t', '6',
        '-vf', vf,
        '-c:v', 'libwebp_anim',
        '-lossless', '0',
        '-q:v', String(quality),
        '-loop', '0',
        '-an', '-map_metadata', '-1',

        output,
      ], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
      out = await readFile(output);
      if (out.length <= 480 * 1024) break;
    }
    const sticker = await addExif(out, opts);
    let sound = null;
    if (opts.sound !== false && hasAudio) {
      try {
        const soundPath = join(dir, 'sound.ogg');
        await execFileAsync(ffmpeg, [
          '-nostdin', '-protocol_whitelist', 'file',
          '-y', '-i', input,
          '-t', '6',
          '-vn', '-map_metadata', '-1',
          '-c:a', 'libopus', '-b:a', '32k', '-ac', '1', '-ar', '48000',
          soundPath,
        ], { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
        const audio = await readFile(soundPath);
        // Ogg Opus valid + di bawah batas pack 256KB, kalau tidak, bisu saja.
        if (audio.length > 0 && audio.length <= 256 * 1024 &&
            audio.toString('latin1', 0, 4) === 'OggS' &&
            audio.subarray(0, 512).includes('OpusHead')) {
          sound = audio;
        }
      } catch {
        sound = null; // ekstraksi suara gagal tidak boleh menggagalkan stiker
      }
    }
    return { sticker, sound };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Teks -> stiker statis (teks putih outline hitam di tengah, transparan).
 */
export async function textToSticker(text, opts = {}) {
  const clean = String(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, 80).trim();
  if (!clean) throw new Error('teks kosong');
  const escaped = clean
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
  // Ukuran font menyesuaikan panjang teks, bungkus manual per ~14 karakter.
  const words = escaped.split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > 14 && line) {
      lines.push(line.trim());
      line = w;
    } else {
      line += ' ' + w;
    }
  }
  if (line.trim()) lines.push(line.trim());
  const shown = lines.slice(0, 5);
  const fontSize = shown.length <= 2 ? 72 : shown.length <= 3 ? 58 : 46;
  const startY = 256 - ((shown.length - 1) * fontSize * 0.65);
  const tspans = shown
    .map((l, i) => `<tspan x="256" y="${startY + i * fontSize * 1.3}">${l}</tspan>`)
    .join('');
  const svg = `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
    <text font-family="DejaVu Sans, Arial, sans-serif" font-size="${fontSize}" font-weight="bold"
      fill="#ffffff" stroke="#000000" stroke-width="8" paint-order="stroke"
      text-anchor="middle" dominant-baseline="middle">${tspans}</text>
  </svg>`;
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  return imageToSticker(png, opts);
}
