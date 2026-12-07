#!/usr/bin/env node
// Split a disk image into static chunk files.
//
// GitHub Pages will not serve a file over 100 MB and gives a whole site about
// 1 GB, so a disk image cannot be one file there. This writes <outDir>/ with
// v<hash>/part-NNNNN.bin (chunkMB each) plus manifest.json, which disk-sw.js
// stitches back into a single range-addressable file at /disks/<name>.img.
//
//   node wasm/make-chunks.mjs vbox/offline/win11.vhd wasm/disks/win11 45
//
// The directory is named after a SHA-256 of the image, so every part URL is
// content-addressed: a rebuilt image gets new URLs and a copy cached from the
// previous build (browser, CDN, service worker) can never be read back as the
// new disk. Only manifest.json is mutable.
import { openSync, readSync, writeFileSync, mkdirSync, fstatSync, renameSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , imageArg, outArg, chunkMBArg] = process.argv;
if (!imageArg || !outArg) {
  console.error('usage: node make-chunks.mjs <image> <outDir> [chunkMB=45]');
  process.exit(1);
}
const here = dirname(fileURLToPath(import.meta.url));
const image = resolve(imageArg);
const outDir = resolve(outArg);
const chunkMB = Number(chunkMBArg || 45);
// GitHub's hard limit is 100 MB per file; 45 MB leaves room for git overhead
// and keeps a single range request well inside it.
if (!(chunkMB > 0 && chunkMB <= 95)) {
  console.error('chunkMB must be between 1 and 95');
  process.exit(1);
}
const CHUNK = Math.round(chunkMB * 1024 * 1024);

const fd = openSync(image, 'r');
const size = fstatSync(fd).size;
mkdirSync(outDir, { recursive: true });

// Parts are written to a staging directory because the version (the image
// hash) is only known once the whole file has been read.
const staging = resolve(outDir, `.staging-${process.pid}`);
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging);

const hash = createHash('sha256');
const buf = Buffer.alloc(CHUNK);
const parts = [];
let off = 0;
while (off < size) {
  const want = Math.min(CHUNK, size - off);
  let got = 0;
  while (got < want) {
    const n = readSync(fd, buf, got, want - got, off + got);
    if (n <= 0) break;
    got += n;
  }
  const name = `part-${String(parts.length).padStart(5, '0')}.bin`;
  writeFileSync(resolve(staging, name), buf.subarray(0, got));
  hash.update(buf.subarray(0, got));
  parts.push(name);
  off += got;
  process.stdout.write(`\r${parts.length} parts, ${(off / 1048576).toFixed(1)} MiB`);
  if (got < want) break;
}
process.stdout.write('\n');

const version = 'v' + hash.digest('hex').slice(0, 16);
const versionDir = resolve(outDir, version);
if (existsSync(versionDir)) {
  // The same bytes are already published under this version, and the hash
  // covers the whole image, so the existing files are identical.
  rmSync(staging, { recursive: true, force: true });
} else {
  renameSync(staging, versionDir);
}

const manifest = {
  version,
  image: basename(image),
  size,
  chunkSize: CHUNK,
  parts,
};
writeFileSync(resolve(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`${outDir}: ${parts.length} parts, ${size} bytes (chunk ${chunkMB} MiB) in ${version}/`);

const older = readdirSync(outDir).filter((n) => /^v[0-9a-f]{16}$/.test(n) && n !== version);
if (older.length) {
  console.log(`note: ${older.join(', ')} is no longer referenced by the manifest and can be deleted`);
}
if (size > 900 * 1024 * 1024) {
  console.log(`note: ${(size / 1073741824).toFixed(2)} GiB is above GitHub Pages' ~1 GB site allowance`);
}
