// Tar ustar deterministik minimal untuk arsip source Velocodex.
// Create: entri terurut, mtime/uid/gid 0, mode 0644 — byte yang sama
// untuk pohon source yang sama. Parse: cukup untuk arsip yang kita buat
// (termasuk field prefix ustar), dipakai build.mjs dan verify.mjs.
import zlib from 'node:zlib';

function octal(value, width) {
  const s = value.toString(8).padStart(width - 1, '0');
  return s.slice(-(width - 1)) + '\0';
}

export function createTar(files) {
  // files: Map<string, Uint8Array> path relatif -> isi
  const names = [...files.keys()].sort();
  const chunks = [];
  for (const name of names) {
    const data = files.get(name);
    if (name.length > 100) throw new Error(`path tar terlalu panjang: ${name}`);
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, 'utf8');
    header.write(octal(0o644, 8), 100, 8, 'ascii');       // mode
    header.write(octal(0, 8), 108, 8, 'ascii');           // uid
    header.write(octal(0, 8), 116, 8, 'ascii');           // gid
    header.write(octal(data.length, 12), 124, 12, 'ascii'); // size
    header.write(octal(0, 12), 136, 12, 'ascii');         // mtime
    header.write('        ', 148, 8, 'ascii');            // chksum (spasi saat dihitung)
    header.write('0', 156, 1, 'ascii');                   // typeflag file
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    chunks.push(header, Buffer.from(data));
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0)); // dua blok nol penutup
  return Buffer.concat(chunks);
}

export function createTarGz(files) {
  return zlib.gzipSync(createTar(files), { level: 9, mtime: 0 });
}

export function parseTar(buf) {
  const files = new Map();
  let off = 0;
  const str = (start, len) => buf.toString('utf8', start, start + len).replace(/\0.*$/, '');
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every(b => b === 0)) break;
    // Verifikasi checksum header: arsip rusak ditolak, bukan ditebak.
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : header[i];
    const declared = parseInt(str(off + 148, 8).trim(), 8);
    if (sum !== declared) throw new Error(`checksum tar tidak cocok di offset ${off}`);
    let name = str(off, 100);
    const prefix = str(off + 345, 155);
    if (prefix) name = prefix + '/' + name;
    const size = parseInt(str(off + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156]);
    off += 512;
    if (type === '0' || type === '\0') {
      files.set(name, new Uint8Array(buf.subarray(off, off + size)));
    }
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

export function parseTarGz(buf) {
  return parseTar(zlib.gunzipSync(buf));
}
