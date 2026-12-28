/* Velocodex playground: WASI shim + Example Card component. The compiler
   payload (compiler-wasm.js, gzip + base64) is loaded lazily, prefetched
   on intent, and the compiled module is cached in IndexedDB. */
// Shim WASI Preview 1 JavaScript murni untuk Velocodex di browser.
// Tanpa node:wasi, tanpa dependensi: filesystem in-memory dengan satu
// preopen "." (fd 3), stdout/stderr ditangkap, proc_exit menjadi exception.
// API:
//   const ctx = createWasi({args, env, files, stdin, onStdout, onStderr});
//   const inst = await WebAssembly.instantiate(module, ctx.imports);
//   ctx.setMemory(inst.exports.memory); inst.exports._start();
//   // atau jalan pintas: await runWasm(moduleOrBytes, opts)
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

  // Filesystem in-memory: path ternormalisasi -> {type:'file', data:Uint8Array} | {type:'dir'}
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
      // Hanya langganan clock (sleep): tunggu sinkron seperlunya, lalu laporkan semua.
      const v = dv(); let waitMs = 0;
      for (let i = 0; i < nsubs; i++) {
        const sub = inPtr + i * 48;
        if (v.getUint8(sub + 8) !== 0) continue; // bukan clock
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
      if (waitMs > 0) { const end = Date.now() + waitMs; while (Date.now() < end) { /* sleep sinkron */ } }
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

// Jalankan modul WASI sampai selesai; proc_exit(N) -> exitCode N.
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

/* Tiny Velocodex syntax highlighter for the Example Card editor.
   Returns escaped HTML with tok-* spans; colors live in
   velo-playground.css as theme variables, so light/dark switching is
   pure CSS. Pure function: unit-tested in Node. */
const VELO_KEYWORDS = /^(dfn|let|var|const|struct|enum|match|case|if|else|elif|while|for|in|return|break|continue|import|as|region|cleanup|discard|extern|pub|true|false|not|and|or)$/;
const VELO_TYPES = /^(Int|Float|Bool|Str|Unit|Ptr|Layout|Array|Json)$/;
const VELO_BUILTINS = /^(println|print|len|push|pop|make_array|str|int|float|bool|assert)$/;

function veloEsc(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function veloSpan(cls, text) {
  return '<span class="' + cls + '">' + veloEsc(text) + '</span>';
}

function highlightVelo(src) {
  let out = '';
  let i = 0;
  const isWord = c => /[A-Za-z0-9_]/.test(c);
  while (i < src.length) {
    const c = src[i];
    /* comment */
    if (c === '/' && src[i + 1] === '/') {
      let e = src.indexOf('\n', i);
      if (e < 0) e = src.length;
      out += veloSpan('tok-com', src.slice(i, e));
      i = e;
      continue;
    }
    /* string, optionally f-prefixed with {interpolation} */
    const isF = c === 'f' && src[i + 1] === '"' && !isWord(src[i - 1] || ' ');
    if (c === '"' || isF) {
      const start = i;
      i += isF ? 2 : 1;
      let seg = start;
      let closed = false;
      while (i < src.length) {
        const ch = src[i];
        if (ch === '\\') { i += 2; continue; }
        if (ch === '"') { i += 1; closed = true; break; }
        if (ch === '\n') break;
        if (isF && ch === '{' && src[i + 1] !== '{') {
          /* flush string text up to '{', highlight the expression,
             then resume the string after the matching '}' */
          out += veloSpan('tok-str', src.slice(seg, i + 1));
          let depth = 1;
          let j = i + 1;
          while (j < src.length && depth > 0) {
            if (src[j] === '{') depth += 1;
            else if (src[j] === '}') depth -= 1;
            if (depth > 0) j += 1;
          }
          out += highlightVelo(src.slice(i + 1, j));
          i = j; /* at '}' (or EOF) */
          seg = i;
          if (i < src.length) i += 1;
          continue;
        }
        i += 1;
      }
      out += veloSpan('tok-str', src.slice(seg, i));
      continue;
    }
    /* intrinsic @name */
    if (c === '@' && /[A-Za-z_]/.test(src[i + 1] || '')) {
      let k = i + 2;
      while (k < src.length && isWord(src[k])) k += 1;
      out += veloSpan('tok-fn', src.slice(i, k));
      i = k;
      continue;
    }
    /* number (incl. hex/binary, floats, exponents, separators) */
    if (/[0-9]/.test(c) && !isWord(src[i - 1] || ' ')) {
      let m = i;
      while (m < src.length && /[0-9a-fA-FxXbBoO_]/.test(src[m])) m += 1;
      /* one fractional dot, but never the '..' of a range (1..<4) */
      if (src[m] === '.' && /[0-9]/.test(src[m + 1] || '')) {
        m += 1;
        while (m < src.length && /[0-9_]/.test(src[m])) m += 1;
      }
      if ((src[m] === 'e' || src[m] === 'E') &&
          /[0-9+-]/.test(src[m + 1] || '')) {
        m += 1;
        if (src[m] === '+' || src[m] === '-') m += 1;
        while (m < src.length && /[0-9]/.test(src[m])) m += 1;
      }
      out += veloSpan('tok-num', src.slice(i, m));
      i = m;
      continue;
    }
    /* identifier / keyword / type / call */
    if (/[A-Za-z_]/.test(c)) {
      let w = i;
      while (w < src.length && isWord(src[w])) w += 1;
      const word = src.slice(i, w);
      if (VELO_KEYWORDS.test(word)) out += veloSpan('tok-kw', word);
      else if (VELO_TYPES.test(word) || /^[A-Z]/.test(word)) {
        out += veloSpan('tok-type', word);
      } else if (VELO_BUILTINS.test(word) || src[w] === '(') {
        out += veloSpan('tok-fn', word);
      } else out += veloEsc(word);
      i = w;
      continue;
    }
    /* arrow / range operators */
    if ((c === '-' && src[i + 1] === '>') ||
        (c === '.' && src[i + 1] === '.' && src[i + 2] === '<')) {
      const len = c === '-' ? 2 : 3;
      out += veloSpan('tok-op', src.slice(i, i + len));
      i += len;
      continue;
    }
    out += veloEsc(c);
    i += 1;
  }
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createWasi, runWasm, WasiExit, highlightVelo };
}

/* ------------------------------------------------------------------ */
/* Velocodex Example Cards                                             */
/*                                                                     */
/* Declarative markup for guide authors:                               */
/*                                                                     */
/*   <div class="velo-card" data-title="hello.velo">                   */
/*     <script type="text/plain">                                      */
/*   println("hello, velocity")                                        */
/*     </script>                                                       */
/*   </div>                                                            */
/*                                                                     */
/* The card becomes a live editor: Run compiles the code to wasm32     */
/* with the real Velocodex compiler and executes it in the page;       */
/* Cross-compile & download builds a native binary for the chosen      */
/* target. The compiler payload (compiler-wasm.js next to this script, */
/* compiler.wasm gzip+base64 so the repo stays text-only) is loaded    */
/* LAZILY and shared by every card on the page: reading the page never */
/* pays the download. Preparation starts when a card nears the         */
/* viewport (or on hover/focus intent) and every card shows a real     */
/* progress bar while it downloads, so the first Run is not the wait.  */
/* The compiled module */
/* is cached in IndexedDB keyed by the compiler hash below, so repeat  */
/* visits skip the download entirely.                                  */
/* ------------------------------------------------------------------ */
(function () {
  'use strict';
  if (typeof document === 'undefined') return; // Node tests use the shim only
  var scriptSrc = (document.currentScript && document.currentScript.src) || '';
  var base = scriptSrc.replace(/[^/]*$/, '');
  var compilerUrl = base + 'compiler-wasm.js';
  /* sha256 of compiler.wasm; must match compiler-wasm.js. It keys the
     IndexedDB module cache, so a new compiler never serves a stale one.
     Update both files together (see PLAYGROUND-README.md). */
  var COMPILER_SHA256 = '6a1be3ccfb5e6ef34abb17293a964c90b696466ffd7df2fd774124658d1e0c74';
  var compilerPromise = null;
  var statuses = [];
  var bars = [];
  /* Decoded size of compiler-wasm.js; the fetch stream counts decoded
     bytes, so this is the honest denominator for download progress
     (Content-Length is the gzip transport size and would overshoot).
     Update with the payload (see PLAYGROUND-README.md). */
  var PAYLOAD_BYTES = 1381441;
  var progressState = { pct: 0, label: null, cls: '' };

  function setAllStatus(text, cls) {
    statuses.forEach(function (s) {
      s.textContent = text;
      s.className = 'velo-card-status' + (cls ? ' ' + cls : '');
    });
  }
  /* One shared preparation, mirrored on every card: a slim bar under
     the card head plus a stage label in the status slot. Percent is
     monotonic; download fills 0-90, decompress 95, compile 98, ready
     100. */
  function setProgress(pct, label, cls) {
    pct = Math.max(progressState.pct, Math.min(100, Math.round(pct)));
    progressState = { pct: pct, label: label, cls: cls || '' };
    bars.forEach(function (b) {
      b.fill.style.width = pct + '%';
      b.track.className = 'velo-progress' + (cls ? ' ' + cls : '') +
        (pct >= 100 ? ' done' : '');
      b.track.setAttribute('aria-valuenow', String(pct));
    });
    if (label) setAllStatus(label, cls === 'error' ? 'error' :
                            (pct >= 100 ? 'ready' : ''));
  }
  function resetProgress() { progressState = { pct: 0, label: null, cls: '' }; }

  /* --- IndexedDB cache of the compiled module (best effort) --- */
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === 'undefined') { reject(new Error('no IndexedDB')); return; }
      var req = indexedDB.open('velo-playground', 1);
      req.onupgradeneeded = function () { req.result.createObjectStore('modules'); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function idbGetModule() {
    var work = idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var req = db.transaction('modules', 'readonly')
                    .objectStore('modules').get(COMPILER_SHA256);
        req.onsuccess = function () {
          resolve(req.result instanceof WebAssembly.Module ? req.result : null);
        };
        req.onerror = function () { reject(req.error); };
      });
    });
    /* Some browsers stall IndexedDB (private mode); never block Run on it. */
    var timeout = new Promise(function (resolve) {
      setTimeout(function () { resolve(null); }, 2000);
    });
    return Promise.race([work, timeout]).catch(function () { return null; });
  }
  function idbPutModule(mod) {
    idbOpen().then(function (db) {
      var store = db.transaction('modules', 'readwrite').objectStore('modules');
      store.put(mod, COMPILER_SHA256);
      /* Drop modules from older compilers so the cache stays one entry. */
      var keys = store.getAllKeys();
      keys.onsuccess = function () {
        keys.result.forEach(function (k) {
          if (k !== COMPILER_SHA256) store.delete(k);
        });
      };
    }).catch(function () { /* caching is optional; download path still works */ });
  }

  /* Fetch the payload as a stream so the bar counts real bytes.
     Falls back to a plain script tag where fetch streaming is
     unavailable (e.g. file://), with the bar jumping to decompress. */
  function fetchPayload() {
    if (typeof fetch === 'undefined') return Promise.reject(new Error('no fetch'));
    return fetch(compilerUrl).then(function (resp) {
      if (!resp.ok) throw new Error('compiler payload HTTP ' + resp.status);
      if (!resp.body || !resp.body.getReader) return resp.text();
      var reader = resp.body.getReader();
      var decoder = new TextDecoder();
      var received = 0, text = '';
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) { text += decoder.decode(); return text; }
          received += r.value.length;
          text += decoder.decode(r.value, { stream: true });
          setProgress(Math.min(90, received / PAYLOAD_BYTES * 90),
                      'Preparing compiler… ' +
                      Math.min(90, Math.round(received / PAYLOAD_BYTES * 90)) + '%');
          return pump();
        });
      }
      return pump();
    }).then(function (text) {
      var chunks = text.match(/[A-Za-z0-9+/=]{100,}/g);
      if (!chunks) throw new Error('compiler payload missing');
      return chunks.join('');
    });
  }
  function scriptPayload() {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = compilerUrl;
      s.onload = function () { resolve(window.__VELO_COMPILER_GZIP_B64); };
      s.onerror = function () { reject(new Error('compiler-wasm.js failed to load')); };
      document.head.appendChild(s);
    });
  }

  function downloadCompiler() {
    setProgress(1, 'Preparing compiler… 1%');
    return fetchPayload().catch(function () {
        setProgress(50, 'Preparing compiler…');
        return scriptPayload();
      })
      .then(function (b64) {
        if (!b64) throw new Error('compiler payload missing');
        if (typeof DecompressionStream === 'undefined') {
          throw new Error('this browser cannot decompress the compiler ' +
                          '(no DecompressionStream); please use a current browser');
        }
        setProgress(95, 'Preparing compiler… 95%');
        var bin = atob(b64);
        var gz = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) gz[i] = bin.charCodeAt(i);
        var stream = new Blob([gz]).stream()
          .pipeThrough(new DecompressionStream('gzip'));
        return new Response(stream).arrayBuffer();
      })
      .then(function (bytes) {
        setProgress(98, 'Preparing compiler… 98%');
        return WebAssembly.compile(bytes);
      })
      .then(function (mod) {
        idbPutModule(mod);
        setProgress(100, 'compiler ready');
        return mod;
      });
  }

  function loadCompiler() {
    if (!compilerPromise) {
      setProgress(1, 'Preparing compiler…');
      compilerPromise = idbGetModule().then(function (cached) {
        if (cached) {
          setProgress(100, 'compiler ready (cached)');
          return cached;
        }
        return downloadCompiler();
      }).catch(function (e) {
        compilerPromise = null;
        /* Bar stops where it failed; Run retries from scratch. */
        bars.forEach(function (b) { b.track.className = 'velo-progress error'; });
        setAllStatus('compiler failed to load — press Run to retry', 'error');
        resetProgress();
        throw e;
      });
    }
    return compilerPromise;
  }

  /* Prefetch on intent; failures stay silent until an explicit Run. */
  function prefetchCompiler() {
    loadCompiler().catch(function () { /* status already shows the error */ });
  }
  function idle(fn) {
    if (typeof requestIdleCallback !== 'undefined') {
      requestIdleCallback(fn, { timeout: 3000 });
    } else {
      setTimeout(fn, 800);
    }
  }

  var TARGETS = {
    wasm32: 'program.wasm',
    windows_x64: 'program.exe',
    linux_x64: 'program',
    linux_arm64: 'program-arm64'
  };

  function fmtBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
    return (n / 1048576).toFixed(2) + ' MiB';
  }
  function fmtMs(ms) { return ms < 10 ? ms.toFixed(1) + ' ms' : Math.round(ms) + ' ms'; }

  function dedent(text) {
    var lines = text.replace(/^\n+/, '').replace(/\s+$/, '').split('\n');
    var min = Infinity;
    lines.forEach(function (l) {
      if (l.trim()) min = Math.min(min, l.match(/^ */)[0].length);
    });
    if (min === Infinity) min = 0;
    return lines.map(function (l) { return l.slice(min); }).join('\n') + '\n';
  }

  function hydrate(card) {
    var src = card.querySelector('script[type="text/plain"]');
    var code = src ? dedent(src.textContent) : '';
    var title = card.getAttribute('data-title') || 'main.velo';
    card.textContent = '';

    var head = document.createElement('div');
    head.className = 'velo-card-head';
    head.innerHTML = '<span class="velo-card-dots" aria-hidden="true"><span></span><span></span><span></span></span>';
    var titleEl = document.createElement('span');
    titleEl.className = 'velo-card-title';
    titleEl.textContent = title;
    var status = document.createElement('span');
    status.className = 'velo-card-status';
    status.textContent = 'live example — compiler loads on first Run';
    statuses.push(status);
    head.appendChild(titleEl);
    head.appendChild(status);

    var track = document.createElement('div');
    track.className = 'velo-progress';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', 'Compiler preparation');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(progressState.pct));
    var fill = document.createElement('div');
    fill.className = 'velo-progress-fill';
    fill.style.width = progressState.pct + '%';
    track.appendChild(fill);
    bars.push({ track: track, fill: fill });
    if (progressState.label) {
      status.textContent = progressState.label;
      status.className = 'velo-card-status' +
        (progressState.pct >= 100 ? ' ready' : '');
    }

    var editor = document.createElement('div');
    editor.className = 'velo-editor';
    var lines = document.createElement('div');
    lines.className = 'velo-lines';
    lines.setAttribute('aria-hidden', 'true');
    var ta = document.createElement('textarea');
    ta.className = 'velo-code';
    ta.value = code;
    ta.spellcheck = false;
    ta.setAttribute('aria-label', 'Velocodex code, editable');
    /* Auto-grow: the textarea is as tall as its content (up to 40
       rows) and the page scrolls, so there is no internal scrollTop
       for the overlay/gutter to chase. Internal scrolling only
       returns past 40 lines. Manual resize is disabled in CSS: it
       would fight the auto-grow height. */
    var MAX_ROWS = 40;
    ta.rows = Math.max(3, Math.min(MAX_ROWS, code.split('\n').length));
    /* Syntax colors render in a highlighted <pre> exactly behind the
       textarea; the textarea text itself is transparent and only the
       caret/selection show. Both share font metrics via CSS. */
    var wrap = document.createElement('div');
    wrap.className = 'velo-codewrap';
    var hl = document.createElement('pre');
    hl.className = 'velo-highlight';
    hl.setAttribute('aria-hidden', 'true');
    wrap.appendChild(hl);
    wrap.appendChild(ta);
    editor.appendChild(lines);
    editor.appendChild(wrap);

    function syncScroll() {
      lines.scrollTop = ta.scrollTop;
      hl.scrollTop = ta.scrollTop;
      hl.scrollLeft = ta.scrollLeft;
    }
    function syncLines() {
      var n = ta.value.split('\n').length;
      var s = '';
      for (var i = 1; i <= n; i++) s += i + '\n';
      lines.textContent = s;
      /* Trailing newline keeps the last line's height in the overlay. */
      hl.innerHTML = highlightVelo(ta.value) + '\n';
      /* Grow/shrink with the content: Enter, paste, and deletions all
         land here via the input event (Tab calls syncLines directly).
         Overlay (inset: 0) and gutter stretch to the same height. */
      ta.rows = Math.max(3, Math.min(MAX_ROWS, n));
      ta.classList.toggle('velo-scroll', n > MAX_ROWS);
      syncScroll();
      /* The browser may adjust scrollTop to reveal the caret after
         this handler runs; re-sync next frame so the overlay and
         gutter never lag one adjustment behind. */
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(syncScroll);
      }
    }
    ta.addEventListener('input', syncLines);
    ta.addEventListener('scroll', syncScroll);
    ta.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
      if (e.key === 'Tab') {
        e.preventDefault();
        var s = ta.selectionStart;
        ta.setRangeText('    ', s, ta.selectionEnd, 'end');
        syncLines();
      }
    });
    syncLines();

    var toolbar = document.createElement('div');
    toolbar.className = 'velo-toolbar';
    var runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'velo-btn velo-btn-run';
    runBtn.textContent = '▶ Run';
    var label = document.createElement('label');
    label.className = 'velo-target-label';
    label.textContent = 'Target';
    var select = document.createElement('select');
    select.className = 'velo-target';
    Object.keys(TARGETS).forEach(function (t) {
      var o = document.createElement('option');
      o.value = t; o.textContent = t;
      select.appendChild(o);
    });
    select.value = 'windows_x64';
    label.appendChild(document.createTextNode(' '));
    label.appendChild(select);
    var dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'velo-btn';
    dlBtn.textContent = 'Cross-compile & download';
    var hint = document.createElement('span');
    hint.className = 'velo-hint';
    hint.innerHTML = '<kbd>Ctrl</kbd> + <kbd>Enter</kbd> to Run';
    toolbar.appendChild(runBtn);
    toolbar.appendChild(label);
    toolbar.appendChild(dlBtn);
    toolbar.appendChild(hint);

    var out = document.createElement('div');
    out.className = 'velo-output';
    out.hidden = true;
    var outPre = document.createElement('pre');
    var stats = document.createElement('div');
    stats.className = 'velo-stats';
    out.appendChild(outPre);
    out.appendChild(stats);

    card.appendChild(head);
    card.appendChild(track);
    card.appendChild(editor);
    card.appendChild(toolbar);
    card.appendChild(out);

    function show(text, isErr, statPairs) {
      out.hidden = false;
      outPre.textContent = text || '(no output)';
      outPre.className = isErr ? 'velo-err' : '';
      stats.innerHTML = statPairs.map(function (p) {
        return '<span>' + p[0] + ' <b></b></span>';
      }).join('');
      var bs = stats.querySelectorAll('b');
      statPairs.forEach(function (p, i) { bs[i].textContent = p[1]; });
    }

    function compile(target) {
      return loadCompiler().then(function (mod) {
        return runWasm(mod, {
          args: ['velocodex', 'build', 'main.velo', '-t', target, '-o', TARGETS[target]],
          env: { VELOCODEX_NO_CACHE: '1' },
          files: { 'main.velo': ta.value }
        });
      });
    }

    function busy(on) { runBtn.disabled = on; dlBtn.disabled = on; }

    function run() {
      busy(true);
      var compileMs = 0, size = 0;
      compile('wasm32').then(function (r) {
        compileMs = r.timeMs;
        if (r.exitCode !== 0) {
          show((r.stderr || r.stdout).trim(), true,
            [['compile', fmtMs(compileMs)], ['exit', String(r.exitCode)]]);
          return null;
        }
        var bytes = r.getFile(TARGETS.wasm32);
        size = bytes.length;
        return runWasm(bytes, { args: ['program'] });
      }).then(function (r) {
        if (!r) return;
        var text = r.stdout + (r.stderr ? r.stderr : '');
        show(text.replace(/\n$/, ''), r.exitCode !== 0, [
          ['compile', fmtMs(compileMs)],
          ['output', fmtBytes(size)],
          ['run', fmtMs(r.timeMs)],
          ['exit', String(r.exitCode)]
        ]);
      }).catch(function (e) {
        show(String(e && e.message || e), true, [['exit', 'error']]);
      }).then(function () { busy(false); });
    }

    function download() {
      busy(true);
      var target = select.value;
      compile(target).then(function (r) {
        if (r.exitCode !== 0) {
          show((r.stderr || r.stdout).trim(), true,
            [['compile', fmtMs(r.timeMs)], ['exit', String(r.exitCode)]]);
          return;
        }
        var bytes = r.getFile(TARGETS[target]);
        var blob = new Blob([bytes], { type: 'application/octet-stream' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = TARGETS[target];
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
        show('Downloaded ' + TARGETS[target] + ' (' + target + ') — a real native binary, cross-compiled in this tab.', false, [
          ['compile', fmtMs(r.timeMs)],
          ['output', fmtBytes(bytes.length)],
          ['exit', '0']
        ]);
      }).catch(function (e) {
        show(String(e && e.message || e), true, [['exit', 'error']]);
      }).then(function () { busy(false); });
    }

    runBtn.addEventListener('click', run);
    dlBtn.addEventListener('click', download);
    /* Intent signals: reaching for Run means the compiler should be on
       its way already. Same promise as Run, so no double download. */
    [runBtn, dlBtn].forEach(function (btn) {
      btn.addEventListener('pointerenter', prefetchCompiler);
      btn.addEventListener('focus', prefetchCompiler);
    });
    ta.addEventListener('focus', prefetchCompiler);
  }

  function init() {
    var cards = document.querySelectorAll('.velo-card');
    cards.forEach(hydrate);
    if (!cards.length) return;
    /* Repeat visit? A cached module makes Run instant with no download;
       check quietly while idle. A miss changes nothing. */
    idle(function () {
      if (compilerPromise) return;
      idbGetModule().then(function (cached) {
        if (cached && !compilerPromise) {
          compilerPromise = Promise.resolve(cached);
          setProgress(100, 'compiler ready (cached)');
        }
      });
    });
    /* Preparation starts as soon as a card nears the viewport, for
       every connection: on a slow link the visible progress bar is
       exactly what keeps the first Run from feeling like the wait.
       Cards far below the fold still cost nothing until approached. */
    if (typeof IntersectionObserver !== 'undefined') {
      var seen = new IntersectionObserver(function (entries) {
        if (entries.some(function (e) { return e.isIntersecting; })) {
          seen.disconnect();
          prefetchCompiler();
        }
      }, { rootMargin: '600px' });
      cards.forEach(function (c) { seen.observe(c); });
    } else {
      idle(prefetchCompiler);
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
