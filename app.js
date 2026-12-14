import { ESPLoader, Transport } from "./vendor/esptool-js-0.7.1.js";
import { BOARDS, PRESETS } from "./boards.js";
import { md5hex } from "./md5.js";
import { readDfuPackage, touch1200, dfuFlash } from "./nrfdfu.js";

const REPO = "dt267/MeshCore-Low-Power-Firmware";
const APP_ADDR = 0x10000;
const ROLES = { companion_radio: "Companion", repeater: "Repeater", room_server: "Room server", sensor: "Sensor" };
const NAME_RE = /^(.+?)_(companion_radio|repeater|room_server|sensor)((?:_[a-z0-9]+)*)_(v\d[\w.]*?_\d+)(_merged)?\.(bin|uf2|zip)$/;

const $ = (id) => document.getElementById(id);
const st = {
  releases: [],       // the 5 newest installable releases
  release: null,      // the chosen one: { tag, title, pre, assets: [{name, board, role, variant, merged, ext}] }
  port: null, transport: null, loader: null, chip: null, ready: false,   // ready: connected and checked
  board: null, role: null, mode: "full", ownFile: null,
};

function log(msg) { $("log").textContent += "\n" + msg; $("log").scrollTop = 1e9; }
function setBar(p) { $("bar").style.width = Math.round(p) + "%"; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cstr = (b) => new TextDecoder().decode(b.slice(0, b.indexOf(0) < 0 ? b.length : b.indexOf(0)));

// ---- release catalog -------------------------------------------------------

function parseAssets(list) {
  const assets = [];
  for (const a of list) {
    const m = NAME_RE.exec(a.name);
    // Only what the page installs: merged ESP32 images (Full install and Update), nRF52 .zip DFU
    // packages, and nRF52 .uf2 for drag and drop.
    if (m && (m[5] || m[6] === "uf2" || m[6] === "zip")) assets.push({ name: a.name, board: m[1], role: m[2], variant: m[3].replace(/^_/, ""), merged: !!m[5], ext: m[6] });
  }
  return assets;
}

// The newest releases the page can install: with a merged ESP32 image or an nRF52 package.
async function loadReleases() {
  try {
    const r = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=10`);
    if (!r.ok) throw new Error(`GitHub API ${r.status}`);
    st.releases = (await r.json())
      .filter((j) => !j.draft)
      .map((j) => ({ tag: j.tag_name, title: (j.name || j.tag_name).replace(/^MeshCore[ -]low[ -]power\s*-?\s*/i, ""), pre: j.prerelease, assets: parseAssets(j.assets) }))
      .filter((rel) => rel.assets.length);
    if (!st.releases.length) throw new Error("no installable release");
    // GitHub's "latest": the newest release that is not a pre-release.
    const latest = st.releases.find((rel) => !rel.pre) || st.releases[0];
    // About a month of weekly releases; older ones install as an own file from the Releases page.
    st.releases = st.releases.slice(0, 5);
    if (!st.releases.includes(latest)) st.releases.push(latest);
    const sel = $("relSel");
    sel.replaceChildren(...st.releases.map((rel) =>
      new Option(rel.title + (rel === latest ? " (latest)" : rel.pre ? " (pre-release)" : ""), rel.tag)));
    sel.value = latest.tag;
    sel.onchange = () => { st.release = st.releases.find((rel) => rel.tag === sel.value); render(); };
    st.release = latest;
    $("relRow").classList.remove("hidden");
    $("relInfo").classList.add("hidden");
  } catch (e) {
    $("relInfo").textContent = `Could not load the releases (${e.message}). You can still flash your own file.`;
    st.release = { tag: null, assets: [] };
  }
  render();
}

const boardInfo = (b) => BOARDS[b] || { name: b.replace(/_/g, " "), chip: null };
// serve.py proxies /fw locally; the hosted page goes through the Cloudflare Worker (worker.js).
const PROXY = location.hostname === "localhost" ? "" : "https://lpf-flasher.77-aeries-mosaic.workers.dev";
const NRF_VIDS = [0x239A, 0x2886];
const isNrf = (b) => boardInfo(b).chip === "nRF52840" || (st.release?.assets || []).some((a) => a.board === b && a.ext === "uf2");
function boardMatches(b) {
  if (!st.chip) return true;
  if (st.chip === "nRF52840" || isNrf(b)) return st.chip === "nRF52840" && isNrf(b);
  const c = boardInfo(b).chip;
  return c === null || c === st.chip;
}

function roleKey(a) { return a.role + (a.variant ? "_" + a.variant : ""); }
function roleLabel(k) {
  const [r, ...v] = k.split(/_(?=[a-z0-9]+$)/);
  const base = ROLES[k] || ROLES[r] || k;
  return ROLES[k] ? base : `${base} (${v.join(" ").toUpperCase()})`;
}

// ---- rendering -------------------------------------------------------------

function pill(label, pressed, onClick) {
  const b = document.createElement("button");
  b.className = "pill"; b.type = "button"; b.textContent = label;
  b.setAttribute("aria-pressed", pressed ? "true" : "false");
  b.onclick = onClick;
  return b;
}

function render() {
  const assets = st.release?.assets || [];
  let boards = [...new Set(assets.map((a) => a.board))];
  boards.sort((a, b) => boardInfo(a).name.localeCompare(boardInfo(b).name));
  if (st.board && !boards.includes(st.board)) st.board = null;
  const sel = $("boards"), opt = (v, t) => Object.assign(document.createElement("option"), { value: v, textContent: t });
  const groups = [...new Set(boards.map((b) => boardInfo(b).chip))].map((chip) => {
    const g = Object.assign(document.createElement("optgroup"), { label: chip || "Other" });
    g.append(...boards.filter((b) => boardInfo(b).chip === chip).map((b) => opt(b, boardInfo(b).name)));
    return g;
  });
  sel.replaceChildren(Object.assign(opt("", "Choose a board…"), { disabled: true }), ...groups);
  sel.value = st.board || "";
  sel.onchange = async () => {
    const b = sel.value; st.board = b; st.role = null;
    if (st.ready && !boardMatches(b)) { log(`The connected ${st.chip} does not fit ${boardInfo(b).name}.`); await disconnect(true); }
    render();
  };
  $("connectHint").textContent = "Plug in over USB and press Connect. If no port shows up, " + (!st.board ? "double-press RESET (nRF52) or hold BOOT while pressing RESET (ESP32)."
    : isNrf(st.board) ? "double-press RESET." : "hold BOOT while pressing RESET.");

  const roleKeys = st.board ? [...new Set(assets.filter((a) => a.board === st.board).map(roleKey))] : [];
  if (st.role && !roleKeys.includes(st.role)) st.role = null;
  if (!st.role && roleKeys.length) st.role = roleKeys.includes("companion_radio") ? "companion_radio" : roleKeys[0];
  $("roles").replaceChildren(...roleKeys.map((k) => pill(roleLabel(k), k === st.role, () => { st.role = k; render(); })));

  const nrf = nrfTarget();
  $("ownInfo").textContent = st.ownFile ? st.ownFile.info : "";
  $("modeBox").classList.toggle("hidden", nrf);
  $("modes").replaceChildren(
    pill("Full install (erase)", st.mode === "full", () => { st.mode = "full"; render(); }),
    pill("Update (keep settings)", st.mode === "update", () => { st.mode = "update"; render(); }),
  );

  const full = st.mode === "full";
  $("netSec").classList.toggle("hidden", !nrf && !full);
  $("netStep").textContent = nrf ? "Step 3" : "Step 3 · Full install only";
  $("installStep").textContent = nrf || full ? "Step 4" : "Step 3";

  const asset = pickAsset();
  $("modeNote").classList.toggle("warn", ownFileClash());
  if (nrf) {
    const uf2 = (st.release?.assets || []).find((a) => a.board === st.board && roleKey(a) === st.role && a.ext === "uf2");
    $("modeNote").style.whiteSpace = "normal";
    $("modeNote").textContent = "Installs through the board's bootloader and keeps settings. " + clashText();
    if (uf2) {
      const a = Object.assign(document.createElement("a"), { href: "#", textContent: `Or download ${uf2.name}` });
      a.onclick = (e) => { e.preventDefault(); downloadUf2(uf2); };
      $("modeNote").append(a, " and copy it onto the USB drive that appears after a double-press of RESET.");
    }
  } else {
    const modeText = full
      ? "Erases the whole flash, then installs the firmware. For a first install or when coming from other firmware."
      : "Writes only the app at 0x10000 and keeps settings and contacts. Only for a device already running this firmware.";
    $("modeNote").style.whiteSpace = "pre-line";
    $("modeNote").textContent = modeText + (ownFileClash() ? "\n" + clashText() : "");
  }

  const btn = $("installBtn");
  const label = st.ownFile ? st.ownFile.name : asset?.name;
  btn.textContent = label ? `Install ${label}` : "Install";
  btn.disabled = !st.ready || !label || ownFileClash();
}

const nrfTarget = () => (st.board ? isNrf(st.board) : st.chip === "nRF52840");
// An app-only file has no bootloader or partition table, so it cannot follow a full erase.
function ownFileClash() {
  if (!st.ownFile) return false;
  if ((st.board || st.chip) && st.ownFile.zip !== nrfTarget()) return true;
  return !st.ownFile.zip && !st.ownFile.merged && st.mode === "full";
}
function clashText() {
  if (!ownFileClash()) return "";
  if (st.ownFile.zip !== nrfTarget()) return st.ownFile.zip ? "A .zip DFU package is for nRF52 boards only." : "nRF52 boards take a .zip DFU package, not a .bin.";
  return "Full install cannot use this file: it is app only, with no bootloader or partition table. Choose Update, or pick a _merged.bin file.";
}

function pickAsset() {
  if (!st.board || !st.role) return null;
  const list = st.release.assets.filter((a) => a.board === st.board && roleKey(a) === st.role);
  if (isNrf(st.board)) return list.find((a) => a.ext === "zip") || null;
  // Update also takes the merged image: its partition table is compared with the device's.
  return list.find((a) => a.ext === "bin" && a.merged) || null;
}

// ---- image checks -----------------------------------------------------------

function inspectImage(data) {
  if (data.length < 0x100 || data[0] !== 0xE9) throw new Error("Not an ESP32 firmware image (no 0xE9 header).");
  const chipId = data[12] | (data[13] << 8);
  const merged = data.length > 0x8002 && data[0x8000] === 0xAA && data[0x8001] === 0x50;
  return { chipId, merged };
}

const PT_ADDR = 0x8000, PT_SIZE = 0xC00, OTADATA_ADDR = 0xE000, OTADATA_SIZE = 0x2000;

// esptool-js 0.7.1 readFlash leaves the stub's 16-byte MD5 packet unread, which shifts every later
// reply by one packet (seen as hangs and SLIP errors on native USB): read it here.
async function readFlash(addr, len) {
  const data = await st.loader.readFlash(addr, len);
  await st.transport.read(1000).catch(() => {});
  return data;
}

// The app0 (ota_0) and otadata entries of a partition table image.
function parseTable(t) {
  const dv = new DataView(t.buffer, t.byteOffset);
  let app0 = null, otadata = null;
  for (let o = 0; o + 32 <= t.length && t[o] === 0xAA && t[o + 1] === 0x50; o += 32) {
    const e = { type: t[o + 2], sub: t[o + 3], offset: dv.getUint32(o + 4, true), size: dv.getUint32(o + 8, true) };
    if (e.type === 0 && e.sub === 0x10) app0 = e;
    if (e.type === 1 && e.sub === 0) otadata = e;
  }
  return { app0, otadata };
}

function appDesc(buf) {
  // esp_app_desc_t sits right after the image and first segment headers.
  const dv = new DataView(buf.buffer, buf.byteOffset);
  if (buf[0] !== 0xE9 || dv.getUint32(0x20, true) !== 0xABCD5432) return null;
  return { version: cstr(buf.slice(0x30, 0x50)), project: cstr(buf.slice(0x50, 0x70)) };
}

const CHIP_IDS = { 0: "ESP32", 2: "ESP32-S2", 5: "ESP32-C3", 9: "ESP32-S3", 12: "ESP32-C2", 13: "ESP32-C6", 16: "ESP32-H2" };
const FW_TYPES = { c: "Companion", r: "Repeater", o: "Room server", s: "Sensor" };

// App version "<hash>:<type letter>:<variant>", set by the firmware's CMakeLists.txt (PROJECT_VER).
const LPF_VER = /^[0-9a-f]{8}:([cros]):(.+)$/;
function describeApp(d) {
  if (!d) return "no firmware";
  const m = LPF_VER.exec(d.version);
  return m ? `${FW_TYPES[m[1]]} for ${m[2]}` : `${d.project} ${d.version} (not this firmware)`;
}

function describeImage(data, img) {
  const app = img.merged ? data.subarray(APP_ADDR) : data;
  const kind = img.merged ? "Merged image" : "App only";
  return `${kind} · ${CHIP_IDS[img.chipId] || "chip id " + img.chipId} · ${describeApp(appDesc(app))}`;
}

// ---- connect -----------------------------------------------------------------

// RTC_CNTL registers from esptool (targets/esp32s3.py, esp32c3.py): wdtConfig0, wdtProtect, swdConf, swdProtect.
const WDT_REGS = {
  "ESP32-S3": [0x60008098, 0x600080B0, 0x600080B4, 0x600080B8],
  "ESP32-C3": [0x60008090, 0x600080A8, 0x600080AC, 0x600080B0],
};

// Over USB-Serial-JTAG the RTC and super watchdogs keep running in download mode and reset the chip
// within seconds of idling (e.g. while the firmware downloads). esptool disables them; esptool-js
// 0.7.1 does so only for the ESP32-P4.
async function disableWatchdogs() {
  const info = st.port.getInfo();
  const regs = WDT_REGS[st.chip];
  if (!regs || info.usbVendorId !== 0x303A || info.usbProductId !== 0x1001) return;
  const [cfg0, wprot, swd, swdProt] = regs;
  await st.loader.writeReg(wprot, 0x50D83AA1);
  await st.loader.writeReg(cfg0, 0);
  await st.loader.writeReg(wprot, 0);
  await st.loader.writeReg(swdProt, 0x8F1D312A);
  await st.loader.writeReg(swd, ((await st.loader.readReg(swd)) | 0x80000000) >>> 0);
  await st.loader.writeReg(swdProt, 0);
}

const terminal = { clean() {}, writeLine(s) { log(s); }, write(s) { log(s); } };

async function connect() {
  if (st.ready || st.loader) return disconnect();
  $("connectBtn").disabled = true;
  try {
    st.port = await navigator.serial.requestPort();
    const vid = st.port.getInfo().usbVendorId;
    if (st.board && NRF_VIDS.includes(vid) !== isNrf(st.board)) throw new Error(`This port is not a ${boardInfo(st.board).name}: pick another port or another board.`);
    if (NRF_VIDS.includes(vid)) {
      // The nRF52 app speaks no bootloader protocol: Install restarts it into DFU mode.
      st.chip = "nRF52840";
      $("fChip").textContent = st.chip;
      // Flash size and the app at 0x10000 are ESP32 facts.
      ["fFlash", "fApp"].forEach((k) => $(k).parentElement.classList.add("hidden"));
      $("facts").classList.remove("hidden");
      $("connectHint").classList.add("hidden");
      $("connectBtn").textContent = "Disconnect";
      st.ready = true;
      log("Connected to an nRF52 board.");
      $("connectBtn").disabled = false;
      return render();
    }
    st.transport = new Transport(st.port, false);
    st.loader = new ESPLoader({ transport: st.transport, baudrate: 460800, romBaudrate: 115200, terminal,
      // Chrome's default 255-byte read buffer overruns on native USB and esptool-js drops the bytes.
      serialOptions: { bufferSize: 65536 } });
    $("log").textContent = "Connecting…";
    await st.loader.main();
    st.chip = st.loader.chip.CHIP_NAME;
    if (st.board && !boardMatches(st.board)) throw new Error(`This device has an ${st.chip}, not the chip of ${boardInfo(st.board).name}: pick another port or another board.`);
    await disableWatchdogs();
    const size = await st.loader.detectFlashSize();
    const head = await readFlash(APP_ADDR, 0x100);
    const d = appDesc(head);
    $("fChip").textContent = st.chip;
    $("fFlash").textContent = size || "unknown";
    ["fFlash", "fApp"].forEach((k) => $(k).parentElement.classList.remove("hidden"));
    $("fApp").textContent = describeApp(d);
    $("facts").classList.remove("hidden");
    $("connectHint").classList.add("hidden");
    $("connectBtn").textContent = "Disconnect";
    st.ready = true;
    log("Connected.");
  } catch (e) {
    log("Connect failed: " + (e.message || e));
    await disconnect(true);
  }
  $("connectBtn").disabled = false;
  render();
}

async function disconnect(quiet) {
  try { if (st.transport) await st.transport.disconnect(); } catch (_) {}
  st.transport = st.loader = st.chip = st.port = null;
  st.ready = false;
  $("facts").classList.add("hidden");
  $("connectHint").classList.remove("hidden");
  $("connectBtn").textContent = "Connect";
  if (!quiet) log("Disconnected.");
  render();
}

// ---- install -----------------------------------------------------------------

async function fetchAsset(a) {
  log(`Downloading ${a.name}…`);
  const r = await fetch(`${PROXY}/fw/${encodeURIComponent(st.release.tag)}/${encodeURIComponent(a.name)}`);
  if (!r.ok) throw new Error(`Download failed: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

// The epoch is filled in at send time: the first boot can take 20 s.
const TIME_CMD = "time";

// The firmware keeps a fixed offset: a DST change needs a new install or the app.
function clockCmds() {
  const off = -new Date().getTimezoneOffset();
  const a = Math.abs(off);
  const tz = `${off < 0 ? "-" : "+"}${Math.floor(a / 60)}:${String(a % 60).padStart(2, "0")}`;
  return [`set tz.offset ${tz}`, TIME_CMD];
}
const isClockCmd = (c) => c === TIME_CMD || c.startsWith("set tz.offset ");

function radioCmds() {
  const f = $("freq").value.trim(), bw = $("bw").value.trim(), sf = $("sf").value.trim(), cr = $("cr").value.trim();
  const cmds = [];
  if (f || bw || sf || cr) {
    const fv = +f, bv = +bw, sv = +sf, cv = +cr;
    if (!(fv >= 150 && fv <= 2500 && bv > 0 && sv >= 5 && sv <= 12 && cv >= 5 && cv <= 8 && Number.isInteger(sv) && Number.isInteger(cv)))
      throw new Error("LoRa settings: frequency 150-2500 MHz, SF 5-12, CR 5-8, and a bandwidth are needed.");
    cmds.push(`set radio ${f},${bw},${sf},${cr}`);
  }
  const h = +$("hash").value;
  if (h) cmds.push(`set path.hash.mode ${h - 1}`);
  return cmds;
}

async function install() {
  const asset = pickAsset();
  if (nrfTarget()) return installNrf(asset);
  $("installBtn").disabled = $("connectBtn").disabled = true;
  $("retryRow").classList.add("hidden");
  setBar(0);
  try {
    const full = st.mode === "full";
    const cmds = [...(full ? radioCmds() : []), ...clockCmds()];
    const file = st.ownFile ? st.ownFile.data : await fetchAsset(asset);
    const img = inspectImage(file);
    if (img.chipId !== st.loader.chip.IMAGE_CHIP_ID) throw new Error(`This file is built for another chip (image chip id ${img.chipId}, device ${st.chip}).`);
    if (full && !img.merged) throw new Error("Full install needs a merged image.");
    let data = file, addr = 0, extra = [];
    if (!full) {
      // Every partition table of this firmware has otadata at 0xE000 and app0 at 0x10000.
      let app0Size = Infinity;
      if (img.merged) {
        const imgTable = file.subarray(PT_ADDR, PT_ADDR + PT_SIZE);
        const devMd5 = await st.loader.flashMd5sum(PT_ADDR, PT_SIZE);
        if (devMd5 !== md5hex(imgTable)) throw new Error("The device's partition table differs from this firmware's, so it runs other firmware or a build for another board: use Full install.");
        app0Size = parseTable(imgTable).app0?.size ?? Infinity;
        // Update with a merged file writes only its app part.
        data = file.subarray(APP_ADDR);
      } else {
        log("App-only file: the device's partition table is not checked.");
      }
      if (data[0] !== 0xE9) throw new Error("No app image at 0x10000 in this file.");
      if (data.length > app0Size) throw new Error("This app is larger than the app0 partition: use Full install.");
      addr = APP_ADDR;
      // An OTA over WiFi may have made app1 the boot partition; blank otadata makes the bootloader start app0.
      extra = [{ data: new Uint8Array(OTADATA_SIZE).fill(0xFF), address: OTADATA_ADDR }];
    }
    const files = [{ data, address: addr }, ...extra];
    log(full ? "Erasing the whole flash…" : "Writing the app only, settings kept.");
    // Like esptool: the loader computes the MD5 of what it wrote and esptool-js compares it with the file's.
    await st.loader.writeFlash({
      fileArray: files,
      flashMode: "keep", flashFreq: "keep", flashSize: "keep",
      eraseAll: full, compress: true,
      calculateMD5Hash: md5hex,
      reportProgress: (i, w, t) => { if (i === 0) setBar((w / t) * 100); },
    });
    log("Verified: the flash MD5 matches the file.");
    setBar(100);
    log("Rebooting…");
    // esptool-js 0.7.1 HardReset only releases RTS and never asserts it, so the chip is not reset.
    // DTR low keeps GPIO0 high (normal boot) on both USB-Serial-JTAG and a UART auto-reset circuit.
    log("Hard resetting…");
    await st.transport.setDTR(false);
    await st.transport.setRTS(true);
    await new Promise((r) => setTimeout(r, 200));
    await st.transport.setRTS(false);
    await new Promise((r) => setTimeout(r, 200));
    await st.transport.disconnect().catch(() => {});
    st.transport = st.loader = null;
    st.ready = false;
    await applySettings(cmds, false, full ? 90000 : 15000);
  } catch (e) {
    log("Error: " + (e.message || e));
  }
  $("connectBtn").disabled = false;
  if (!st.loader) { st.chip = null; $("facts").classList.add("hidden"); $("connectHint").classList.remove("hidden"); $("connectBtn").textContent = "Connect"; }
  render();
}

// ---- nRF52 ---------------------------------------------------------------------------

async function downloadUf2(asset) {
  const data = await fetchAsset(asset);
  const url = URL.createObjectURL(new Blob([data]));
  Object.assign(document.createElement("a"), { href: url, download: asset.name }).click();
  log("Saved. Double-press RESET and copy the file onto the USB drive that appears.");
}

// A new USB device needs its own permission, which only a click can give.
function pickBootloaderPort(vid) {
  return new Promise((resolve) => {
    $("blRow").classList.remove("hidden");
    log('The bootloader did not show up. If the device did not restart, double-press RESET. Then press "Pick the bootloader port".');
    $("blBtn").onclick = async () => {
      try {
        const p = await navigator.serial.requestPort({ filters: [{ usbVendorId: vid }] });
        $("blRow").classList.add("hidden");
        resolve(p);
      } catch (_) { log("No port picked."); }
    };
  });
}

async function installNrf(asset) {
  if ((!asset && !st.ownFile) || !st.port) return;
  $("installBtn").disabled = $("connectBtn").disabled = true;
  setBar(0);
  $("retryRow").classList.add("hidden");
  try {
    const cmds = [...radioCmds(), ...clockCmds()];
    const pkg = await readDfuPackage(st.ownFile ? st.ownFile.data : await fetchAsset(asset));
    const vid = st.port.getInfo().usbVendorId;
    log("Restarting the device into its bootloader…");
    // The port is gone if the firmware already dropped USB; the search below still finds the bootloader.
    try { await touch1200(st.port); } catch (_) {}
    let port = null;
    for (let t = 0; t < 20 && !port; t++) {
      for (const p of [st.port, ...(await navigator.serial.getPorts())]) {
        if (p.getInfo().usbVendorId !== vid) continue;
        try { await p.open({ baudRate: 115200 }); await p.close(); port = p; break; } catch (_) {}
      }
      if (!port) await sleep(250);
    }
    port = port || await pickBootloaderPort(vid);
    await dfuFlash(port, pkg, (f) => setBar(f * 100), log);
    setBar(100);
    log("The device restarts into the new firmware.");
    $("blRow").classList.add("hidden");
    // st.port is still the application port, so the rebooted device is found by its VID/PID.
    await applySettings(cmds, false, 15000);
  } catch (e) {
    log("Error: " + (e.message || e));
  }
  $("blRow").classList.add("hidden");
  st.ready = false; st.chip = null;
  $("facts").classList.add("hidden"); $("connectHint").classList.remove("hidden");
  $("connectBtn").textContent = "Connect"; $("connectBtn").disabled = false;
  render();
}

// ---- settings over the boot serial window ----------------------------------------

async function openRebootedPort(ask) {
  const info = st.port?.getInfo() || {};
  if (ask) return navigator.serial.requestPort({ filters: info.usbVendorId ? [{ usbVendorId: info.usbVendorId }] : [] });
  // Native USB (USB-Serial-JTAG) re-enumerates on reset; a UART bridge keeps the same port.
  for (let t = 0; t < 40; t++) {
    for (const p of await navigator.serial.getPorts()) {
      const i = p.getInfo();
      if (i.usbVendorId === info.usbVendorId && i.usbProductId === info.usbProductId) {
        try { await p.open({ baudRate: 115200 }); return p; } catch (_) {}
      }
    }
    await sleep(250);
  }
  return null;
}

// Any reply line after the "ver" echo proves the CLI reads, even "unknown cmd" from merged sends.
const VER_REPLY = /\S[^\r\n]*\r?\n/;

async function applySettings(cmds, ask, bootMs) {
  st.pendingCmds = cmds; st.pendingBootMs = bootMs;
  log("Waiting for the device to boot…");
  let port = await openRebootedPort(ask);
  if (port && ask) await port.open({ baudRate: 115200 });
  if (!port) return needRetry("The port did not come back.");
  st.port = port;
  const reader = port.readable.getReader();
  const writer = port.writable.getWriter();
  let text = "";
  let stop = false;
  const pump = (async () => {
    try { while (!stop) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); } } catch (_) {}
  })();
  const send = (s) => writer.write(new TextEncoder().encode(s + "\r"));
  let ok = true, cliSilent = false;
  try {
    // Send nothing until the ROM boot log goes quiet: native USB ESP32 boots twice after a reset.
    const cliAnswers = async () => {
      const bootMark = text.length;
      let seen = -1, quietFrom = Date.now();
      const bootLogUntil = Date.now() + 10000;
      while (Date.now() < bootLogUntil) {
        if (text.length !== seen) { seen = text.length; quietFrom = Date.now(); }
        const entry = /entry 0x[0-9a-f]+\r?\n/i.test(text.slice(bootMark));
        if (Date.now() - quietFrom >= (entry ? 1000 : 3000)) break;
        await sleep(50);
      }
      // The first boot after an erase formats SPIFFS for up to 18 s before the CLI runs.
      const verMark = text.length;
      const verReply = () => { const out = text.slice(verMark); const e = out.indexOf("ver"); return e >= 0 && VER_REPLY.test(out.slice(e + 3)); };
      const until = Date.now() + bootMs;
      for (let n = 0; Date.now() < until && !verReply(); n++) {
        if (n === 0 || (n < 3 && !text.slice(verMark).includes("ver"))) await send("ver");
        const next = Math.min(until, Date.now() + 10000);
        while (Date.now() < next && !verReply()) await sleep(100);
      }
      return verReply();
    };
    cliSilent = !(await cliAnswers());
    // On native USB a reply can stay in the node until more input arrives: resend.
    for (const c of cliSilent ? [] : cmds) {
      let answered = false, sends = 0, first = null, sent = null, retryAt = 0;
      const mark = text.length;
      const until = Date.now() + 12000;
      log("> " + c);
      while (Date.now() < until && !answered) {
        const out = text.slice(mark);
        const echoed = sent !== null && out.lastIndexOf(sent) >= 0;
        if (sends === 0 || (sends < 3 && echoed && Date.now() >= retryAt)) {
          sent = c === TIME_CMD ? `time ${Math.floor(Date.now() / 1000)}` : c;
          if (first === null) first = sent;
          await send(sent); sends++; retryAt = Date.now() + 3000;
        }
        await sleep(100);
        const o = text.slice(mark);
        const echo = o.indexOf(first);
        const m = echo < 0 ? null : /(OK[^\r\n]*|\(?ERR[^\r\n]*|error[^\r\n]*|unknown[^\r\n]*)\r?\n/i.exec(o.slice(echo + first.length));
        if (m) { log("  " + m[1]); answered = true; if (!m[1].startsWith("OK")) ok = false; }
      }
      if (!answered) { ok = false; break; }
    }
  } finally {
    stop = true;
    await reader.cancel().catch(() => {});
    await pump;
    reader.releaseLock(); writer.releaseLock();
    await port.close().catch(() => {});
  }
  if (cliSilent) {
    // Only the clock was to be set: a node that takes no commands over USB is not an error.
    if (cmds.every(isClockCmd)) { log("Done. The clock was not set: this firmware takes no commands over USB."); $("retryRow").classList.add("hidden"); return; }
    return needRetry("No reply from the device.");
  }
  if (!ok && !/OK|ERR|error|unknown/i.test(text)) return needRetry("No reply from the device.");
  log(ok ? "Settings applied. Done." : "Some settings were refused, see above.");
  $("retryRow").classList.add("hidden");
}

function needRetry(why) {
  log(`${why} Press RESET on the device, then "Reconnect and apply settings". If it still does not answer, this firmware does not take settings over USB: set the radio in the app.`);
  $("retryRow").classList.remove("hidden");
}

// ---- wiring ---------------------------------------------------------------------

function fillPresets() {
  const sel = $("preset");
  sel.append(new Option("Keep firmware defaults", ""), new Option("Custom", "custom"));
  PRESETS.forEach((p, i) => sel.append(new Option(`${p.name} - ${p.freq} / ${p.bw} / SF${p.sf} / CR${p.cr}`, i)));
  sel.onchange = () => {
    const p = PRESETS[+sel.value];
    if (sel.value === "") { ["freq", "bw", "sf", "cr"].forEach((k) => ($(k).value = "")); $("hash").value = "0"; return; }
    if (!p) return;
    $("freq").value = p.freq; $("bw").value = p.bw; $("sf").value = p.sf; $("cr").value = p.cr;
    $("hash").value = String(p.hash);
  };
  ["freq", "bw", "sf", "cr"].forEach((k) => ($(k).oninput = () => (sel.value = "custom")));
}

$("ownFile").onchange = async (e) => {
  const f = e.target.files[0];
  st.ownFile = null;
  if (f) {
    const data = new Uint8Array(await f.arrayBuffer());
    try {
      if (/\.zip$/i.test(f.name)) {
        const pkg = await readDfuPackage(data);
        st.ownFile = { name: f.name, data, zip: true, info: `nRF52 DFU package, ${pkg.firmware.length} bytes of firmware` };
      } else {
        const img = inspectImage(data);
        // The post-install commands and the Update checks only fit this firmware.
        const desc = appDesc(img.merged ? data.subarray(APP_ADDR) : data);
        const pickHint = " Pick a .bin from a MeshCore Low Power Firmware release.";
        if (!desc) throw new Error("no firmware app in this file." + pickHint);
        if (!LPF_VER.test(desc.version)) throw new Error("this is not MeshCore Low Power Firmware." + pickHint);
        st.ownFile = { name: f.name, data, zip: false, merged: img.merged, info: describeImage(data, img) };
        if (!img.merged) st.mode = "update";
      }
    }
    catch (err) { log(`${f.name}: ${err.message}`); e.target.value = ""; }
  }
  render();
};

if (!("serial" in navigator)) { $("noSerial").classList.remove("hidden"); $("connectBtn").disabled = true; }
$("connectBtn").onclick = connect;
$("installBtn").onclick = install;
$("retryBtn").onclick = () => applySettings(st.pendingCmds, true, Math.max(st.pendingBootMs, 30000)).catch((e) => log("Error: " + e.message));
fillPresets();
loadReleases();
