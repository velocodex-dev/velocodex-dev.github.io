// Pure-JavaScript WASI Preview 1 shim for Velocodex in the browser.
// No node:wasi and no dependencies: an in-memory filesystem with one
// preopen "." (fd 3), captured stdout/stderr, proc_exit as an exception.
// API:
//   const ctx = createWasi({args, env, files, stdin, onStdout, onStderr});
//   const inst = await WebAssembly.instantiate(module, ctx.imports);
//   ctx.setMemory(inst.exports.memory); inst.exports._start();
//   // or the shortcut: await runWasm(moduleOrBytes, opts)
//     -> {exitCode, stdout, stderr, files, timeMs}
'use strict';

class WasiExit extends Error {
  constructor(code) { super('proc_exit(' + code + ')'); this.code = code; }
}

const ERRNO = { SUCCESS: 0, BADF: 8, EXIST: 20, INVAL: 28, IO: 29, ISDIR: 31,
                NOENT: 44, NOSYS: 52, NOTDIR: 54, NOTEMPTY: 55 };
const FILETYPE = { UNKNOWN: 0, BLOCK: 1, CHAR: 2, DIR: 3, REG: 4, SOCKET_DGRAM: 5, SOCKET_STREAM: 6, SYMLINK: 7 };

function normalizePath(p) {
  const out = [];
  for (const seg of String(p).split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(seg);
  }
  return out.join('/');
}
function parentOf(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }

function createWasi(opts) {
  opts = opts || {};
  const args = opts.args || ['velocodex'];
  const envObj = opts.env || {};
  const envList = Object.keys(envObj).map(k => k + '=' + envObj[k]);
  const enc = new TextEncoder(), dec = new TextDecoder();

  // In-memory filesystem: normalized path -> {type:'file', data:Uint8Array} | {type:'dir'}
  const files = new Map();
  files.set('', { type: 'dir' });
  function ensureParents(p) {
    const parts = p.split('/'); let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? cur + '/' + parts[i] : parts[i];
      if (!files.has(cur)) files.set(cur, { type: 'dir' });
    }
  }
  function putFile(p, data) {
    p = normalizePath(p); ensureParents(p);
    files.set(p, { type: 'file', data: typeof data === 'string' ? enc.encode(data) : new Uint8Array(data) });
  }
  if (opts.files) for (const p of Object.keys(opts.files)) putFile(p, opts.files[p]);

  let memory = null;
  const u8 = () => new Uint8Array(memory.buffer);
  const dv = () => new DataView(memory.buffer);
  const readStr = (ptr, len) => dec.decode(u8().subarray(ptr, ptr + len));

  const stdoutChunks = [], stderrChunks = [];
  let stdinData = opts.stdin ? (typeof opts.stdin === 'string' ? enc.encode(opts.stdin) : new Uint8Array(opts.stdin)) : new Uint8Array(0);

  const fds = new Map();
  fds.set(0, { kind: 'stdin', offset: 0 });
  fds.set(1, { kind: 'stdout' });
  fds.set(2, { kind: 'stderr' });
  fds.set(3, { kind: 'dir', path: '' }); // preopen "."
  let nextFd = 4;

  function resolve(dirfd, path) {
    const d = fds.get(dirfd);
    if (!d || d.kind !== 'dir') return null;
    if (path.startsWith('/')) return normalizePath(path);
    return normalizePath(d.path ? d.path + '/' + path : path);
  }
  function writeFilestat(buf, entry) {
    const v = dv();
    for (let i = 0; i < 64; i++) v.setUint8(buf + i, 0);
    v.setBigUint64(buf + 8, 1n, true);                       // ino
    v.setUint8(buf + 16, entry.type === 'dir' ? FILETYPE.DIR : FILETYPE.REG);
    v.setBigUint64(buf + 24, 1n, true);                      // nlink
    v.setBigUint64(buf + 32, BigInt(entry.type === 'file' ? entry.data.length : 0), true); // size
  }
  function iovecs(iovs, iovsLen) {
    const v = dv(), out = [];
    for (let i = 0; i < iovsLen; i++) out.push([v.getUint32(iovs + i * 8, true), v.getUint32(iovs + i * 8 + 4, true)]);
    return out;
  }

  const wasi = {
    args_sizes_get(argcPtr, argvBufSizePtr) {
      const v = dv();
      v.setUint32(argcPtr, args.length, true);
      v.setUint32(argvBufSizePtr, args.reduce((s, a) => s + enc.encode(a).length + 1, 0), true);
      return 0;
    },
    args_get(argvPtr, argvBufPtr) {
      const v = dv(), m = u8(); let cur = argvBufPtr;
      args.forEach((a, i) => {
        v.setUint32(argvPtr + i * 4, cur, true);
        const b = enc.encode(a); m.set(b, cur); cur += b.length; m[cur++] = 0;
      });
      return 0;
    },
    environ_sizes_get(countPtr, sizePtr) {
      const v = dv();
      v.setUint32(countPtr, envList.length, true);
      v.setUint32(sizePtr, envList.reduce((s, e) => s + enc.encode(e).length + 1, 0), true);
      return 0;
    },
    environ_get(envPtr, envBufPtr) {
      const v = dv(), m = u8(); let cur = envBufPtr;
      envList.forEach((e, i) => {
        v.setUint32(envPtr + i * 4, cur, true);
        const b = enc.encode(e); m.set(b, cur); cur += b.length; m[cur++] = 0;
      });
      return 0;
    },
    clock_time_get(id, precision, resultPtr) {
      let ns;
      if (id === 0) ns = BigInt(Date.now()) * 1000000n;
      else ns = BigInt(Math.floor((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1e6));
      dv().setBigUint64(resultPtr, ns, true);
      return 0;
    },
    clock_res_get(id, resultPtr) { dv().setBigUint64(resultPtr, 1000n, true); return 0; },
    random_get(buf, len) {
      const m = u8();
      for (let off = 0; off < len; off += 65536) {
        const chunk = m.subarray(buf + off, buf + Math.min(len, off + 65536));
        if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(chunk);
        else for (let i = 0; i < chunk.length; i++) chunk[i] = (Math.random() * 256) | 0;
      }
      return 0;
    },
    proc_exit(code) { throw new WasiExit(code); },
    sched_yield() { return 0; },

    fd_write(fd, iovs, iovsLen, resultPtr) {
      const f = fds.get(fd); if (!f) return ERRNO.BADF;
      let total = 0;
      for (const [ptr, len] of iovecs(iovs, iovsLen)) {
        const chunk = u8().slice(ptr, ptr + len);
        if (f.kind === 'stdout') { stdoutChunks.push(chunk); if (opts.onStdout) opts.onStdout(dec.decode(chunk)); }
        else if (f.kind === 'stderr') { stderrChunks.push(chunk); if (opts.onStderr) opts.onStderr(dec.decode(chunk)); }
        else if (f.kind === 'file') {
          const entry = files.get(f.path);
          if (!entry || entry.type !== 'file') return ERRNO.BADF;
          if (f.append) f.offset = entry.data.length;
          const need = f.offset + len;
          if (need > entry.data.length) {
            const grown = new Uint8Array(need); grown.set(entry.data); entry.data = grown;
          }
          entry.data.set(chunk, f.offset); f.offset += len;
        } else return ERRNO.BADF;
        total += len;
      }
      dv().setUint32(resultPtr, total, true);
      return 0;
    },
    fd_read(fd, iovs, iovsLen, resultPtr) {
      const f = fds.get(fd); if (!f) return ERRNO.BADF;
      let src = null;
      if (f.kind === 'stdin') src = stdinData;
      else if (f.kind === 'file') { const e = files.get(f.path); if (!e || e.type !== 'file') return ERRNO.BADF; src = e.data; }
      else return ERRNO.BADF;
      let total = 0;
      for (const [ptr, len] of iovecs(iovs, iovsLen)) {
        const n = Math.min(len, Math.max(0, src.length - f.offset));
        if (n > 0) { u8().set(src.subarray(f.offset, f.offset + n), ptr); f.offset += n; total += n; }
        if (n < len) break;
      }
      dv().setUint32(resultPtr, total, true);
      return 0;
    },
    fd_close(fd) { if (!fds.has(fd)) return ERRNO.BADF; if (fd > 2) fds.delete(fd); return 0; },
    fd_seek(fd, offset, whence, resultPtr) {
      const f = fds.get(fd); if (!f || (f.kind !== 'file' && f.kind !== 'stdin')) return ERRNO.BADF;
      const size = f.kind === 'stdin' ? stdinData.length : (files.get(f.path) || { data: [] }).data.length;
      let pos = whence === 0 ? Number(offset) : whence === 1 ? f.offset + Number(offset) : size + Number(offset);
      if (pos < 0) return ERRNO.INVAL;
      f.offset = pos;
      dv().setBigUint64(resultPtr, BigInt(pos), true);
      return 0;
    },
    fd_tell(fd, resultPtr) {
      const f = fds.get(fd); if (!f) return ERRNO.BADF;
      dv().setBigUint64(resultPtr, BigInt(f.offset || 0), true); return 0;
    },
    fd_fdstat_get(fd, buf) {
      const f = fds.get(fd); if (!f) return ERRNO.BADF;
      const v = dv();
      for (let i = 0; i < 24; i++) v.setUint8(buf + i, 0);
      v.setUint8(buf, f.kind === 'dir' ? FILETYPE.DIR : f.kind === 'file' ? FILETYPE.REG : FILETYPE.CHAR);
      v.setUint16(buf + 2, f.append ? 1 : 0, true);
      v.setBigUint64(buf + 8, 0x1fffffffn, true);
      v.setBigUint64(buf + 16, 0x1fffffffn, true);
      return 0;
    },
    fd_fdstat_set_flags(fd, flags) { const f = fds.get(fd); if (!f) return ERRNO.BADF; f.append = !!(flags & 1); return 0; },
    fd_filestat_get(fd, buf) {
      const f = fds.get(fd); if (!f) return ERRNO.BADF;
      if (f.kind === 'dir' || f.kind === 'file') { const e = files.get(f.path); if (!e) return ERRNO.NOENT; writeFilestat(buf, e); }
      else writeFilestat(buf, { type: 'file', data: new Uint8Array(0) });
      return 0;
    },
    fd_filestat_set_size(fd, size) {
      const f = fds.get(fd); if (!f || f.kind !== 'file') return ERRNO.BADF;
      const e = files.get(f.path); const n = Number(size);
      const data = new Uint8Array(n); data.set(e.data.subarray(0, Math.min(n, e.data.length))); e.data = data;
      return 0;
    },
    fd_filestat_set_times() { return 0; },
    fd_prestat_get(fd, buf) {
      if (fd !== 3) return ERRNO.BADF;
      const v = dv(); v.setUint8(buf, 0); v.setUint32(buf + 4, 1, true); // type=dir, len(".")=1
      return 0;
    },
    fd_prestat_dir_name(fd, pathPtr, pathLen) {
      if (fd !== 3) return ERRNO.BADF;
      u8().set(enc.encode('.').subarray(0, pathLen), pathPtr);
      return 0;
    },
    fd_readdir(fd, buf, bufLen, cookie, resultPtr) {
      const f = fds.get(fd); if (!f || f.kind !== 'dir') return ERRNO.BADF;
      const prefix = f.path ? f.path + '/' : '';
      const names = ['.', '..'];
      for (const p of files.keys()) {
        if (p === f.path || !p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (rest && !rest.includes('/')) names.push(rest);
      }
      names.splice(2, names.length - 2, ...names.slice(2).sort());
      const v = dv(), m = u8();
      let written = 0; const start = Number(cookie);
      for (let i = start; i < names.length; i++) {
        const name = names[i], nameBytes = enc.encode(name);
        const entry = name === '.' || name === '..' ? { type: 'dir' } : files.get(prefix + name);
        const recLen = 24 + nameBytes.length;
        if (written + 24 > bufLen) break;
        v.setBigUint64(buf + written, BigInt(i + 1), true);       // d_next
        v.setBigUint64(buf + written + 8, BigInt(i + 1), true);   // d_ino
        v.setUint32(buf + written + 16, nameBytes.length, true);  // d_namlen
        v.setUint8(buf + written + 20, entry && entry.type === 'dir' ? FILETYPE.DIR : FILETYPE.REG);
        const fit = Math.min(nameBytes.length, bufLen - written - 24);
        if (fit > 0) m.set(nameBytes.subarray(0, fit), buf + written + 24);
        written += Math.min(recLen, bufLen - written);
        if (fit < nameBytes.length) break;
      }
      v.setUint32(resultPtr, written, true);
      return 0;
    },
    fd_sync() { return 0; },
    fd_datasync() { return 0; },
    fd_advise() { return 0; },
    fd_allocate() { return 0; },
    fd_renumber(from, to) {
      if (!fds.has(from)) return ERRNO.BADF;
      fds.set(to, fds.get(from)); if (from !== to) fds.delete(from);
      return 0;
    },

    path_open(dirfd, dirflags, pathPtr, pathLen, oflags, rightsBase, rightsInh, fdflags, resultPtr) {
      const p = resolve(dirfd, readStr(pathPtr, pathLen));
      if (p === null) return ERRNO.BADF;
      let entry = files.get(p);
      const CREAT = 1, DIRECTORY = 2, EXCL = 4, TRUNC = 8;
      if (!entry) {
        if (!(oflags & CREAT)) return ERRNO.NOENT;
        const parent = parentOf(p);
        const pe = files.get(parent);
        if (!pe || pe.type !== 'dir') return ERRNO.NOENT;
        entry = { type: 'file', data: new Uint8Array(0) };
        files.set(p, entry);
      } else if ((oflags & CREAT) && (oflags & EXCL)) return ERRNO.EXIST;
      if ((oflags & DIRECTORY) && entry.type !== 'dir') return ERRNO.NOTDIR;
      if ((oflags & TRUNC) && entry.type === 'file') entry.data = new Uint8Array(0);
      const fd = nextFd++;
      fds.set(fd, entry.type === 'dir'
        ? { kind: 'dir', path: p }
        : { kind: 'file', path: p, offset: 0, append: !!(fdflags & 1) });
      dv().setUint32(resultPtr, fd, true);
      return 0;
    },
    path_filestat_get(dirfd, flags, pathPtr, pathLen, buf) {
      const p = resolve(dirfd, readStr(pathPtr, pathLen));
      if (p === null) return ERRNO.BADF;
      const entry = files.get(p);
      if (!entry) return ERRNO.NOENT;
      writeFilestat(buf, entry);
      return 0;
    },
    path_filestat_set_times() { return 0; },
    path_create_directory(dirfd, pathPtr, pathLen) {
      const p = resolve(dirfd, readStr(pathPtr, pathLen));
      if (p === null) return ERRNO.BADF;
      if (files.has(p)) return ERRNO.EXIST;
      const pe = files.get(parentOf(p));
      if (!pe || pe.type !== 'dir') return ERRNO.NOENT;
      files.set(p, { type: 'dir' });
      return 0;
    },
    path_unlink_file(dirfd, pathPtr, pathLen) {
      const p = resolve(dirfd, readStr(pathPtr, pathLen));
      if (p === null) return ERRNO.BADF;
      const e = files.get(p);
      if (!e) return ERRNO.NOENT;
      if (e.type === 'dir') return ERRNO.ISDIR;
      files.delete(p);
      return 0;
    },
    path_remove_directory(dirfd, pathPtr, pathLen) {
      const p = resolve(dirfd, readStr(pathPtr, pathLen));
      if (p === null) return ERRNO.BADF;
      const e = files.get(p);
      if (!e) return ERRNO.NOENT;
      if (e.type !== 'dir') return ERRNO.NOTDIR;
      for (const k of files.keys()) if (k.startsWith(p + '/')) return ERRNO.NOTEMPTY;
      files.delete(p);
      return 0;
    },
    path_rename(oldDir, oldPtr, oldLen, newDir, newPtr, newLen) {
      const a = resolve(oldDir, readStr(oldPtr, oldLen));
      const b = resolve(newDir, readStr(newPtr, newLen));
      if (a === null || b === null) return ERRNO.BADF;
      if (!files.has(a)) return ERRNO.NOENT;
      ensureParents(b);
      for (const k of [...files.keys()]) {
        if (k === a || k.startsWith(a + '/')) { files.set(b + k.slice(a.length), files.get(k)); files.delete(k); }
      }
      return 0;
    },
    path_link() { return ERRNO.NOSYS; },
    path_readlink() { return ERRNO.INVAL; },
    path_symlink() { return ERRNO.NOSYS; },
    poll_oneoff(inPtr, outPtr, nsubs, resultPtr) {
      // Clock subscriptions only (sleep): wait synchronously as needed, then report all.
      const v = dv(); let waitMs = 0;
      for (let i = 0; i < nsubs; i++) {
        const sub = inPtr + i * 48;
        if (v.getUint8(sub + 8) !== 0) continue; // not a clock
        const timeout = v.getBigUint64(sub + 24, true);
        const flags = v.getUint16(sub + 40, true);
        let ms;
        if (flags & 1) { // abstime
          const nowNs = v.getUint32(sub + 16, true) === 0
            ? BigInt(Date.now()) * 1000000n
            : BigInt(Math.floor(performance.now() * 1e6));
          ms = Number(timeout > nowNs ? (timeout - nowNs) / 1000000n : 0n);
        } else ms = Number(timeout / 1000000n);
        waitMs = Math.max(waitMs, Math.min(ms, 10000));
      }
      if (waitMs > 0) { const end = Date.now() + waitMs; while (Date.now() < end) { /* synchronous sleep */ } }
      for (let i = 0; i < nsubs; i++) {
        const sub = inPtr + i * 48, ev = outPtr + i * 32;
        v.setBigUint64(ev, v.getBigUint64(sub, true), true);
        v.setUint16(ev + 8, 0, true);
        v.setUint8(ev + 10, v.getUint8(sub + 8));
      }
      v.setUint32(resultPtr, nsubs, true);
      return 0;
    },
    sock_recv() { return ERRNO.NOSYS; },
    sock_send() { return ERRNO.NOSYS; },
    sock_shutdown() { return ERRNO.NOSYS; },
    sock_accept() { return ERRNO.NOSYS; },
  };

  const join = chunks => {
    const total = chunks.reduce((s, c) => s + c.length, 0);
    const out = new Uint8Array(total); let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  };

  return {
    imports: { wasi_snapshot_preview1: wasi },
    setMemory(m) { memory = m; },
    files,
    putFile,
    getFile(p) { const e = files.get(normalizePath(p)); return e && e.type === 'file' ? e.data : null; },
    stdoutBytes: () => join(stdoutChunks),
    stderrBytes: () => join(stderrChunks),
    stdout: () => dec.decode(join(stdoutChunks)),
    stderr: () => dec.decode(join(stderrChunks)),
  };
}

// Run a WASI module to completion; proc_exit(N) -> exitCode N.
async function runWasm(moduleOrBytes, opts) {
  const ctx = createWasi(opts);
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const inst = moduleOrBytes instanceof WebAssembly.Module
    ? await WebAssembly.instantiate(moduleOrBytes, ctx.imports)
    : (await WebAssembly.instantiate(moduleOrBytes, ctx.imports)).instance;
  ctx.setMemory(inst.exports.memory);
  let exitCode = 0;
  try { inst.exports._start(); }
  catch (e) {
    if (e instanceof WasiExit) exitCode = e.code;
    else throw e;
  }
  const t1 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  return { exitCode, stdout: ctx.stdout(), stderr: ctx.stderr(), files: ctx.files,
           getFile: p => ctx.getFile(p), timeMs: t1 - t0 };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createWasi, runWasm, WasiExit };
}
// Explicit browser globals: the ship page calls runWasm() directly, so
// never rely on top-level function declarations becoming window props.
if (typeof window !== 'undefined') {
  window.createWasi = createWasi;
  window.runWasm = runWasm;
  window.WasiExit = WasiExit;
}
