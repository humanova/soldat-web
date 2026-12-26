// Static files of the web client (web/), gzip compressed on the fly and cached in memory.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm',
  '.smod': 'application/zip', '.zip': 'application/zip', '.ttf': 'font/ttf', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.bmp': 'image/bmp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.pms': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8', '.ico': 'image/x-icon',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.wasm', '.smod', '.ttf', '.bmp', '.pms', '.txt', '.svg', '.xml', '.ico']);
const gzCache = new Map();  // file -> { etag, gz }, its newest version

// `file` as the body of res, through `through` (a gunzip) if given; it is closed too when the
// client goes before its end (which a plain pipe leaves open for good)
export function sendFile(res, file, ...through) {
  if (res.destroyed) return;
  pipeline([fs.createReadStream(file), ...through, res], () => {});
}

// The page's own files (`entries`: files and folders of ROOT) as they are now: their paths, and one
// version for all of them, which changes with any of them. Under /v/<version>/ they can be kept for
// good; a module's imports and a stylesheet's pictures are relative, so they get the version too.
export function assetVersion(ROOT, entries) {
  const files = new Set();
  const hash = createHash('sha1');
  const add = (p) => {
    let st;
    try { st = fs.statSync(path.join(ROOT, p)); } catch (_) { return; }
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(path.join(ROOT, p)).sort()) add(p + '/' + name);
    } else {
      files.add(p);
      hash.update(`${p}:${st.size}:${st.mtimeMs}\n`);
    }
  };
  for (const e of entries) add('/' + e);
  return { files, version: hash.digest('hex').slice(0, 10) };
}

// opts.index: file served for "/" (default index.html); opts.hidden: paths that are not served;
// opts.file: the file to serve instead of the one the address names; opts.headers: more headers
export function serveStatic(ROOT, req, res, opts = {}) {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (_) { res.writeHead(400).end(); return; }
  if (opts.file) urlPath = opts.file;
  else if (urlPath === '/') urlPath += opts.index || 'index.html';
  else if (urlPath.endsWith('/')) urlPath += 'index.html';
  if (opts.hidden && opts.hidden.has(urlPath)) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
  // (fs throws on a NUL in a path, which would stop the whole server)
  if (urlPath.includes('\0')) { res.writeHead(400).end(); return; }
  const file = path.resolve(ROOT, '.' + urlPath);
  if (!file.startsWith(ROOT + path.sep) && file !== ROOT) { res.writeHead(403).end(); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found'); return; }
    const ext = path.extname(file).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // revalidate code and data (ETag); on-demand map graphics never change
      'Cache-Control': urlPath.startsWith('/assets/') ? 'public, max-age=86400' : 'no-cache',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      ...opts.headers,
    };
    const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    headers.ETag = etag;
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers).end(); return; }
    const gzipOk = /\bgzip\b/.test(req.headers['accept-encoding'] || '') && COMPRESSIBLE.has(ext) && st.size > 1024;
    if (gzipOk) {
      const send = (buf) => {
        headers['Content-Encoding'] = 'gzip';
        headers['Content-Length'] = buf.length;
        headers.Vary = 'Accept-Encoding';
        res.writeHead(200, headers);
        res.end(req.method === 'HEAD' ? undefined : buf);
      };
      const cached = gzCache.get(file);
      if (cached && cached.etag === etag) { send(cached.gz); return; }
      fs.readFile(file, (e2, data) => {
        if (e2) { res.writeHead(500).end(); return; }
        zlib.gzip(data, { level: 6 }, (e3, gz) => {
          if (e3) { res.writeHead(500).end(); return; }
          if (gz.length < 256 * 1024 * 1024) gzCache.set(file, { etag, gz });
          send(gz);
        });
      });
      return;
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    sendFile(res, file);
  });
}
