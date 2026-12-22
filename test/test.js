import assert from 'node:assert';
import http from 'node:http';
import sharp from 'sharp';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { imageToSticker, videoToSticker, videoToStickerWithSound, textToSticker } from '../src/converter.js';
import { downloadMedia, isPrivateIP, sniffKind } from '../src/downloader.js';
import { GreetedStore, isPrivateJid, welcomeText } from '../src/welcome.js';
import { classifySocialUrl, buildYtDlpArgs } from '../src/social.js';

const execFileAsync = promisify(execFile);
let passed = 0;
function ok(name, cond) {
  assert.ok(cond, name);
  passed++;
  console.log('PASS', name);
}

// --- fixture: PNG transparan 800x400 (bukan persegi, ada alpha) ---
const png = await sharp({
  create: { width: 800, height: 400, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
})
  .composite([{
    input: Buffer.from(
      '<svg width="800" height="400"><circle cx="400" cy="200" r="150" fill="#22cc88"/></svg>',
    ),
  }])
  .png()
  .toBuffer();

const sticker = await imageToSticker(png, { packName: 'Test Pack', packAuthor: 'Tester' });
const meta = await sharp(sticker).metadata();
ok('stiker statis format webp', meta.format === 'webp');
ok('stiker statis 512x512', meta.width === 512 && meta.height === 512);
ok(`stiker statis di bawah 100KB (${sticker.length} bytes)`, sticker.length <= 100 * 1024);
ok('stiker statis ada alpha', meta.hasAlpha === true);
ok('EXIF pack name tersisip', sticker.includes(Buffer.from('Test Pack')));
ok('EXIF author tersisip', sticker.includes(Buffer.from('Tester')));

// --- fixture: MP4 pendek 2 detik ---
const dir = await mkdtemp(join(tmpdir(), 'sticker-test-'));
const mp4Path = join(dir, 'sample.mp4');
await execFileAsync('ffmpeg', [
  '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=2',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', mp4Path,
]);
const mp4 = await readFile(mp4Path);
const anim = await videoToSticker(mp4, { packName: 'Anim Pack', packAuthor: 'Tester' });
const animMeta = await sharp(anim, { animated: true }).metadata();
ok('stiker animasi format webp', animMeta.format === 'webp');
ok('stiker animasi 512x512', animMeta.width === 512);
ok(`stiker animasi multi-frame (pages=${animMeta.pages})`, (animMeta.pages || 1) > 1);
ok(`stiker animasi di bawah 500KB (${anim.length} bytes)`, anim.length <= 500 * 1024);
ok('EXIF stiker animasi tersisip', anim.includes(Buffer.from('Anim Pack')));
ok(`stiker animasi di bawah 480KB biar bisa disimpan (${anim.length} bytes)`, anim.length <= 480 * 1024);

// --- sound sticker: MP4 dengan trek audio ---
const mp4SoundPath = join(dir, 'sample-sound.mp4');
await execFileAsync('ffmpeg', [
  '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=15:duration=2',
  '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', mp4SoundPath,
]);
const mp4Sound = await readFile(mp4SoundPath);
const withSound = await videoToStickerWithSound(mp4Sound, { packName: 'Sound Pack', packAuthor: 'Tester' });
ok('sound sticker: stiker animasi webp 512', (await sharp(withSound.sticker, { animated: true }).metadata()).width === 512);
ok('sound sticker: suara ada', Buffer.isBuffer(withSound.sound) && withSound.sound.length > 0);
ok('sound sticker: suara Ogg Opus', withSound.sound.toString('latin1', 0, 4) === 'OggS' && withSound.sound.subarray(0, 512).includes('OpusHead'));
ok(`sound sticker: suara di bawah 256KB (${withSound.sound.length} bytes)`, withSound.sound.length <= 256 * 1024);
const silent = await videoToStickerWithSound(mp4, {});
ok('video tanpa audio tetap bisu (sound null)', silent.sound === null && Buffer.isBuffer(silent.sticker));

// --- stiker teks ---
const textSticker = await textToSticker('halo dunia', { packName: 'Teks', packAuthor: 'Tester' });
const textMeta = await sharp(textSticker).metadata();
ok('stiker teks 512x512 webp', textMeta.format === 'webp' && textMeta.width === 512 && textMeta.height === 512);

// --- downloader: server lokal fixture PNG + GIF animasi ---
const gifPath = join(dir, 'sample.gif');
await execFileAsync('ffmpeg', [
  '-y', '-f', 'lavfi', '-i', 'testsrc=size=200x200:rate=10:duration=1', gifPath,
]);
const gif = await readFile(gifPath);
ok('sniff GIF', sniffKind(gif) === 'gif');
ok('sniff PNG', sniffKind(png) === 'image');
ok('sniff MP4', sniffKind(mp4) === 'video');
ok('sniff HTML ditolak', sniffKind(Buffer.from('<html><body>hi</body></html>')) === null);

const server = http.createServer((req, res) => {
  if (req.url === '/img.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); }
  else if (req.url === '/anim.gif') { res.writeHead(200, { 'content-type': 'image/gif' }); res.end(gif); }
  else if (req.url === '/page') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>halo</html>'); }
  else if (req.url === '/redir') { res.writeHead(302, { location: '/img.png' }); res.end(); }
  else { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  // SSRF: tanpa allowPrivate, 127.0.0.1 harus diblokir
  await assert.rejects(() => downloadMedia(`${base}/img.png`), /internal/);
  ok('SSRF 127.0.0.1 diblokir', true);
  await assert.rejects(() => downloadMedia('http://169.254.169.254/latest/meta-data/'), /internal/);
  ok('SSRF metadata IP diblokir', true);
  await assert.rejects(() => downloadMedia('file:///etc/passwd'), /http/);
  ok('skema file:// diblokir', true);
  ok('isPrivateIP 10.x', isPrivateIP('10.0.0.5'));
  ok('isPrivateIP publik lolos', !isPrivateIP('8.8.8.8'));
  ok('isPrivateIP CGNAT 100.64 diblokir', isPrivateIP('100.64.0.1'));
  ok('isPrivateIP mapped hex ::ffff:7f00:1 diblokir', isPrivateIP('::ffff:7f00:1'));
  ok('isPrivateIP mapped dotted ::ffff:127.0.0.1 diblokir', isPrivateIP('::ffff:127.0.0.1'));
  ok('isPrivateIP compat ::127.0.0.1 diblokir', isPrivateIP('::127.0.0.1'));
  ok('isPrivateIP ULA fc00 diblokir', isPrivateIP('fd00::1'));
  ok('isPrivateIP publik v6 lolos', !isPrivateIP('2606:4700:4700::1111'));
  ok('isPrivateIP 6to4 loopback diblokir', isPrivateIP('2002:7f00:1::'));
  ok('isPrivateIP 6to4 publik lolos', !isPrivateIP('2002:808:808::'));
  await assert.rejects(() => downloadMedia('http://[::ffff:7f00:1]/x.png'), /internal/);
  ok('SSRF mapped-hex diblokir', true);

  // Jalur convert dari link (allowPrivate hanya untuk fixture lokal test ini)
  const dlPng = await downloadMedia(`${base}/img.png`, { allowPrivate: true });
  ok('download PNG dari link', dlPng.kind === 'image' && dlPng.buffer.equals(png));
  const linkSticker = await imageToSticker(dlPng.buffer, {});
  const linkMeta = await sharp(linkSticker).metadata();
  ok('link PNG jadi stiker 512x512', linkMeta.width === 512 && linkMeta.height === 512);

  const dlGif = await downloadMedia(`${base}/anim.gif`, { allowPrivate: true });
  ok('download GIF dari link', dlGif.kind === 'gif');
  const gifSticker = await videoToSticker(dlGif.buffer, {});
  const gifMeta = await sharp(gifSticker, { animated: true }).metadata();
  ok(`link GIF jadi stiker animasi (pages=${gifMeta.pages})`, (gifMeta.pages || 1) > 1);

  const dlRedir = await downloadMedia(`${base}/redir`, { allowPrivate: true });
  ok('redirect ke gambar diikuti + dicek ulang', dlRedir.kind === 'image');

  await assert.rejects(() => downloadMedia(`${base}/page`, { allowPrivate: true }), /halaman web/);
  ok('link HTML ditolak', true);
} finally {
  server.close();
}


// --- sambutan chat pertama ---
ok('welcome pilihan user + command + built by', welcomeText('.').startsWith('Haii, selamat datang di MikuSticker. Mau bikin stiker gampang, kirim aja gambar, video, GIF, atau link-nya ke sini. Command lengkap ketik .help.') && welcomeText('.').includes('.sticker') && welcomeText('.').includes('.text') && welcomeText('.').endsWith('Built by chmt x miku'));
ok('jid pribadi dikenali', isPrivateJid('628123@s.whatsapp.net') && isPrivateJid('123@lid'));
ok('grup/status/broadcast bukan pribadi', !isPrivateJid('123@g.us') && !isPrivateJid('status@broadcast') && !isPrivateJid('123@newsletter'));
const greetedPath = join(dir, 'greeted.json');
const store1 = new GreetedStore(greetedPath, 3);
ok('user baru disambut sekali', await store1.mark('628111@s.whatsapp.net') === true);
ok('user lama tidak disambut lagi', await store1.mark('628111@s.whatsapp.net') === false);
ok('grup tidak ditandai', await store1.mark('123@g.us') === false);
const store2 = new GreetedStore(greetedPath, 3);
await store2.load();
ok('greeted persisten setelah restart', store2.has('628111@s.whatsapp.net'));
await store2.mark('628222@s.whatsapp.net');
await store2.mark('628333@s.whatsapp.net');
await store2.mark('628444@s.whatsapp.net');
ok('greeted cap membuang paling lama', !store2.has('628111@s.whatsapp.net') && store2.has('628444@s.whatsapp.net'));

// --- link video sosial ---
ok('FB share reel dikenali', classifySocialUrl('https://www.facebook.com/share/r/1Mc4ExTzTM/')?.site === 'facebook');
ok('fb.watch dikenali', classifySocialUrl('https://fb.watch/abc123/')?.site === 'facebook');
ok('IG reel dikenali', classifySocialUrl('https://www.instagram.com/reel/ABC123/')?.site === 'instagram');
ok('TikTok video dikenali', classifySocialUrl('https://www.tiktok.com/@user/video/123')?.site === 'tiktok');
ok('vm.tiktok dikenali', classifySocialUrl('https://vm.tiktok.com/ABC/')?.site === 'tiktok');
ok('X status dikenali', classifySocialUrl('https://x.com/user/status/123')?.site === 'twitter');
ok('YouTube shorts dikenali', classifySocialUrl('https://www.youtube.com/shorts/ABC123')?.site === 'youtube');
ok('youtu.be dikenali', classifySocialUrl('https://youtu.be/ABC123')?.site === 'youtube');
ok('host mirip tapi jahat ditolak', classifySocialUrl('https://facebook.com.evil.com/share/r/x/') === null && classifySocialUrl('https://evilfacebook.com/share/r/x/') === null);
ok('kredensial di URL ditolak', classifySocialUrl('https://user:pass@www.facebook.com/share/r/x/') === null);
ok('http sosial ditolak', classifySocialUrl('http://www.facebook.com/share/r/x/') === null);
ok('port aneh ditolak', classifySocialUrl('https://www.facebook.com:8443/share/r/x/') === null);
ok('situs sembarang bukan sosial', classifySocialUrl('https://example.com/video.mp4') === null);
ok('IG profil bukan video ditolak', classifySocialUrl('https://www.instagram.com/someuser/') === null);
const socialArgs = buildYtDlpArgs(classifySocialUrl('https://www.facebook.com/share/r/1Mc4ExTzTM/'), '/tmp/x/video.%(ext)s');
ok('yt-dlp tanpa cookies/config/playlist', socialArgs.includes('--no-cookies') && socialArgs.includes('--ignore-config') && socialArgs.includes('--no-playlist'));
ok('yt-dlp extractor dibatasi facebook', socialArgs[socialArgs.indexOf('--use-extractors') + 1] === 'facebook,facebook:reel');
ok('yt-dlp URL setelah --', socialArgs[socialArgs.length - 2] === '--' && socialArgs[socialArgs.length - 1].startsWith('https://www.facebook.com/'));
ok('yt-dlp cap ukuran ada', socialArgs.includes('--max-filesize'));

console.log(`\nSemua ${passed} test PASS`);
