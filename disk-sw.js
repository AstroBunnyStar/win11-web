// Presents chunk files as one range-addressable disk.
//
// GitHub Pages cannot serve a file larger than 100 MB, and the emulator reads a
// disk with HTTP Range requests. This worker answers /disks/<name>.img from
// /disks/<name>/<version>/part-NNNNN.bin (see make-chunks.mjs), so the guest
// sees a single file of the real size while the site holds only small static
// chunks.
//
//   GET /disks/win11.img          Range: bytes=start-end  -> 206
//   any other path                untouched
//
// <version> is a hash of the image, so part URLs are immutable: they may be
// cached forever, and a disk rebuilt since the last page load lands on
// different URLs instead of serving stale bytes. Only manifest.json is mutable;
// it is fetched without a cache on every page load.
//
// Range requests asking for many chunks at once are streamed part by part, so
// the tab never buffers the whole image.

const CHUNK_TYPES = 'application/octet-stream';

// How long a manifest may be reused without asking the server again. A page
// load always drops it (see the navigate branch in the fetch handler); this
// only bounds a tab that stays open while the site is redeployed.
const MANIFEST_TTL_MS = 10000;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  manifests.clear();
  event.waitUntil(self.clients.claim());
});

const manifests = new Map();

async function fetchManifest(base) {
  // no-store: this is the one file that changes between builds. Everything it
  // names is content-addressed and safe to cache indefinitely.
  const r = await fetch(`${base}/manifest.json`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`manifest ${r.status}`);
  const manifest = await r.json();
  if (typeof manifest.version !== 'string' || !/^[A-Za-z0-9._-]+$/.test(manifest.version)) {
    throw new Error('manifest has no version - re-run make-chunks.mjs');
  }
  return manifest;
}

function loadManifest(base) {
  const hit = manifests.get(base);
  if (hit && Date.now() - hit.at < MANIFEST_TTL_MS) return hit.pending;
  const entry = { pending: fetchManifest(base), at: Date.now() };
  manifests.set(base, entry);
  entry.pending.catch(() => {
    if (manifests.get(base) === entry) manifests.delete(base);
  });
  return entry.pending;
}

function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, ranged: false };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  let start = m[1] === '' ? null : Number(m[1]);
  let end = m[2] === '' ? null : Number(m[2]);
  if (start === null && end !== null) {
    start = Math.max(0, size - end);
    end = size - 1;
  } else {
    if (start === null) start = 0;
    if (end === null || end >= size) end = size - 1;
  }
  if (start > end || start >= size) return null;
  return { start, end, ranged: true };
}

// Serves [start, end] by fetching only the covered slices of each chunk.
function sliceStream(base, manifest, start, end) {
  const { chunkSize, parts, size, version } = manifest;
  const last = Math.min(parts.length - 1, Math.floor(end / chunkSize));
  let index = Math.floor(start / chunkSize);
  let cursor = start;

  return new ReadableStream({
    async pull(controller) {
      if (cursor > end || index > last) {
        controller.close();
        return;
      }
      const partStart = index * chunkSize;
      const partEnd = Math.min(partStart + chunkSize, size) - 1;
      const from = Math.max(start, partStart);
      const to = Math.min(end, partEnd);
      const part = parts[index];
      if (!part) {
        controller.error(new Error(`manifest lists ${parts.length} parts, needed #${index}`));
        return;
      }
      // The version directory comes from the image hash, so this URL can only
      // ever hold these bytes: a cached copy is always the right one.
      const url = `${base}/${version}/${part}`;
      let res;
      try {
        res = await fetch(url, {
          headers: from === partStart && to === partEnd ? {} : { Range: `bytes=${from - partStart}-${to - partStart}` },
          cache: 'force-cache',
        });
      } catch (err) {
        controller.error(err);
        return;
      }
      if (!res.ok && res.status !== 206) {
        controller.error(new Error(`${url}: ${res.status}`));
        return;
      }
      const body = new Uint8Array(await res.arrayBuffer());
      controller.enqueue(body);
      index++;
      cursor = to + 1;
    },
  });
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET' && event.request.method !== 'HEAD') return;
  // A reload must see a disk rebuilt since the last load, not the manifest
  // this worker fetched back then. Nothing else here is cached in memory.
  if (event.request.mode === 'navigate') manifests.clear();

  const url = new URL(event.request.url);
  const m = /^(.*\/disks\/[^/]+)\.img$/.exec(url.pathname);
  if (!m) return;

  const base = m[1];
  event.respondWith((async () => {
    let manifest;
    try {
      manifest = await loadManifest(base);
    } catch (err) {
      const why = err && err.message ? err.message : String(err);
      return new Response(`chunk manifest unavailable for ${base}: ${why}`, {
        status: 404,
        headers: { 'content-type': 'text/plain' },
      });
    }
    const size = manifest.size;
    const range = parseRange(event.request.headers.get('range'), size);
    if (!range) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    }
    const length = range.end - range.start + 1;
    const headers = {
      'content-type': CHUNK_TYPES,
      'content-length': String(length),
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
    };
    if (range.ranged || range.start !== 0 || range.end !== size - 1) {
      headers['content-range'] = `bytes ${range.start}-${range.end}/${size}`;
    }
    if (event.request.method === 'HEAD') {
      return new Response(null, { status: range.ranged ? 206 : 200, headers });
    }
    const body = sliceStream(base, manifest, range.start, range.end);
    return new Response(body, { status: range.ranged ? 206 : 200, headers });
  })());
});
