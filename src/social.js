import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sniffKind } from './downloader.js';
import https from 'node:https';

const execFileAsync = promisify(execFile);

/**
 * Link video sosial (Facebook/Instagram/TikTok/X/YouTube) -> file video
 * lewat yt-dlp, tanpa login dan tanpa cookies.
 *
 * Keamanan lane ini:
 * - host harus persis allowlist (atau subdomainnya), https saja,
 *   tanpa kredensial di URL, port standar saja
 * - yt-dlp dijalankan execFile dengan array args (tanpa shell),
 *   URL selalu setelah "--" supaya tidak bisa jadi flag
 * - extractor dibatasi ke lima situs itu, generic extractor mati,
 *   jadi redirect/share-link tidak bisa lari ke situs sembarang
 * - --ignore-config + --no-cookies: tidak membaca config/cookies lokal
 * - cap ukuran download, durasi video, timeout socket dan total,
 *   satu fragment, tanpa playlist, resolusi dibatasi 720p
 * - hasil akhir dicek magic bytes-nya harus video beneran
 */

const SITES = [
  {
    site: 'facebook',
    hosts: ['facebook.com', 'fb.watch', 'fb.com'],
    extractors: 'facebook,facebook:reel',
    pathOk: () => true,
  },
  {
    site: 'instagram',
    hosts: ['instagram.com'],
    extractors: 'instagram',
    pathOk: (p) => /^\/(reel|reels|p|tv)\//.test(p),
  },
  {
    site: 'tiktok',
    hosts: ['tiktok.com'],
    extractors: 'tiktok',
    pathOk: (p, host) =>
      host === 'vm.tiktok.com' || host === 'vt.tiktok.com' || /\/video\//.test(p) || /^\/t\//.test(p),
  },
  {
    site: 'twitter',
    hosts: ['x.com', 'twitter.com'],
    extractors: 'twitter',
    pathOk: (p) => /\/status\//.test(p),
  },
  {
    site: 'youtube',
    hosts: ['youtube.com', 'youtu.be'],
    extractors: 'youtube',
    pathOk: (p, host) => host === 'youtu.be' || /^\/(shorts\/|watch|live\/)/.test(p),
  },
];

function hostMatches(host, allowed) {
  return host === allowed || host.endsWith('.' + allowed);
}

/**
 * Klasifikasi URL sosial. Return { site, extractors, url } atau null
 * kalau bukan link sosial yang diizinkan (jatuh ke downloader biasa).
 */
export function classifySocialUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  for (const entry of SITES) {
    if (!entry.hosts.some((h) => hostMatches(host, h))) continue;
    if (!entry.pathOk(url.pathname, host)) return null;
    return { site: entry.site, extractors: entry.extractors, url: url.toString() };
  }
  return null;
}

/**
 * Share-link Facebook (/share/..., fb.watch) tidak dikenali extractor
 * facebook langsung, butuh generic extractor untuk mengikuti redirect.
 * Daripada membuka generic (permukaan SSRF), redirect-nya diikuti sendiri
 * di sini: maksimal 3 hop, tiap hop host harus tetap allowlist facebook,
 * body tidak dibaca. Hasil akhirnya URL reel/watch biasa untuk yt-dlp.
 */
export async function resolveFacebookShare(urlString) {
  let current = new URL(urlString);
  for (let hop = 0; hop <= 3; hop++) {
    const host = current.hostname.toLowerCase();
    const isShare = host === 'fb.watch' || host.endsWith('.fb.watch') || current.pathname.startsWith('/share/');
    if (!isShare) return current.toString();
    const location = await new Promise((resolve, reject) => {
      const req = https.request(current, {
        method: 'GET',
        timeout: 10_000,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MikuSticker/1.0)' },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.headers.location || null));
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
      req.end();
    });
    if (!location) return current.toString();
    const next = new URL(location, current);
    const nextClass = classifySocialUrl(next.toString());
    if (!nextClass || nextClass.site !== 'facebook') {
      throw new Error('link itu mengarah ke situs lain, diblokir');
    }
    current = next;
  }
  throw new Error('redirect kebanyakan');
}

export function buildYtDlpArgs(classified, outputTemplate, { maxBytes = 50 * 1024 * 1024 } = {}) {
  const maxMb = Math.max(1, Math.floor(maxBytes / (1024 * 1024)));
  return [
    '--ignore-config',
    '--no-cookies',
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--use-extractors', classified.extractors,
    '--socket-timeout', '15',
    '--retries', '1',
    '--fragment-retries', '1',
    '--concurrent-fragments', '1',
    '--max-filesize', `${maxMb}M`,
    '--match-filters', 'duration <= 600 & !is_live',
    '-S', 'res:720,ext:mp4:m4a',
    '-f', 'bv*+ba/b',
    '--merge-output-format', 'mp4',
    '--no-overwrites',
    '-o', outputTemplate,
    '--print-json',
    '--', classified.url,
  ];
}

/**
 * @returns {{buffer: Buffer, kind: 'video', site: string}}
 */
export async function downloadSocialVideo(
  rawUrl,
  { maxBytes = 50 * 1024 * 1024, timeoutMs = 90_000, ytDlpPath = process.env.YTDLP_PATH || 'yt-dlp' } = {},
) {
  let classified = classifySocialUrl(rawUrl);
  if (!classified) throw new Error('link sosial tidak dikenal');
  if (classified.site === 'facebook') {
    const resolved = await resolveFacebookShare(classified.url);
    classified = classifySocialUrl(resolved) || classified;
  }

  const dir = await mkdtemp(join(tmpdir(), 'sticker-social-'));
  try {
    const template = join(dir, 'video.%(ext)s');
    const args = buildYtDlpArgs(classified, template, { maxBytes });
    let stdout;
    try {
      ({ stdout } = await execFileAsync(ytDlpPath, args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        cwd: dir,
        // HOME diarahkan ke folder sementara: yt-dlp tidak menyentuh
        // config/cache/cookies siapa pun, dan tidak ada login yang dipakai.
        env: {
          PATH: process.env.PATH || '/usr/bin:/bin',
          HOME: dir,
          TMPDIR: dir,
          // Proxy egress + CA saja yang diteruskan, bukan env lain.
          ...Object.fromEntries(
            ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
             'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE']
              .filter((k) => process.env[k])
              .map((k) => [k, process.env[k]]),
          ),
        },
      }));
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error('yt-dlp belum terpasang di server bot');
      throw new Error('video dari link itu tidak bisa diambil, mungkin privat atau butuh login');
    }

    // Verifikasi extractor yang benar-benar jalan sesuai allowlist situs ini.
    let info = null;
    for (const line of String(stdout || '').split('\n')) {
      try { info = JSON.parse(line); } catch { /* baris bukan JSON, lewati */ }
    }
    const extractor = String(info?.extractor || '').toLowerCase();
    const allowed = classified.extractors.split(',').map((s) => s.toLowerCase());
    if (info && extractor && !allowed.some((a) => extractor === a || extractor.startsWith(a + ':'))) {
      throw new Error('link itu mengarah ke situs lain, diblokir');
    }

    const files = (await readdir(dir)).filter((f) => f.startsWith('video.'));
    if (!files.length) {
      throw new Error('video dari link itu tidak bisa diambil, mungkin privat atau kegedean');
    }
    const filePath = join(dir, files[0]);
    const st = await stat(filePath);
    if (st.size === 0 || st.size > maxBytes) throw new Error('video dari link itu kegedean');
    const buffer = await readFile(filePath);
    if (sniffKind(buffer) !== 'video') throw new Error('hasil download bukan video');
    return { buffer, kind: 'video', site: classified.site };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
