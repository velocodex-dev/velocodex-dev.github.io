// Delta binary antar-seed compiler.wasm (dan binary besar lain).
// Algoritma: indeks jendela 32 byte dari binary lama (stride 4), scan
// greedy binary baru mencari match terpanjang, sisanya literal.
// Format (lalu gzip-9): "VBD1" + u32le panjang header + header JSON
// {format,fromVersion,toVersion,fromSha256,toSha256,toSize,opCount,
//  opsBytes} lalu ops biner (byte kind 0=copy/1=literal, varint offset,
// varint panjang) lalu blob literal.
// Apply fail-closed: hash asal wajib cocok sebelum, hash+ukuran hasil
// wajib cocok sesudah; kalau tidak, pemanggil fallback unduhan penuh.
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const WINDOW = 32;
const STRIDE = 4;
const MIN_MATCH = WINDOW; // terukur terkecil di seed nyata (73 KB vs 82 KB pada +16)

export function makeBinaryDelta(fromBytes, toBytes, fromVersion, toVersion) {
  const index = new Map();
  for (let i = 0; i + WINDOW <= fromBytes.length; i += STRIDE) {
    const key = fromBytes.toString('latin1', i, i + WINDOW);
    const list = index.get(key);
    if (list) { if (list.length < 64) list.push(i); } else index.set(key, [i]);
  }
  const ops = [];
  const literals = [];
  let literalBytes = 0;
  let copiedBytes = 0;
  let litStart = 0;
  let i = 0;
  const flushLiteral = end => {
    if (end > litStart) {
      ops.push([1, literalBytes, end - litStart]);
      literals.push(toBytes.subarray(litStart, end));
      literalBytes += end - litStart;
    }
  };
  while (i < toBytes.length) {
    let best = 0;
    let bestOff = -1;
    if (i + WINDOW <= toBytes.length) {
      const candidates = index.get(toBytes.toString('latin1', i, i + WINDOW));
      if (candidates) {
        for (const off of candidates) {
          let l = WINDOW;
          while (i + l < toBytes.length && off + l < fromBytes.length &&
                 toBytes[i + l] === fromBytes[off + l]) l++;
          if (l > best) { best = l; bestOff = off; }
        }
      }
    }
    if (best >= MIN_MATCH) {
      flushLiteral(i);
      ops.push([0, bestOff, best]);
      copiedBytes += best;
      i += best;
      litStart = i;
    } else {
      i++;
    }
  }
  flushLiteral(toBytes.length);
  const opsBuf = encodeOps(ops);
  const meta = {
    format: 1, kind: 'binary-delta', fromVersion, toVersion,
    fromSha256: sha256(fromBytes), toSha256: sha256(toBytes),
    toSize: toBytes.length, opCount: ops.length, opsBytes: opsBuf.length,
  };
  const header = Buffer.from(JSON.stringify(meta), 'utf8');
  const raw = Buffer.concat([
    Buffer.from('VBD1', 'ascii'),
    (() => { const b = Buffer.alloc(4); b.writeUInt32LE(header.length); return b; })(),
    header, opsBuf, ...literals,
  ]);
  const delta = zlib.gzipSync(raw, { level: 9, mtime: 0 });
  return { delta, meta: { ...meta, copiedBytes, literalBytes } };
}

export function parseBinaryDelta(deltaGz) {
  const raw = zlib.gunzipSync(deltaGz);
  if (raw.toString('ascii', 0, 4) !== 'VBD1') {
    throw new Error('delta binary: magic VBD1 tidak ditemukan (fail-closed)');
  }
  const headerLen = raw.readUInt32LE(4);
  const meta = JSON.parse(raw.toString('utf8', 8, 8 + headerLen));
  const opsStart = 8 + headerLen;
  meta.ops = decodeOps(raw.subarray(opsStart, opsStart + meta.opsBytes), meta.opCount);
  return { meta, literals: raw.subarray(opsStart + meta.opsBytes) };
}

export function applyBinaryDelta(fromBytes, deltaGz) {
  const { meta, literals } = parseBinaryDelta(deltaGz);
  if (sha256(fromBytes) !== meta.fromSha256) {
    throw new Error('delta binary: hash asal tidak cocok (fail-closed)');
  }
  const out = Buffer.alloc(meta.toSize);
  let pos = 0;
  for (const [kind, off, len] of meta.ops) {
    const src = kind === 0 ? fromBytes : literals;
    if (off < 0 || len < 0 || off + len > src.length || pos + len > out.length) {
      throw new Error('delta binary: op di luar batas (fail-closed)');
    }
    src.copy(out, pos, off, off + len);
    pos += len;
  }
  if (pos !== meta.toSize || sha256(out) !== meta.toSha256) {
    throw new Error('delta binary: hash hasil tidak cocok (fail-closed, fallback unduhan penuh)');
  }
  return { bytes: out, meta };
}

// Rantai multi-lompat: tiap lompat diverifikasi sendiri (hash asal ->
// hash hasil), jadi lompat tengah yang rusak/salah urutan ditolak di
// lompat itu, bukan menghasilkan binary diam-diam salah.
export function applyBinaryDeltaChain(fromBytes, deltaGzList) {
  let current = fromBytes;
  const hops = [];
  for (const deltaGz of deltaGzList) {
    const { bytes, meta } = applyBinaryDelta(current, deltaGz);
    hops.push(`${meta.fromVersion}->${meta.toVersion}`);
    current = bytes;
  }
  return { bytes: current, hops };
}

function encodeOps(ops) {
  const chunks = [];
  let prevCopyEnd = 0;
  let litPos = 0;
  const varint = n => {
    const bytes = [];
    let v = n;
    do { let b = v % 128; v = Math.floor(v / 128); if (v > 0) b += 128; bytes.push(b); } while (v > 0);
    return Buffer.from(bytes);
  };
  for (const [kind, off, len] of ops) {
    if (kind === 0) {
      const d = off - prevCopyEnd;
      chunks.push(Buffer.from([0]), varint(d >= 0 ? d * 2 : -d * 2 - 1), varint(len));
      prevCopyEnd = off + len;
    } else {
      if (off !== litPos) throw new Error('literal tidak berurutan');
      chunks.push(Buffer.from([1]), varint(len));
      litPos += len;
    }
  }
  return Buffer.concat(chunks);
}

function decodeOps(buf, opCount) {
  const ops = [];
  let pos = 0;
  const varint = () => {
    let v = 0, shift = 1;
    for (;;) {
      if (pos >= buf.length) throw new Error('delta binary: ops terpotong (fail-closed)');
      const b = buf[pos++];
      v += (b % 128) * shift;
      if (b < 128) return v;
      shift *= 128;
    }
  };
  let prevCopyEnd = 0;
  let litPos = 0;
  for (let k = 0; k < opCount; k++) {
    const kind = buf[pos++];
    if (kind === 0) {
      const z = varint();
      const off = prevCopyEnd + (z % 2 === 0 ? z / 2 : -(z + 1) / 2);
      const len = varint();
      ops.push([0, off, len]);
      prevCopyEnd = off + len;
    } else if (kind === 1) {
      const len = varint();
      ops.push([1, litPos, len]);
      litPos += len;
    } else {
      throw new Error('delta binary: kind op tidak dikenal (fail-closed)');
    }
  }
  if (pos !== buf.length) throw new Error('delta binary: sisa byte ops (fail-closed)');
  return ops;
}
