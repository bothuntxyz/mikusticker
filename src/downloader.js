import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * Download gambar/GIF/video dari link dengan SSRF guard:
 * - hanya http/https
 * - hostname di-resolve dulu, semua IP hasil resolve dicek bukan private/internal
 * - koneksi di-pin ke IP yang sudah dicek (anti DNS-rebinding/TOCTOU),
 *   Host header dan SNI tetap hostname asli
 * - redirect maksimal 3, tiap redirect dicek ulang dari awal
 * - batas ukuran dan timeout, tipe file dicek dari magic bytes, HTML ditolak
 */

export function isPrivateIP(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||        // CGNAT 100.64/10
      (a === 169 && b === 254) ||               // link-local / cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||  // benchmarking
      (a === 198 && b === 51) || (a === 203 && b === 0) || // TEST-NET
      a >= 224                                   // multicast/reserved
    );
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('::ffff:')) {
      const rest = lower.slice(7);
      if (net.isIPv4(rest)) return isPrivateIP(rest);
      const parts = rest.split(':');
      if (parts.length === 2) {
        const hi = parseInt(parts[0], 16), lo = parseInt(parts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          return isPrivateIP(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
        }
      }
      return true;
    }
    if (lower.startsWith('::') && net.isIPv4(lower.slice(2))) return isPrivateIP(lower.slice(2));
    if (lower.startsWith('100:') || lower.startsWith('2001:db8:') || lower === '2001:db8::') return true;
    if (lower.startsWith('2001:1') || lower.startsWith('3fff:')) return true; // ORCHID/doc, non-routable
    if (lower.startsWith('2002:')) { // 6to4 embeds IPv4 in next 32 bits
      const parts = lower.split(':');
      const hi = parseInt(parts[1] || '0', 16), lo = parseInt(parts[2] || '0', 16);
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return isPrivateIP(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
      }
      return true;
    }
    const first = parseInt(lower.split(':')[0] || '0', 16);
    return (
      (first & 0xfe00) === 0xfc00 ||  // fc00::/7 unique local
      (first & 0xffc0) === 0xfe80 ||  // fe80::/10 link-local
      (first & 0xff00) === 0xff00     // multicast
    );
  }
  return true; // tidak dikenal = anggap berbahaya
}

export function sniffKind(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image'; // PNG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image'; // JPEG
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return buf.includes(Buffer.from('ANIM')) ? 'gif' : 'image';
  }
  if (buf.toString('ascii', 4, 8) === 'ftyp') return 'video'; // MP4/MOV
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video'; // WebM/MKV
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image'; // BMP
  return null;
}

async function resolveChecked(rawHostname, allowPrivate) {
  const hostname = rawHostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname)) {
    if (!allowPrivate && isPrivateIP(hostname)) {
      throw new Error('link ke alamat internal diblokir');
    }
    return [{ address: hostname, family: net.isIPv6(hostname) ? 6 : 4 }];
  }
  if (!allowPrivate && /^(localhost|.*\.local|.*\.internal)$/i.test(hostname)) {
    throw new Error('link ke alamat internal diblokir');
  }
  const records = await lookup(hostname, { all: true, verbatim: true });
  if (!records.length) throw new Error('hostname tidak ketemu');
  if (!allowPrivate) {
    for (const r of records) {
      if (isPrivateIP(r.address)) throw new Error('link ke alamat internal diblokir');
    }
  }
  return records;
}

function requestOnce(url, records, { maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const lib = isHttps ? https : http;
    const pinned = records[0];
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: pinned.address,
        family: pinned.family,
        port: url.port || (isHttps ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        servername: isHttps && !net.isIP(url.hostname.replace(/^\[|\]$/g, '')) ? url.hostname.replace(/^\[|\]$/g, '') : undefined,
        headers: {
          Host: url.host,
          'User-Agent': 'Mozilla/5.0 (compatible; MikuSticker/1.0)',
          Accept: 'image/*,video/*,*/*;q=0.5',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error('file kegedean'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
        res.on('error', reject);
      },
    );
    const deadline = setTimeout(() => req.destroy(new Error('download timeout')), timeoutMs);
    req.on('close', () => clearTimeout(deadline));
    req.on('timeout', () => req.destroy(new Error('download timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * @returns {{buffer: Buffer, kind: 'image'|'gif'|'video', contentType: string, finalUrl: string}}
 */
export async function downloadMedia(
  rawUrl,
  { maxBytes = 15 * 1024 * 1024, timeoutMs = 15000, allowPrivate = false } = {},
) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('link tidak valid');
  }

  for (let redirect = 0; redirect <= 3; redirect++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('hanya link http/https yang boleh');
    }
    const records = await resolveChecked(url.hostname, allowPrivate);
    const res = await requestOnce(url, records, { maxBytes, timeoutMs });

    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.location;
      if (!location) throw new Error('redirect tanpa tujuan');
      if (redirect === 3) throw new Error('redirect kebanyakan');
      url = new URL(location, url); // dicek ulang penuh di loop berikutnya
      continue;
    }
    if (res.status !== 200) throw new Error(`download gagal, status ${res.status}`);

    const contentType = String(res.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('text/html')) {
      throw new Error('itu link halaman web, bukan file gambar/GIF langsung');
    }
    const kind = sniffKind(res.body);
    if (!kind) {
      throw new Error('file dari link itu bukan gambar/GIF/video yang dikenal');
    }
    return { buffer: res.body, kind, contentType, finalUrl: url.toString() };
  }
  throw new Error('redirect kebanyakan');
}

const URL_RE = /https?:\/\/[^\s<>"']+/i;
export function extractUrl(text) {
  const m = String(text || '').match(URL_RE);
  return m ? m[0].replace(/[)\].,!?]+$/, '') : null;
}
