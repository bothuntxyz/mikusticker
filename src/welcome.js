import { readFile, writeFile, rename, chmod } from 'node:fs/promises';
import { dirname, basename, join } from 'node:path';

export const MAX_GREETED = 10_000;

export function welcomeText(prefix = '.') {
  return (
    `Haii, selamat datang di MikuSticker. Mau bikin stiker gampang, kirim aja gambar, video, GIF, atau link-nya ke sini. Command lengkap ketik .help.\n\n` +
    `Command:\n` +
    `${prefix}sticker / ${prefix}s - reply gambar/video pakai ini, atau jadikan caption\n` +
    `${prefix}sticker <link> - stiker dari link gambar/GIF/video\n` +
    `${prefix}sticker pack|author - atur nama pack stiker ini, contoh: ${prefix}s Kucing Lucu|Miku\n` +
    `${prefix}text <tulisan> - stiker teks\n` +
    `${prefix}ping - cek bot hidup\n` +
    `${prefix}help - bantuan\n\n` +
    `Built by chmt x miku`
  );
}

// Chat pribadi saja: bukan grup, status, broadcast, atau newsletter.
export function isPrivateJid(jid) {
  return typeof jid === 'string' && (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'));
}

export class GreetedStore {
  constructor(path = 'greeted.json', cap = MAX_GREETED) {
    this.path = path;
    this.cap = cap;
    this.greeted = new Set();
    this.loaded = false;
    this.writeChain = Promise.resolve();
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const data = JSON.parse(await readFile(this.path, 'utf8'));
      const list = Array.isArray(data) ? data : data?.greeted;
      if (Array.isArray(list)) {
        for (const jid of list.filter(isPrivateJid).slice(-this.cap)) this.greeted.add(jid);
      }
    } catch {
      // File belum ada atau rusak: mulai kosong, jangan sampai bot gagal start.
    }
  }

  has(jid) {
    return this.greeted.has(jid);
  }

  // Tandai + simpan. Return true kalau ini pertama kali (perlu disambut).
  async mark(jid) {
    await this.load();
    if (!isPrivateJid(jid) || this.greeted.has(jid)) return false;
    this.greeted.add(jid);
    while (this.greeted.size > this.cap) {
      this.greeted.delete(this.greeted.values().next().value);
    }
    await this.save();
    return true;
  }

  save() {
    const snapshot = JSON.stringify([...this.greeted]);
    this.writeChain = this.writeChain.then(async () => {
      const tmp = join(dirname(this.path), `.${basename(this.path)}.${process.pid}.tmp`);
      await writeFile(tmp, snapshot, { mode: 0o600 });
      await rename(tmp, this.path);
      await chmod(this.path, 0o600).catch(() => {});
    }).catch((e) => console.error('simpan greeted gagal:', e.message));
    return this.writeChain;
  }
}
