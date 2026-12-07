# Windows 11 in a browser tab

A real x86-64 PC emulated in WebAssembly and running in the page. The CPU is
compiled to wasm while it runs ([v64](https://github.com/speedyHKjournalist/v64),
an x86-64 fork of v86); there is no server-side machine and no video stream.
This repository is the static site, so it can be served from GitHub Pages.

Open the page: the machine boots `bootdisk.img`, a real BIOS boot sector that
proves the emulator, BIOS, VGA and keyboard all work.

## Windows 11

Windows 11 needs four things, and this build provides all four:

| Requirement | Implementation |
| --- | --- |
| UEFI | OVMF (`uefi=1`, q35 machine) |
| TPM 2.0 | libtpms 0.10.2 compiled to wasm, behind the CRB interface |
| `x86-64-v2` CPU | SSSE3, SSE4.1/4.2, XSAVE |
| 4 GB RAM | 2 GB in wasm plus host-backed RAM above 4 GiB |

The guest disk is **not in this repository**. The installed image is 15.4 GB;
GitHub rejects any file over 100 MB and gives a whole site about 1 GB. To boot
Windows, put a disk under `disks/` as content-addressed chunks:

```bash
node make-chunks.mjs win11.vhd disks/win11 45
# then open:  ?hda=./disks/win11.img&uefi=1
```

The emulator reads disks with HTTP Range requests, so only the sectors the
guest actually asks for are downloaded; guest writes stay in an in-memory
overlay. A service worker (`disk-sw.js`) stitches the chunk files back into one
range-addressable file. Chunk URLs are namespaced by a SHA-256 of the whole
image (`disks/win11/v<hash>/part-NNNNN.bin`), so a rebuilt disk can never be
served from a stale cached part; only `manifest.json` changes between builds
and it is fetched with `cache: 'no-store'`.

Container formats (VDI, VHD, VHDX, QCOW2, VMDK) are mapped through their block
tables, so a raw `.vhd` works directly.

## Status

The Windows 11 installer boots through OVMF, Windows Boot Manager runs
`winload`, which performs 1,247 AHCI reads (106,554,880 bytes) and hands off to
the kernel. The kernel then spins forever in a 28-byte loop at kernel RVA
`0x14609c`-`0x1460b8`, before initialising any driver: no further disk I/O, no
I/O-port traffic, and the screen stays on the TianoCore text. Disk, TPM, host
clock, CPU feature level (v1/v2/v3), chipset (q35/i440fx) and core count were
each varied without changing the wedge.

**The page and the machine are real; Windows 11 does not boot yet.**

## Page options

| Query | Meaning |
| --- | --- |
| `?hda=URL` | attach `URL` as the hard disk (range-read) |
| `?cdrom=URL` | boot from an ISO (range-read) |
| `?uefi=1` | OVMF firmware, q35 machine, TPM 2.0, 4 GB, `x86-64-v2` |
| `?mem=8192` | more guest RAM (above 2 GB is host-backed) |
| `?tpm=0` | no TPM |
| `?cpu=x86-64-v1` | baseline CPU profile |
| `?machine=q35` | q35 with SeaBIOS |
| `?async=0` | download the whole image instead of reading ranges |
| `?chunk=1048576` | range size in bytes (default 64 KB) |

## Local preview

GitHub Pages cannot send `COOP`/`COEP`, so the machine runs single-threaded
there. `server.js` in the main project sends those headers for a local
threaded run and serves byte ranges:

```bash
node server.js          # http://127.0.0.1:8710
```

## Files

| Path | Purpose |
| --- | --- |
| `index.html`, `boot.js` | the page and the machine configuration |
| `v64/` | the v64 runtime: `v86.wasm`, libv86, OVMF, SeaBIOS, TPM plugin |
| `bootdisk.img` | 1.4 MB BIOS boot sector used as the self-test |
| `disk-sw.js` | service worker that presents chunk files as one disk |
| `make-chunks.mjs` | splits a disk image into content-addressed chunks |

The v64 runtime is vendored from
[speedyHKjournalist/v64](https://github.com/speedyHKjournalist/v64).
