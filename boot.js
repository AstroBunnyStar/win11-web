// Boots a real x86 machine inside the tab with v64 (x86/x86-64 to WebAssembly
// JIT). The page is static: one ES module, the v64 runtime in ./v64/, and a disk
// image served by ../../server.js.
//
//   /wasm/                                   bootdisk.img (harness self-test)
//   /wasm/?hda=../disks/win11.img            boot an installed BIOS/MBR disk
//   /wasm/?hda=../vbox/win11auto/win11auto.vdi&uefi=1      boot a UEFI/GPT disk
//                                            through OVMF, with a TPM 2.0
//   /wasm/?cdrom=../iso/win11.iso&uefi=1      boot an ISO through OVMF
//
// Windows 11 asks for four things this page now provides: UEFI (OVMF), a TPM
// 2.0 (libtpms behind the CRB interface), the x86-64-v2 CPU profile (SSSE3,
// SSE4.1/4.2, XSAVE - 24H2 and later refuse to run without it) and 4 GB of RAM.
// The emulator is wasm32, so only about 2 GB fits in its WebAssembly memory;
// v64 puts the rest in extended RAM above 4 GiB, which a 64-bit guest sees.
//
import { V86 } from './v64/build/libv86.mjs';

const q = new URLSearchParams(location.search);

// A disk under /disks/<name>.img may be stored as chunk files (make-chunks.mjs)
// because hosts like GitHub Pages refuse any file over 100 MB. disk-sw.js turns
// the chunks back into one range-addressable file; registration failure is
// harmless, the page then reads the image directly.
const swReady = (async () => {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return false;
  try {
    // updateViaCache: 'none' so the worker's own script is refetched rather
    // than served from the HTTP cache; the worker in turn refetches the chunk
    // manifest on every navigation.
    await navigator.serviceWorker.register(new URL('./disk-sw.js', import.meta.url), {
      scope: './',
      updateViaCache: 'none',
    });
    await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(r, 3000))]);
    return true;
  } catch (_) {
    return false;
  }
})();
// UEFI needs OVMF, which this build only runs on q35 (i440fx would also need
// qemu_compatible: true). SeaBIOS stays on i440fx unless q35 is asked for.
const uefi = q.get('uefi') === '1';
// A UEFI guest is almost always Windows, so give it Windows 11's 4 GB instead
// of the harness default; over 2 GB is split below.
const memMB = Math.max(32, Number(q.get('mem') || (uefi ? 4096 : 512)));
// Windows 11 24H2 needs x86-64-v2. `?cpu=x86-64-v1` asks for the plain
// baseline instead (an older Windows, or to compare).
const cpuLevel = q.get('cpu') || (uefi ? 'x86-64-v2' : null);
// Windows 11 requires a TPM 2.0, and OVMF measures the boot through it.
// `?tpm=0` runs OVMF without one.
const tpm = uefi && q.get('tpm') !== '0';
const machine = uefi || q.get('machine') === 'q35' ? 'q35' : 'i440fx';
const hda = q.get('hda');
const cdrom = q.get('cdrom');
// Disks served over HTTP are read in ranges on demand (async: true), so the
// tab never downloads a whole multi-GB image: only the sectors the guest
// asks for are fetched, in fixed_chunk_size pieces that are then cached.
// Guest writes stay in an in-memory overlay. async=0 forces one download.
const stream = q.get('async') !== '0';
const chunk = Math.max(512, Number(q.get('chunk') || 65536));
// Container formats are never read as raw: v86 parses the block map (by range)
// and maps guest sectors to file offsets. Detect them by extension so a plain
// ?hda=../vbox/win11/win11.vdi works.
const format = q.get('format') ||
  (hda && /\.(vdi|vhd|vhdx|qcow2|vmdk)$/i.test(hda.split('?')[0]) ? 'auto' : null);

const statusDot = document.querySelector('#status .dot');
const statusText = document.getElementById('statusText');
const configLine = document.getElementById('configLine');
const screenContainer = document.getElementById('screen_container');

function setStatus(state, text) {
  statusDot.className = 'dot' + (state === 'live' ? ' live' : state === 'err' ? ' err' : '');
  statusText.textContent = text;
}

const media = hda ? `disk ${hda}` : cdrom ? `cdrom ${cdrom}` : 'floppy bootdisk.img';
const readMode = hda || cdrom ? (stream ? `on demand, ${chunk / 1024} KB ranges` : 'whole file') : 'in memory';
const memInWasm = Math.min(memMB, 2048);
configLine.textContent =
  `cpu     : x86_64${cpuLevel ? ' ' + cpuLevel : ''} (JIT to WebAssembly)\n` +
  `machine : ${machine} + ${uefi ? 'OVMF (UEFI)' : 'SeaBIOS'}\n` +
  `memory  : ${memMB} MB` +
  (memMB > memInWasm ? ` (${memInWasm} in wasm + ${memMB - memInWasm} extended)\n` : '\n') +
  (tpm ? `tpm     : 2.0 (libtpms, CRB)\n` : '') +
  `media   : ${media}\n` +
  `reads   : ${readMode}` + (format ? `\nformat  : ${format}` : '');

const config = {
  wasm_path: './v64/build/v86.wasm',
  cpu_worker_url: './v64/build/cpu-worker.js',
  memory_size: Math.min(memMB, 2048) * 1024 * 1024,
  vram_size: 8 * 1024 * 1024,
  cpu_type: 'x86_64',
  machine_type: machine,
  acpi: true,
  // The HPET Windows' HAL wants for its clock timer; v64 only implements it on
  // q35, where the emulator also generates the matching ACPI table.
  hpet: machine === 'q35',
  graphics_adapter: 'bochs_vga',
  screen_container: screenContainer,
  autostart: true,
};

// Above 2 GB the remainder lives at 4 GiB and up (host-backed ArrayBuffers),
// where a 64-bit guest can reach it; see docs/x86-64.md in the v64 tree.
if (memMB > config.memory_size / 1048576) {
  config.extended_memory_size = (memMB - config.memory_size / 1048576) * 1024 * 1024;
}
if (cpuLevel) config.cpu_features = cpuLevel;
if (tpm) {
  // libtpms 0.10.2 compiled to WebAssembly, behind the CRB interface at
  // 0xFED40000; OVMF starts and measures through it, Windows' tpm.inf drives it.
  config.tpm = {
    version: '2.0',
    plugin_path: './v64/build/v86-tpm.js',
    wasm_path: './v64/build/libtpms.wasm',
  };
}

if (uefi) {
  // OVMF from the same build as the runtime; the variable store is writable in
  // memory only, so each reload starts from the same NVRAM.
  config.firmware = {
    type: 'uefi',
    code: { url: './v64/bios/ovmf-code.fd' },
    vars: { url: './v64/bios/ovmf-vars.fd' },
  };
} else {
  config.bios = { url: './v64/bios/seabios.bin' };
  config.vga_bios = { url: './v64/bios/vgabios.bin' };
}

const image = stream ? { async: true, fixed_chunk_size: chunk } : {};
if (format) image.format = format;

if (hda) config.hda = { url: hda, ...image };
else if (cdrom) config.cdrom = { url: cdrom, ...image };
else config.fda = { url: './bootdisk.img' };

// A chunked disk only exists behind disk-sw.js, so wait for the worker before
// the machine issues its first range request.
if (/\/disks\/[^/]+\.img$/.test((hda || cdrom || '').split('?')[0])) await swReady;

// A Windows disk is far too large for this repository, so it lives in object
// storage and disks.json names it (see README). When that URL is set, the
// header offers it; without it the page boots bootdisk.img as before.
if (!hda && !cdrom) {
  try {
    const r = await fetch(new URL('./disks.json', import.meta.url), { cache: 'no-store' });
    if (r.ok) {
      const cfg = await r.json();
      const win = cfg && cfg.windows11;
      if (win && typeof win.url === 'string' && /^https?:\/\//.test(win.url)) {
        const btn = document.createElement('button');
        btn.textContent = win.label || 'Boot Windows 11 disk';
        btn.title = `Boot the installed disk from ${new URL(win.url).host}`;
        btn.addEventListener('click', () => {
          location.search = '?' + new URLSearchParams({ hda: win.url, uefi: '1' });
        });
        document.querySelector('header').insertBefore(btn, document.getElementById('status'));
      }
    }
  } catch (_) {
    /* no disk configured - the built-in boot sector still boots */
  }
}

let emulator;
try {
  emulator = new V86(config);
  // Debug handle: inspect the machine from the console (instruction counter,
  // screen mode, disk buffers). Harmless and useful when the guest misbehaves.
  window.__v86 = emulator;
} catch (err) {
  setStatus('err', 'Could not start: ' + (err && err.message ? err.message : err));
  throw err;
}

const on = (name, fn) => {
  try {
    emulator.add_listener(name, fn);
  } catch (_) {
    /* unknown event name in this build - harmless */
  }
};

on('emulator-ready', () => setStatus('live', 'Machine running'));
on('emulator-started', () => setStatus('live', 'Machine running'));
// A disk outside this origin only loads if its host answers CORS and Range.
const remoteDisk = (() => {
  try {
    return new URL(hda || cdrom || '', location.href).origin !== location.origin;
  } catch (_) {
    return false;
  }
})();
on('download-error', (e) => {
  const what = (e && (e.file_name || e.url)) || 'image';
  const hint = remoteDisk ? ` (the disk host must allow ${location.origin} with CORS and Range)` : '';
  setStatus('err', `Could not load ${what}${hint}`);
});
on('screen-set-mode', () => {
  if (statusDot.className.indexOf('live') === -1) setStatus('live', 'Machine running');
});

document.getElementById('btnReset').addEventListener('click', () => {
  try {
    emulator.restart();
    setStatus('', 'Resetting…');
  } catch (_) {}
});

document.getElementById('btnCad').addEventListener('click', () => {
  try {
    emulator.send_ctrl_alt_del();
  } catch (_) {}
});

screenContainer.addEventListener('click', () => screenContainer.focus());
