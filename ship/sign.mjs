// Tanda tangan manifest Ed25519 (demo lokal).
// Kunci demo dibuat lokal di keys/ (private tidak pernah dipublikasikan /
// di-commit; produksi: kunci dipegang pemilik rilis, public key dipin di
// halaman + host). Yang ditandatangani: JSON kanonis manifest tanpa field
// signature/signatureStatus.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const KEYS_DIR = path.join(here, 'keys');

export function canonicalManifest(manifest) {
  const copy = { ...manifest };
  delete copy.signature;
  delete copy.signatureStatus;
  const sort = v => Array.isArray(v) ? v.map(sort)
    : (v && typeof v === 'object')
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])]))
      : v;
  return Buffer.from(JSON.stringify(sort(copy)), 'utf8');
}

export function ensureDemoKeys() {
  fs.mkdirSync(KEYS_DIR, { recursive: true });
  const privPath = path.join(KEYS_DIR, 'demo-private.pem');
  const pubPath = path.join(KEYS_DIR, 'demo-public.json');
  if (!fs.existsSync(privPath)) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    fs.writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    fs.writeFileSync(pubPath, JSON.stringify({
      algorithm: 'Ed25519',
      spkiBase64: spki.toString('base64'),
      fingerprintSha256: crypto.createHash('sha256').update(spki).digest('hex'),
      status: 'demo-local-key-not-for-production',
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(KEYS_DIR, '.gitignore'), 'demo-private.pem\n');
  }
  return {
    privateKey: crypto.createPrivateKey(fs.readFileSync(privPath, 'utf8')),
    publicInfo: JSON.parse(fs.readFileSync(pubPath, 'utf8')),
  };
}

export function signManifest(manifest, privateKey, publicInfo) {
  const sig = crypto.sign(null, canonicalManifest(manifest), privateKey);
  return {
    ...manifest,
    signature: {
      algorithm: 'Ed25519',
      keyFingerprintSha256: publicInfo.fingerprintSha256,
      valueBase64: sig.toString('base64'),
    },
    signatureStatus: 'signed-demo-local',
  };
}

export function verifyManifestSignature(manifest, publicInfo) {
  if (!manifest.signature || manifest.signature.algorithm !== 'Ed25519') {
    throw new Error('manifest tidak bertanda tangan Ed25519 (fail-closed)');
  }
  if (manifest.signature.keyFingerprintSha256 !== publicInfo.fingerprintSha256) {
    throw new Error('fingerprint kunci manifest tidak cocok dengan kunci terpin (fail-closed)');
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.from(publicInfo.spkiBase64, 'base64'), type: 'spki', format: 'der',
  });
  const ok = crypto.verify(null, canonicalManifest(manifest), publicKey,
    Buffer.from(manifest.signature.valueBase64, 'base64'));
  if (!ok) throw new Error('tanda tangan manifest tidak valid (fail-closed)');
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { privateKey, publicInfo } = ensureDemoKeys();
  const files = ['manifest.json', 'channels/stable.json', 'channels/nightly.json', 'channels/commit.json'];
  for (const rel of files) {
    const p = path.join(here, rel);
    if (!fs.existsSync(p)) continue;
    const signed = signManifest(JSON.parse(fs.readFileSync(p, 'utf8')), privateKey, publicInfo);
    fs.writeFileSync(p, JSON.stringify(signed, null, 2) + '\n');
    verifyManifestSignature(signed, publicInfo);
    console.log(`signed ${rel} key ${publicInfo.fingerprintSha256.slice(0, 16)}…`);
  }
}

// --- Keyring + rotasi (lihat KEY-ROTATION.md) ---------------------------
// Keyring hanya berisi kunci PUBLIK terpin: active (penandatangan kini),
// next (kunci berikutnya selama masa transisi dual-sign), retired
// (fingerprint lama yang tidak lagi diterima untuk manifest baru).
// Tidak ada fungsi di sini yang membuat atau menyimpan kunci privat;
// kunci produksi dibuat pemilik rilis di luar repo (offline/HSM).
export function loadKeyring() {
  const p = path.join(KEYS_DIR, 'keyring.json');
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function keyringPublicInfos(keyring) {
  const infos = [];
  if (keyring.active) infos.push({ role: 'active', ...keyring.active });
  if (keyring.next) infos.push({ role: 'next', ...keyring.next });
  return infos;
}

// Verifikasi manifest terhadap keyring: diterima bila tanda tangan valid
// di bawah kunci active ATAU next (masa transisi), ditolak bila hanya
// cocok kunci retired / tidak dikenal. Mengembalikan peran kunci cocok.
export function verifyManifestWithKeyring(manifest, keyring) {
  const retired = new Set((keyring.retired || []).map(k => k.fingerprintSha256));
  if (manifest.signature && retired.has(manifest.signature.keyFingerprintSha256)) {
    throw new Error('manifest ditandatangani kunci retired (fail-closed)');
  }
  let lastError = null;
  for (const info of keyringPublicInfos(keyring)) {
    try {
      verifyManifestSignature(manifest, info);
      return info.role;
    } catch (e) { lastError = e; }
  }
  throw lastError || new Error('keyring kosong (fail-closed)');
}

// Pengumuman rotasi: JSON ditandatangani kunci LAMA yang memperkenalkan
// kunci publik BARU (fingerprint + SPKI). Host/halaman hanya menerima
// kunci next dari pengumuman seperti ini atau dari pin yang diperbarui
// bersama rilis host — bukan dari server manifest saja.
export function canonicalAnnouncement(a) {
  const copy = { ...a };
  delete copy.signature;
  const sort = v => Array.isArray(v) ? v.map(sort)
    : (v && typeof v === 'object')
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])]))
      : v;
  return Buffer.from(JSON.stringify(sort(copy)), 'utf8');
}

export function signRotationAnnouncement(announcement, privateKey, publicInfo) {
  const sig = crypto.sign(null, canonicalAnnouncement(announcement), privateKey);
  return {
    ...announcement,
    signature: {
      algorithm: 'Ed25519',
      keyFingerprintSha256: publicInfo.fingerprintSha256,
      valueBase64: sig.toString('base64'),
    },
  };
}

export function verifyRotationAnnouncement(announcement, pinnedOldPublicInfo) {
  if (!announcement.signature || announcement.signature.algorithm !== 'Ed25519') {
    throw new Error('pengumuman rotasi tidak bertanda tangan Ed25519 (fail-closed)');
  }
  if (announcement.signature.keyFingerprintSha256 !== pinnedOldPublicInfo.fingerprintSha256) {
    throw new Error('pengumuman rotasi bukan dari kunci terpin lama (fail-closed)');
  }
  if (announcement.oldFingerprintSha256 !== pinnedOldPublicInfo.fingerprintSha256) {
    throw new Error('pengumuman rotasi: oldFingerprint tidak cocok kunci terpin (fail-closed)');
  }
  const newSpki = Buffer.from(announcement.newSpkiBase64, 'base64');
  const newFp = crypto.createHash('sha256').update(newSpki).digest('hex');
  if (newFp !== announcement.newFingerprintSha256) {
    throw new Error('pengumuman rotasi: fingerprint kunci baru tidak cocok SPKI-nya (fail-closed)');
  }
  const publicKey = crypto.createPublicKey({
    key: Buffer.from(pinnedOldPublicInfo.spkiBase64, 'base64'), type: 'spki', format: 'der',
  });
  const ok = crypto.verify(null, canonicalAnnouncement(announcement), publicKey,
    Buffer.from(announcement.signature.valueBase64, 'base64'));
  if (!ok) throw new Error('tanda tangan pengumuman rotasi tidak valid (fail-closed)');
  return true;
}
