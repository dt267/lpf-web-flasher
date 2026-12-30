import { ESPLoader, Transport } from "./vendor/esptool-js-0.7.1.js";
import { BOARDS, PRESETS, boardsReported } from "./boards.js";
import { md5hex } from "./md5.js";
import { readDfuPackage, touch1200, dfuFlash } from "./nrfdfu.js";
import { openLink, openFirmware, sameDevice, readBackup, writeBackup, backupKind, backupFits } from "./backup.js";

const REPO = "dt267/MeshCore-Low-Power-Firmware";
const APP_ADDR = 0x10000;
const ROLES = { companion_radio: "Companion", repeater: "Repeater", room_server: "Room server", sensor: "Sensor" };
const NAME_RE = /^(.+?)_(companion_radio|repeater|room_server|sensor)((?:_[a-z0-9]+)*)_(v\d[\w.]*?_\d+)(_merged)?\.(bin|uf2|zip)$/;

const $ = (id) => document.getElementById(id);
const st = {
  releases: [],       // the 5 newest installable releases
  release: null,      // the chosen one: { tag, title, pre, assets: [{name, board, role, variant, merged, ext}] }
  port: null,         // the device's port, from Connect to Disconnect
  link: null,         // the open link to its firmware, kept alive; null while it does not answer
  search: null,       // the running search for that link
  busy: null,         // "install" or "backup" while one runs
  autoBoard: false,   // the board was chosen by the device's answer, not by the user
  tag: null,          // { device, firmware } as the connected device names itself
  reported: [],       // the boards the firmware's own answer fits
  transport: null, loader: null, chip: null,   // chip: nRF52 at Connect, ESP32 from Install on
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
    // Only what the page installs or offers: merged .bin, nRF52 .zip and .uf2.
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
  if (!st.chip) return !st.port || !isNrf(b);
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
    const b = sel.value; st.board = b; st.role = null; st.autoBoard = false;
    if (st.port && !boardMatches(b)) { await disconnect(); connSay(`Disconnected. Your device is not a ${boardInfo(b).name}.`); }
    render();
  };
  // The bootloader has no console, so that way in is offered on the install tab alone.
  const boot = !st.board || $("panInstall").classList.contains("hidden") ? ""
    : "\nDevice not in the list? " + (isNrf(st.board) ? "Press RESET twice quickly, then press Connect again."
      : "Hold the BOOT (or PRG) button, press RESET, then press Connect again.");
  $("connectHint").textContent = "Plug the device into USB, press its RESET button, then press Connect and choose it in the list." + boot;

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
  $("installStep").textContent = nrf || full ? "Step 3" : "Step 2";

  const asset = pickAsset();
  $("modeNote").classList.toggle("warn", ownFileClash());
  if (nrf) {
    const uf2 = (st.release?.assets || []).find((a) => a.board === st.board && roleKey(a) === st.role && a.ext === "uf2");
    $("modeNote").style.whiteSpace = "normal";
    $("modeNote").textContent = "Your settings are kept. " + clashText();
    if (uf2) {
      const a = Object.assign(document.createElement("a"), { href: "#", textContent: `Or download ${uf2.name}` });
      a.onclick = (e) => { e.preventDefault(); downloadUf2(uf2); };
      $("modeNote").append(a, ", press RESET twice quickly and copy the file onto the USB drive that appears.");
    }
  } else {
    const modeText = full
      ? "Erases everything on the device, settings and contacts too. For a new device, or one with other firmware."
      : "Keeps your settings and contacts. For a device that already has MeshCore Low Power Firmware.";
    $("modeNote").style.whiteSpace = "pre-line";
    $("modeNote").textContent = modeText + (ownFileClash() ? "\n" + clashText() : "");
  }

  if (st.board && st.reported.length && !st.reported.includes(st.board)) {
    $("modeNote").classList.add("warn");
    $("modeNote").prepend(`The connected device is a ${st.reported.map((b) => boardInfo(b).name).join(" or ")}. `);
  }

  const btn = $("installBtn");
  // Not the name of a release file: "_merged" would read as an erase in an Update too.
  const label = st.ownFile ? st.ownFile.name : asset && st.release.title;
  const verb = nrf ? "Install" : full ? "Erase and install" : st.ownFile ? "Update with" : "Update to";
  btn.textContent = label ? `${verb} ${label}` : "Install";
  btn.disabled = !st.port || !label || ownFileClash() || !!st.busy;
  $("connectBtn").textContent = st.port ? "Disconnect" : "Connect";
  $("connectBtn").disabled = !!st.busy;
  $("facts").classList.toggle("hidden", !st.port);
  $("connectHint").classList.toggle("hidden", !!st.port);
  $("tabInstall").disabled = st.busy === "backup";
  $("tabConsole").disabled = st.busy === "install";
  $("retryBtn").disabled = !!st.busy;
  $("bkpBox").classList.toggle("hidden", !!st.link && !hasBackup());
  ["bkpBtn", "rstBtn", "conIn", "conBtn"].forEach((k) => ($(k).disabled = !!st.busy || !st.link));
}

// "get tag" came with the backup command; the sensor firmware has only the tag.
const hasBackup = () => !!st.tag && st.tag.firmware !== "sensor";
const nrfTarget = () => (st.board ? isNrf(st.board) : st.chip === "nRF52840");
// An app-only file has no bootloader or partition table, so it cannot follow a full erase.
function ownFileClash() {
  if (!st.ownFile) return false;
  if ((st.board || st.port) && st.ownFile.zip !== nrfTarget()) return true;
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

// esptool-js 0.7.1 readFlash leaves the stub's MD5 packet unread, which shifts every later reply.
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

// On USB-Serial-JTAG these watchdogs reset an idle chip in download mode; esptool-js 0.7.1 leaves them on.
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

function fact(id, text) {
  $(id).textContent = text || "";
  $(id).parentElement.classList.toggle("hidden", !text);
}
function connSay(msg) { $("connMsg").textContent = msg; }

// One connection for both tabs, to the running firmware. Only Install takes the device into its bootloader.
async function connect() {
  if (st.port) {
    await disconnect();
    return connSay("Disconnected.");
  }
  let port;
  try { port = await navigator.serial.requestPort(); } catch (_) { return connSay("No device chosen."); }
  const nrf = NRF_VIDS.includes(port.getInfo().usbVendorId);
  // A board chosen for another device does not count; one the user chose for a silent board does.
  if (st.board && nrf !== isNrf(st.board)) st.board = st.role = null;
  st.port = port;
  st.reported = [];
  st.chip = nrf ? "nRF52840" : null;
  ["fBoard", "fVer", "fFlash"].forEach((k) => fact(k, ""));
  fact("fChip", st.chip);
  findLink();
}

async function disconnect() {
  await dropLink();
  st.port = st.chip = null;
  forgetDevice();
  render();
}

// What was chosen or shown for a device goes with it.
function forgetDevice() {
  st.reported = [];
  st.tag = null;
  if (st.autoBoard) st.board = st.role = null;
  st.autoBoard = false;
  st.mode = "full";
  $("bkpBar").style.width = "0";
  bkpSay("");
}

// Runs until the firmware answers: a silent device can be installed all the same.
// again: the same device after a restart, so the user's choice of board and firmware stays.
function findLink({ nagMs = 0, waitMs, again = false, silent = "Connected. You can install firmware now." } = {}) {
  const o = {};
  connSay("Connecting…");
  render();
  const run = (async () => {
    try {
      const link = await openLink(st.port, () => connSay(silent), { nagMs, waitMs, o });
      if (!link) return;
      const ver = await link.ask("ver"), board = await link.ask("board"), role = await link.ask("get role");
      const tag = /(\S+) (companion|repeater|room_server|sensor)\s*$/.exec(await link.ask("get tag"));
      if (o.stop) return await link.close();
      const known = (t) => (/^(unknown|err)/i.test(t) ? "" : t);
      fact("fVer", known(ver)); fact("fBoard", known(board));
      st.tag = tag && { device: tag[1], firmware: tag[2] };
      holdLink(link);
      connSay("Connected. " + (again ? "" : chooseReported(board, role, ver)));
    } catch (_) {
      st.port = st.chip = null;
      forgetDevice();
      connSay("The device was disconnected. Plug it in, press its RESET button, then press Connect.");
    }
    if (st.search?.o === o) st.search = null;
    render();
  })();
  st.search = { o, run };
}

// The tag of the firmware is the board's name in the releases, in lower case. An ESP32 image cuts it at 20 characters.
const isDevice = (board, tag) => board.toLowerCase() === tag || (tag.length === 20 && board.toLowerCase().startsWith(tag));

// The device knows best which board it is; the choice stays open to the user.
function chooseReported(name, role, ver) {
  // This firmware's build date carries "dt267": such a device keeps its settings unless the user says otherwise.
  st.mode = /dt267/.test(ver) || (st.ownFile && !st.ownFile.zip && !st.ownFile.merged) ? "update" : "full";
  const tagged = Object.keys(BOARDS).filter((b) => st.tag && isDevice(b, st.tag.device));
  st.reported = tagged.length ? tagged : boardsReported(name);
  const offered = st.reported.filter((b) => (st.release?.assets || []).some((a) => a.board === b));
  if (offered.length === 1) {
    st.board = offered[0];
    st.autoBoard = true;
    // A companion has no "get role".
    st.role = Object.keys(ROLES).find((r) => role.includes(r)) || "companion_radio";
    return `${boardInfo(st.board).name}, ${ROLES[st.role]}.`;
  }
  if (offered.length > 1) return `Choose your board below: ${offered.map((b) => boardInfo(b).name).join(" or ")}.`;
  return "Choose your board below.";
}

function holdLink(link) {
  st.link = link;
  st.port = link.port;
  link.hold(async () => {
    st.link = null;
    await link.close();
    // A restart takes away a USB port of the chip's own; it is back in a few seconds.
    findLink({ waitMs: 15000, nagMs: 15000, again: true });
    connSay("Lost the device. Trying to reconnect…");
  }, conPrint);
}

// Ends the link or the search for it, so that the port is free.
async function dropLink() {
  const { link, search } = st;
  st.link = st.search = null;
  if (search) { search.o.stop = true; await search.run; }
  // The search may have found it in that moment.
  for (const l of new Set([link, st.link])) if (l) await l.close();
  st.link = null;
}

// An ESP32 into its bootloader, and what it says there about itself.
async function enterBootloader() {
  st.chip = null;
  st.transport = new Transport(st.port, false);
  st.loader = new ESPLoader({ transport: st.transport, baudrate: 460800, romBaudrate: 115200, terminal,
    // Chrome's default 255-byte read buffer overruns on native USB and esptool-js drops the bytes.
    serialOptions: { bufferSize: 65536 } });
  log("Restarting the device into its bootloader…");
  await st.loader.main();
  st.chip = st.loader.chip.CHIP_NAME;
  fact("fChip", st.chip);
  if (st.board && !boardMatches(st.board)) throw new Error(`Your device is not a ${boardInfo(st.board).name}. Choose the right board. Nothing was changed.`);
  await disableWatchdogs();
  fact("fFlash", await st.loader.detectFlashSize());
  log("The device has: " + describeApp(appDesc(await readFlash(APP_ADDR, 0x100))));
}

// Back into the firmware, after an install or one that was refused.
async function leaveBootloader() {
  if (!st.transport) return;
  try { await resetToApp(); } catch (_) {}
  await st.transport.disconnect().catch(() => {});
  st.transport = st.loader = null;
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

async function resetToApp() {
  log("Hard resetting…");
  const { usbVendorId, usbProductId } = st.port.getInfo();
  const regs = WDT_REGS[st.chip];
  if (regs && usbVendorId === 0x303A && usbProductId === 0x1001) {
    // RTS leaves such a chip in download mode; the watchdog resets it fully. Values as in esptool's watchdog_reset().
    const [cfg0, wprot] = regs;
    await st.loader.writeReg(wprot, 0x50D83AA1);
    await st.loader.writeReg(cfg0 + 4, 2000);
    await st.loader.writeReg(cfg0, ((1 << 31) | (5 << 28) | (1 << 8) | 2) >>> 0);
    await st.loader.writeReg(wprot, 0).catch(() => {});
    return sleep(500);
  }
  // esptool-js 0.7.1 HardReset never asserts RTS; DTR low keeps GPIO0 high for a normal boot.
  await st.transport.setDTR(false);
  await st.transport.setRTS(true);
  await sleep(200);
  await st.transport.setRTS(false);
  await sleep(200);
}

// work takes the port from the console with dropLink(), once it has everything it needs; it is given back here.
async function runInstall(work) {
  if (st.busy || !st.port) return;
  st.busy = "install";
  $("retryRow").classList.add("hidden");
  render();
  let ok = false;
  try {
    ok = await work();
  } catch (e) { log("Error: " + (e.message || e)); }
  await leaveBootloader();
  $("blRow").classList.add("hidden");
  st.busy = null;
  // The device starts on its own now: ask for a RESET only when that takes too long.
  if (!st.link && !st.search) findLink({ nagMs: 25000, silent: "Press RESET on the device." });
  render();
  if (ok) log("Done. To change settings or restore a backup, open the Serial console tab.");
}

async function install() {
  const asset = pickAsset();
  if (nrfTarget()) return installNrf(asset);
  setBar(0);
  const full = st.mode === "full";
  const cmds = [...(full ? radioCmds() : []), ...clockCmds()];
  const file = st.ownFile ? st.ownFile.data : await fetchAsset(asset);
  const img = inspectImage(file);
  if (full && !img.merged) throw new Error("Full install needs a merged image.");
  await dropLink();
  await enterBootloader();
  if (img.chipId !== st.loader.chip.IMAGE_CHIP_ID) throw new Error(`This file is for another board. Nothing was changed.`);
  let data = file, addr = 0, extra = [];
  if (!full) {
    // Every partition table of this firmware has otadata at 0xE000 and app0 at 0x10000.
    let app0Size = Infinity;
    if (img.merged) {
      const imgTable = file.subarray(PT_ADDR, PT_ADDR + PT_SIZE);
      const devMd5 = await st.loader.flashMd5sum(PT_ADDR, PT_SIZE);
      if (devMd5 !== md5hex(imgTable)) throw new Error("This device cannot be updated because it has other firmware on it. Use Full install, which erases everything. Nothing was changed.");
      app0Size = parseTable(imgTable).app0?.size ?? Infinity;
      // Update with a merged file writes only its app part.
      data = file.subarray(APP_ADDR);
    } else {
      log("App-only file: the device's partition table is not checked.");
    }
    if (data[0] !== 0xE9) throw new Error("No app image at 0x10000 in this file.");
    if (data.length > app0Size) throw new Error("This app is larger than the app0 partition: use Full install.");
    addr = APP_ADDR;
    // A WiFi OTA may have made app1 the boot partition: blank otadata boots app0.
    extra = [{ data: new Uint8Array(OTADATA_SIZE).fill(0xFF), address: OTADATA_ADDR }];
  }
  const files = [{ data, address: addr }, ...extra];
  log(full ? "Erasing the whole flash…" : "Writing the app only, settings kept.");
  // Verified like esptool: the loader's flash MD5 against the file's.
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
  await leaveBootloader();
  return applySettings(cmds, false, full ? 90000 : 15000);
}

// ---- nRF52 ---------------------------------------------------------------------------

async function downloadUf2(asset) {
  const data = await fetchAsset(asset);
  const url = URL.createObjectURL(new Blob([data]));
  Object.assign(document.createElement("a"), { href: url, download: asset.name }).click();
  log("Saved. Press RESET twice quickly and copy the file onto the USB drive that appears.");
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
  if (!asset && !st.ownFile) return false;
  setBar(0);
  const cmds = [...radioCmds(), ...clockCmds()];
  const pkg = await readDfuPackage(st.ownFile ? st.ownFile.data : await fetchAsset(asset));
  const vid = st.port.getInfo().usbVendorId;
  await dropLink();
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
  return applySettings(cmds, false, 15000);
}

// ---- settings over the boot serial window ----------------------------------------

async function openRebootedPort(ask) {
  const info = st.port?.getInfo() || {};
  if (ask) return navigator.serial.requestPort({ filters: info.usbVendorId ? [{ usbVendorId: info.usbVendorId }] : [] });
  for (let t = 0; t < 40; t++) {
    for (const p of await navigator.serial.getPorts()) {
      if (sameDevice(info, p.getInfo())) {
        try { await openFirmware(p); return p; } catch (_) {}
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
  if (port && ask) await openFirmware(port);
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
    return needRetry("No reply from the device.");
  }
  if (!ok && !/OK|ERR|error|unknown/i.test(text)) return needRetry("No reply from the device.");
  log(ok ? "Settings applied. Done." : "Some settings were refused, see above.");
  return true;
}

function needRetry(why) {
  log(`${why} Press RESET on the device, then "Reconnect and apply settings". If it still does not answer, set the clock and radio in the app.`);
  $("retryRow").classList.remove("hidden");
  return false;
}

// ---- console, backup and restore ----------------------------------------------------------

function bkpSay(msg) { $("bkpMsg").textContent = msg; }

function conPrint(text) {
  const el = $("con");
  // The answers to the "\r" that keeps the port open are empty lines.
  const t = (el.textContent + text.replace(/\r\n?/g, "\n")).replace(/\n{2,}/g, "\n").replace(/^\n/, "");
  el.textContent = t.slice(-20000);
  el.scrollTop = 1e9;
}

const conHist = { list: [], at: 0 };

function conSend(e) {
  e.preventDefault();
  const cmd = $("conIn").value.trim();
  if (!cmd || !st.link) return;
  $("conIn").value = "";
  conHist.list.push(cmd); conHist.at = conHist.list.length;
  if (hasBackup() && /^(backup|restore)\b/.test(cmd)) return conPrint(`${cmd}\nPlease use the Backup and Restore buttons below.\n`);
  st.link.sendLine(cmd).catch(() => {});
}

function conKey(e) {
  const d = { ArrowUp: -1, ArrowDown: 1 }[e.key];
  if (!d) return;
  e.preventDefault();
  conHist.at = Math.min(conHist.list.length, Math.max(0, conHist.at + d));
  $("conIn").value = conHist.list[conHist.at] || "";
}

// run may return another link: a restore ends in a restart.
async function withLink(run) {
  let link = st.link;
  if (!link || st.busy) return;
  st.link = null;
  st.busy = "backup";
  render();
  $("bkpBar").style.width = "0";
  let keep = true;
  try {
    await link.take();
    link = (await run(link)) || link;
    $("bkpBar").style.width = "100%";
  } catch (e) {
    bkpSay("Error: " + (e.message || e));
    // After any other error the device may be in the middle of a restore.
    keep = !!e.idle && !link.lost;
  }
  st.busy = null;
  if (keep) holdLink(link);
  else { await link.close(); findLink({ again: true, silent: "Press RESET on the device." }); }
  render();
}

function saveBackup({ text, data }) {
  const d = new Date(), p2 = (n) => String(n).padStart(2, "0");
  const when = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const name = `${(data.name || "device").replace(/[\\/:*?"<>|]/g, "_")}_${backupKind(data)}_config_${when}.json`;
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return name;
}

$("conForm").onsubmit = conSend;
$("conIn").onkeydown = conKey;
$("conClear").onclick = () => { $("con").textContent = ""; $("conIn").focus(); };
const deviceName = (tag, firmware) => {
  const b = Object.keys(BOARDS).find((k) => isDevice(k, tag));
  return `${b ? BOARDS[b].name : tag}, ${firmware === "companion" ? ROLES.companion_radio : ROLES[firmware] || firmware}`;
};

// Always asks, with what is in the file, before anything on the device is replaced.
function confirmRestore(file, data) {
  const fits = backupFits(data, st.tag);
  const rows = [["File", file.name]];
  if (data.device) rows.push(["Backup from", deviceName(data.device, data.firmware)]);
  $("rstRows").replaceChildren(...rows.flatMap(([k, v]) => [Object.assign(document.createElement("dt"), { textContent: k }), Object.assign(document.createElement("dd"), { textContent: v })]));
  $("rstTitle").textContent = fits === "other" ? "This backup is for another device" : "Restore this backup?";
  $("rstText").textContent = fits === "other" ? "It cannot be restored here."
    : fits === "unknown" ? "Continue only if this file was made on the same type of device as the connected one. Everything on the device will be replaced."
    : "Everything on the device will be replaced.";
  $("rstText").classList.toggle("warn", fits === "unknown");
  $("rstYes").classList.toggle("hidden", fits === "other");
  $("rstNo").textContent = fits === "other" ? "Close" : "Cancel";
  const dlg = $("rstDlg");
  dlg.returnValue = "";
  dlg.showModal();
  return new Promise((resolve) => { dlg.onclose = () => resolve(dlg.returnValue === "yes" && fits !== "other"); });
}

$("bkpBtn").onclick = () => withLink(async (link) => {
  bkpSay("Reading…");
  const b = await readBackup(link, (n) => ($("bkpMsg").textContent = `Reading… ${Math.round(n / 1024)} KB`));
  bkpSay(`Saved ${saveBackup(b)}.`);
});
$("rstBtn").onclick = () => $("rstFile").click();
$("rstFile").onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  let data = null;
  try { data = JSON.parse(await f.text()); } catch (_) {}
  e.target.value = "";
  bkpSay("");
  if (!backupKind(data)) return bkpSay(`${f.name} is not a backup file.`);
  if (!(await confirmRestore(f, data))) return;
  await withLink(async (link) => {
    bkpSay(`Restoring "${data.name}"…`);
    const reply = await writeBackup(link, data, (p) => ($("bkpBar").style.width = Math.round(p * 100) + "%"));
    bkpSay("Restored. The device is restarting…");
    // The restart comes up to 7 s after the reply, and a port behind a USB bridge stays through it.
    await link.waitLost(10000);
    await link.close();
    const next = await openLink(link.port, () => bkpSay("Press RESET on the device."), { waitMs: 90000, nagMs: 15000 });
    bkpSay(`Restore complete. ${reply.replace(/^(Import done|Restored)\.?,?\s*/, "")}`.trim());
    return next;
  });
};

// ---- tabs ------------------------------------------------------------------------

const TABS = { tabInstall: "panInstall", tabConsole: "panConsole" };
function showTab(id) {
  for (const [t, p] of Object.entries(TABS)) {
    $(t).setAttribute("aria-selected", t === id ? "true" : "false");
    $(p).classList.toggle("hidden", t !== id);
  }
  render();
  history.replaceState(null, "", id === "tabConsole" ? "#console" : location.pathname + location.search);
}
Object.keys(TABS).forEach((t) => ($(t).onclick = () => showTab(t)));
if (location.hash === "#console") showTab("tabConsole");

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

if (!("serial" in navigator)) { $("noSerial").classList.remove("hidden"); $("connectBtn").classList.add("hidden"); }
$("connectBtn").onclick = connect;
$("installBtn").onclick = () => runInstall(install);
$("retryBtn").onclick = () => runInstall(async () => { await dropLink(); return applySettings(st.pendingCmds, true, Math.max(st.pendingBootMs, 30000)); });
fillPresets();
loadReleases();
