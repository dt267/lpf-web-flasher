// Console, backup and restore over the device's serial port. Protocol: src/helpers/SerialBackup.h of the firmware.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = new TextEncoder(), dec = new TextDecoder();
const CMD_RUN_CLI = 66, RESP_CLI = 29;
const KEEP_MS = 10000;
const CLI_FRAME = new RegExp(`>[\\s\\S]{2}${String.fromCharCode(RESP_CLI)}`);

export function crc16(bytes, crc = 0xFFFF) {
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xFFFF;
  }
  return crc;
}

class Link {
  constructor(port) {
    this.port = port; this.buf = new Uint8Array(65536); this.len = 0; this.framed = false;
    this.reader = port.readable.getReader(); this.writer = port.writable.getWriter();
    this.lost = false; this.o = null; this.onLost = null; this.onText = null; this.timer = null; this.keptAt = 0; this.sentAt = 0;
    this.pump = (async () => {
      try { for (;;) { const { value, done } = await this.reader.read(); if (done) break; this.add(value); } } catch (_) {}
      this.lost = true;
      clearInterval(this.timer);
      if (this.onLost) this.onLost();
    })();
  }
  // The firmware closes its port after 30 s without input; in USB mode it never does.
  hold(onLost, onText) {
    this.clear();
    this.stream = new TextDecoder(); this.part = [];
    this.onLost = onLost; this.onText = onText;
    this.timer = setInterval(() => {
      this.clear();
      if (!this.framed && Date.now() - this.sentAt > 2000) { this.keptAt = Date.now(); this.write(enc.encode("\r")).catch(() => clearInterval(this.timer)); }
    }, KEEP_MS);
  }
  // Before a command: a "\r" still on its way would end up in the same line.
  async take() {
    clearInterval(this.timer);
    this.onLost = this.onText = null;
    await sleep(Math.max(0, Math.max(this.keptAt, this.sentAt) + 300 - Date.now()));
  }
  // The reply to one command, "" without one.
  async ask(cmd) {
    this.clear();
    await (this.framed ? this.frame(cmd) : this.write(enc.encode(cmd + "\r")));
    const m = await this.wait(this.framed ? CLI_FRAME : new RegExp(`${cmd}\\r\\n?([^\\r\\n]*\\S[^\\r\\n]*)\\r?\\n`), 1500).catch(() => null);
    if (!m) return "";
    if (!this.framed) return m[1].replace(/^\s*(->)?\s*/, "");
    await sleep(50);   // the rest of the frame
    return this.text().slice(m.index + 4).split(">")[0].trim();
  }
  async waitLost(ms) {
    for (const until = Date.now() + ms; !this.lost && Date.now() < until;) await sleep(50);
  }
  add(v) {
    if (this.len + v.length > this.buf.length) { const b = new Uint8Array((this.len + v.length) * 2); b.set(this.buf.subarray(0, this.len)); this.buf = b; }
    this.buf.set(v, this.len); this.len += v.length;
    if (this.onText) this.pass(v);
  }
  // To the console: the text as it comes, in USB mode the CLI replies out of the app's frames.
  pass(v) {
    if (!this.framed) return this.onText(this.stream.decode(v, { stream: true }));
    this.part = [...this.part, ...v];
    for (;;) {
      const at = this.part.indexOf(0x3E);
      this.part = at < 0 ? [] : this.part.slice(at);
      const n = this.part[1] | (this.part[2] << 8);
      if (this.part.length < 3 || this.part.length < 3 + n) return;
      const f = this.part.splice(0, 3 + n);
      if (f[3] === RESP_CLI) this.onText(dec.decode(new Uint8Array(f.slice(4))) + "\n");
    }
  }
  async sendLine(text) {
    this.sentAt = Date.now();
    if (this.framed) { this.onText(text + "\n"); return this.frame(text); }
    await sleep(Math.max(0, this.keptAt + 300 - Date.now()));
    return this.write(enc.encode(text + "\r"));
  }
  clear() { this.len = 0; }
  text(from = 0) { return dec.decode(this.buf.subarray(from, this.len)); }
  write(bytes) { return this.writer.write(bytes); }
  // In USB mode a companion reads only frames, and "raw" asks it for the plain dialogue.
  command(cmd) { return this.framed ? this.frame("raw " + cmd) : this.write(enc.encode(cmd + "\r")); }
  frame(text) {
    const t = enc.encode(text), n = t.length + 1;
    return this.write(new Uint8Array([0x3C, n & 0xFF, n >> 8, CMD_RUN_CLI, ...t]));
  }
  // Resolves with the match of a regex in what came since clear(), null after quietMs without a byte.
  async wait(re, quietMs) {
    let seen = -1, since = Date.now();
    for (;;) {
      if (this.len !== seen) {
        seen = this.len; since = Date.now();
        const m = re.exec(this.text());
        if (m) return m;
      }
      if (this.lost || this.o?.stop) throw new Error("The device disconnected.");
      if (Date.now() - since > quietMs) return null;
      await sleep(5);
    }
  }
  async close() {
    clearInterval(this.timer);
    this.onLost = this.onText = null;
    await this.reader.cancel().catch(() => {});
    await this.pump;
    this.reader.releaseLock(); this.writer.releaseLock();
    await this.port.close().catch(() => {});
  }
}

async function probe(link) {
  link.clear();
  await link.write(enc.encode("ver\r"));
  // Any line after the echo, even "unknown cmd" for bytes left from before, proves the text CLI reads.
  if (await link.wait(/ver\r[\s\S]*?\S[\s\S]*?\n/, 1500)) return true;
  link.clear();
  await link.frame("ver");
  if (await link.wait(CLI_FRAME, 1000)) { link.framed = true; return true; }
  // A text CLI that has just started holds the frame's bytes: end that line.
  await link.write(enc.encode("\r"));
  return false;
}

const NRF_VIDS = [0x239A, 0x2886];

// The same device again. An nRF52 changes its product id between bootloader and firmware.
export function sameDevice(a, b) {
  return a.usbVendorId === b.usbVendorId && (a.usbProductId === b.usbProductId || NRF_VIDS.includes(a.usbVendorId));
}

// On the EoRa HUB (CH340) RTS is wired straight to RESET, and opening a port asserts it.
export async function openFirmware(port, options = {}) {
  await port.open({ baudRate: 115200, ...options });
  if (port.getInfo().usbVendorId === 0x1A86) await port.setSignals({ dataTerminalReady: false, requestToSend: false }).catch(() => {});
}

// Finds the port again after a restart and waits until the firmware answers, or null once o.stop is set.
// nagMs: a device that restarts on its own gets that long before onSilent asks for a RESET.
export async function openLink(port, onSilent, { waitMs = Infinity, nagMs = 0, o = {} } = {}) {
  const info = port.getInfo(), from = Date.now();
  let told = false;
  while (!o.stop && Date.now() - from < waitMs) {
    let link = null;
    for (const p of new Set([port, ...(await navigator.serial.getPorts())])) {
      if (!sameDevice(info, p.getInfo())) continue;
      try { await openFirmware(p, { bufferSize: 65536 }); link = new Link(p); break; } catch (_) {}
    }
    const nag = () => { if (!told && !o.stop && Date.now() - from >= nagMs) { onSilent(); told = true; } };
    if (link) {
      link.o = o;
      // Stays open between the tries: on some boards the control lines of an opening port reach RESET.
      try {
        while (!(await probe(link))) {
          nag();
          if (Date.now() - from >= waitMs) break;
          await sleep(300);
        }
        if (!o.stop && Date.now() - from < waitMs) { link.o = null; return link; }
      } catch (_) {}
      await link.close();
    }
    nag();
    await sleep(300);
  }
  if (o.stop) return null;
  throw new Error("The device is not answering. Press RESET and try again.");
}

// The device is back at its command line after these.
const idleError = (msg) => Object.assign(new Error(msg), { idle: true });

const NO_ANSWER = "The device did not answer. Press RESET and try again.";

export async function readBackup(link, onProgress) {
  link.clear();
  await link.command("backup");
  if (!(await link.wait(/#BACKUP\r?\n/, 4000))) throw idleError(NO_ANSWER);
  // Byte offsets: names in the JSON are UTF-8.
  const mark = enc.encode("#BACKUP");
  let start = link.buf.findIndex((_, i) => mark.every((c, k) => link.buf[i + k] === c));
  start = link.buf.indexOf(10, start) + 1;
  let since = Date.now(), seen = link.len, m = null;
  while (!m) {
    await sleep(20);
    if (link.len !== seen) { seen = link.len; since = Date.now(); onProgress(link.len - start); }
    m = /\n#END (\d+) ([0-9a-f]{4})\r?\n/.exec(link.text(Math.max(start, link.len - 64)));
    if (m) break;
    if (link.lost) throw new Error("The device disconnected.");
    if (Date.now() - since > 5000) throw new Error("The backup did not finish. Try again.");
  }
  const json = link.buf.slice(start, start + +m[1]);
  if (json.length !== +m[1] || crc16(json) !== parseInt(m[2], 16)) throw new Error("The backup did not arrive complete. Try again.");
  const text = dec.decode(json);
  return { text, data: JSON.parse(text) };
}

export function backupKind(data) {
  if (!data || typeof data !== "object" || !data.radio_settings) return null;
  return data.relay_settings ? "server" : "companion";
}

// own: { device, firmware } of the connected device. "other": never restore; "unknown": an older file names no device.
export function backupFits(data, own) {
  const kind = backupKind(data);
  if (kind !== (own.firmware === "companion" ? "companion" : "server")) return "other";
  if (!data.device) return "unknown";
  return data.device === own.device && data.firmware === own.firmware ? "same" : "other";
}

export async function writeBackup(link, data, onProgress) {
  if (!backupKind(data)) throw new Error("This is not a backup file.");
  // Contacts last: they are the bulk, so a broken transfer touches as little as possible.
  const { contacts, ...rest } = data;
  const body = enc.encode(JSON.stringify(contacts ? { ...rest, contacts } : rest));

  link.clear();
  await link.command(`restore ${body.length}`);
  const m = await link.wait(/#RESTORE (\w+) (\d+) (\S*)\r?\n|#FAIL ([^\r\n]*)\r?\n/, 4000);
  if (!m) throw idleError(NO_ANSWER);
  if (m[4]) throw new Error(m[4]);
  const block = (seq, d) => {
    const p = new Uint8Array(d.length + 4);
    p.set([seq, d.length]); p.set(d, 2);
    const c = crc16(p.subarray(0, d.length + 2));
    p.set([c & 0xFF, c >> 8], d.length + 2);
    return p;
  };
  if (backupFits(data, { device: m[3], firmware: m[1] }) === "other") {
    await link.write(block(0, new Uint8Array(0)));
    throw idleError("This backup is from another type of device. Nothing was changed.");
  }

  const size = +m[2];
  for (let at = 0, seq = 0; at < body.length; seq = (seq + 1) & 0xFF) {
    const part = body.subarray(at, at + size);
    let ok = false;
    // A block sent twice is harmless: the device knows its number.
    for (let tries = 0; tries < 10 && !ok; tries++) {
      link.clear();
      await link.write(block(seq, part));
      const r = await link.wait(new RegExp(`\\+${seq}\\r?\\n|-\\r?\\n|#(FAIL) ([^\\r\\n]*)\\r?\\n`), 3000);
      if (r && r[1]) throw new Error(`${r[2]}. Please restore again.`);
      ok = !!r && r[0][0] === "+";
    }
    if (!ok) throw new Error("The restore did not finish. Press RESET on the device and restore again.");
    at += part.length;
    onProgress(at / body.length);
  }
  const end = await link.wait(/#(DONE|FAIL) ([^\r\n]*)\r?\n/, 60000);
  if (!end) throw new Error("The restore may not have finished. Press RESET on the device and restore again.");
  if (end[1] === "FAIL") throw new Error(end[2]);
  return end[2];
}
