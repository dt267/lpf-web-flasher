// nRF52 serial DFU for the Adafruit bootloader, ported from adafruit-nrfutil
// (nordicsemi/dfu/dfu_transport_serial.py, dfu.py, util.py, crc16.py): HCI packets in SLIP frames.

const DFU_INIT_PACKET = 1, DFU_START_PACKET = 3, DFU_DATA_PACKET = 4, DFU_STOP_DATA_PACKET = 5;
const DFU_UPDATE_MODE_APP = 4;
const HCI_PACKET_TYPE = 14;
const DFU_PACKET_MAX_SIZE = 512;
const FLASH_PAGE_SIZE = 4096;
const FLASH_PAGE_ERASE_TIME = 0.0897;                          // s
const FLASH_PAGE_WRITE_TIME = (FLASH_PAGE_SIZE / 4) * 0.0001;  // s
const ACK_TIMEOUT = 1000;                                      // ms
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- zip (stored or deflated entries) ----------------------------------------------

async function inflateRaw(data) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function readZip(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a zip file.");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = {};
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("Broken zip directory.");
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const raw = buf.subarray(start, start + csize);
    if (method === 0) files[name] = raw;
    else if (method === 8) files[name] = await inflateRaw(raw);
    else throw new Error(`Zip entry ${name}: unsupported compression ${method}.`);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// The application image and init packet of an nrfutil DFU package.
export async function readDfuPackage(buf) {
  const files = await readZip(buf);
  if (!files["manifest.json"]) throw new Error("No manifest.json in this .zip: not a DFU package.");
  const app = JSON.parse(new TextDecoder().decode(files["manifest.json"])).manifest?.application;
  if (!app || !files[app.bin_file] || !files[app.dat_file]) throw new Error("The DFU package has no application image.");
  return { firmware: files[app.bin_file], init: files[app.dat_file] };
}

// ---- HCI / SLIP ---------------------------------------------------------------------

function crc16(data) {
  let crc = 0xFFFF;
  for (const b of data) {
    crc = ((crc >> 8) & 0xFF) | ((crc << 8) & 0xFF00);
    crc ^= b;
    crc ^= (crc & 0xFF) >> 4;
    crc ^= (crc << 12) & 0xFFFF;
    crc ^= ((crc & 0xFF) << 5) & 0xFFFF;
  }
  return crc & 0xFFFF;
}

const u32 = (v) => [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF];

function hciPacket(seq, payload) {
  const len = payload.length;
  const h = [seq | (((seq + 1) % 8) << 3) | (1 << 6) | (1 << 7), HCI_PACKET_TYPE | ((len & 0x0F) << 4), (len & 0xFF0) >> 4];
  h.push((~(h[0] + h[1] + h[2]) + 1) & 0xFF);
  const body = [...h, ...payload];
  const crc = crc16(body);
  body.push(crc & 0xFF, crc >> 8);
  const out = [0xC0];
  for (const b of body) {
    if (b === 0xC0) out.push(0xDB, 0xDC);
    else if (b === 0xDB) out.push(0xDB, 0xDD);
    else out.push(b);
  }
  out.push(0xC0);
  return new Uint8Array(out);
}

// ---- transport ----------------------------------------------------------------------

// The 1200-baud "touch": opening and closing the app's port at 1200 baud makes the Adafruit
// nRF52 core reboot into the bootloader, which then enumerates as a new USB device.
export async function touch1200(port) {
  await port.open({ baudRate: 1200 });
  await sleep(100);
  await port.close();
  await sleep(1500);
}

export async function dfuFlash(port, pkg, progress, log) {
  await port.open({ baudRate: 115200 });
  const reader = port.readable.getReader();
  const writer = port.writable.getWriter();
  let rx = [];
  let stop = false;
  const pump = (async () => {
    try { while (!stop) { const { value, done } = await reader.read(); if (done) break; rx.push(...value); } } catch (_) {}
  })();
  let seq = 0;
  const send = async (payload) => {
    seq = (seq + 1) % 8;
    rx = [];
    await writer.write(hciPacket(seq, payload));
    const t0 = Date.now();
    while (rx.filter((b) => b === 0xC0).length < 2) {
      if (Date.now() - t0 > ACK_TIMEOUT) throw new Error("No reply from the bootloader.");
      await sleep(2);
    }
    // An ACK is a bare 4-byte header carrying the next sequence number. Anything else (e.g. the
    // firmware's CLI echoing the packet back) means the port is not the bootloader's.
    const f = rx.slice(rx.indexOf(0xC0) + 1);
    const frame = f.slice(0, f.indexOf(0xC0));
    if (frame.length !== 4 || ((frame[0] >> 3) & 7) !== (seq + 1) % 8) throw new Error("This port does not answer like the nRF52 bootloader.");
  };
  try {
    await sleep(100);
    const appSize = pkg.firmware.length;
    const eraseWait = Math.max(0.5, (Math.floor(appSize / FLASH_PAGE_SIZE) + 1) * FLASH_PAGE_ERASE_TIME);
    log("Erasing the application area…");
    await send([...u32(DFU_START_PACKET), ...u32(DFU_UPDATE_MODE_APP), ...u32(0), ...u32(0), ...u32(appSize)]);
    await sleep(eraseWait * 1000);
    await send([...u32(DFU_INIT_PACKET), ...pkg.init, 0, 0]);
    log(`Writing ${appSize} bytes…`);
    const frames = Math.ceil(appSize / DFU_PACKET_MAX_SIZE);
    for (let i = 0; i < frames; i++) {
      await send([...u32(DFU_DATA_PACKET), ...pkg.firmware.subarray(i * DFU_PACKET_MAX_SIZE, (i + 1) * DFU_PACKET_MAX_SIZE)]);
      progress((i + 1) / frames);
      if (i % 8 === 0) await sleep(FLASH_PAGE_WRITE_TIME * 1000);
    }
    await sleep(FLASH_PAGE_WRITE_TIME * 1000);
    const gone = new Promise((r) => port.addEventListener("disconnect", r, { once: true }));
    await send(u32(DFU_STOP_DATA_PACKET));
    // The bootloader activates the image, then reboots into the app; waiting on past that would eat
    // the app's 30 s boot serial window, so the wait ends when the bootloader port goes away.
    log("Activating the firmware…");
    await Promise.race([gone, sleep((eraseWait + (Math.floor(appSize / FLASH_PAGE_SIZE) + 1) * FLASH_PAGE_WRITE_TIME) * 1000)]);
  } finally {
    stop = true;
    await reader.cancel().catch(() => {});
    await pump;
    reader.releaseLock(); writer.releaseLock();
    await port.close().catch(() => {});
  }
}
