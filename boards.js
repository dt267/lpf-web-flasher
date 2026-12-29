// Display name and chip per release asset prefix. A prefix missing here still shows,
// under its raw name; the chip id in the image header is checked before any write.
export const BOARDS = {
  Heltec_v3:             { name: "Heltec V3",              chip: "ESP32-S3" },
  Heltec_v4:             { name: "Heltec V4",              chip: "ESP32-S3" },
  Heltec_E213:           { name: "Heltec Vision Master E213", chip: "ESP32-S3" },
  Heltec_E290:           { name: "Heltec Vision Master E290", chip: "ESP32-S3" },
  Heltec_Wireless_Paper: { name: "Heltec Wireless Paper",  chip: "ESP32-S3" },
  Xiao_S3_WIO:           { name: "Seeed XIAO ESP32S3 + Wio-SX1262", chip: "ESP32-S3" },
  Ebyte_EoRa_HUB:        { name: "Ebyte EoRa HUB",         chip: "ESP32-S3" },
  Waveshare_LR1121:      { name: "Waveshare LR1121",       chip: "ESP32-S3" },
  Heltec_ct62:           { name: "Heltec HT-CT62",         chip: "ESP32-C3" },
  Heltec_t096:           { name: "Heltec T096",            chip: "nRF52840" },
  Heltec_t114:           { name: "Heltec Mesh Node T114",  chip: "nRF52840" },
  "LilyGo_T-Echo":       { name: "LilyGo T-Echo",          chip: "nRF52840" },
  ProMicro:              { name: "ProMicro (Faketec)",     chip: "nRF52840" },
  ProMicro_XD6500SxT:    { name: "ProMicro + XD6500SxT",   chip: "nRF52840" },
  RAK_3401:              { name: "RAK3401",                chip: "nRF52840" },
  RAK_4631:              { name: "RAK4631",                chip: "nRF52840" },
  WioTrackerL1:          { name: "Seeed Wio Tracker L1",   chip: "nRF52840" },
  WioTrackerL1Eink:      { name: "Seeed Wio Tracker L1 E-Ink", chip: "nRF52840" },
};

// What the firmware's "board" command answers, per release asset prefix. Two prefixes with one name: the user chooses.
const REPORTED = {
  Heltec_v3: /^Heltec (V3|WSL3)$/, Heltec_v4: /^Heltec V4\.[23] (OLED|No Display)$/, Heltec_E213: /^Heltec E213$/, Heltec_E290: /^Heltec E290$/,
  Heltec_Wireless_Paper: /^Heltec Wireless Paper$/, Xiao_S3_WIO: /^Xiao S3 WIO$/, Ebyte_EoRa_HUB: /^EBYTE EoRa-HUB$/, Waveshare_LR1121: /^Waveshare LR1121$/,
  Heltec_ct62: /^Heltec CT62$/, Heltec_t096: /^Heltec T096$/, Heltec_t114: /^Heltec T114$/, "LilyGo_T-Echo": /^LilyGo T-Echo$/,
  ProMicro: /^fakeTec$/, ProMicro_XD6500SxT: /^fakeTec$/, RAK_3401: /^RAK 3401 1W( No Display)?$/, RAK_4631: /^RAK 4631( No Display)?$/,
  WioTrackerL1: /^Seeed Wio Tracker L1$/, WioTrackerL1Eink: /^Seeed Wio Tracker L1$/,
};
export const boardsReported = (name) => Object.keys(REPORTED).filter((k) => REPORTED[k].test(name));

// Same list as RADIO_PRESETS in examples/companion_radio/MyMesh.cpp. hash = path hash bytes, 0 = leave it.
export const PRESETS = [
  ["Australia", 915.8, 250, 10, 5, 0],
  ["Australia (Narrow)", 916.575, 62.5, 7, 7, 0],
  ["Australia (Mid)", 915.075, 125, 9, 5, 0],
  ["Australia: SA, WA", 923.125, 62.5, 8, 8, 0],
  ["Australia: QLD", 923.125, 62.5, 8, 5, 0],
  ["Brazil", 923.125, 62.5, 8, 8, 0],
  ["Canada", 910.525, 62.5, 7, 5, 3],
  ["Costa Rica", 910.525, 125, 11, 5, 0],
  ["EU/UK (Narrow)", 869.618, 62.5, 8, 8, 0],
  ["Czech Republic (Narrow)", 869.432, 62.5, 7, 5, 2],
  ["EU 433MHz (Long Range)", 433.65, 250, 11, 5, 0],
  ["EU 433MHz (Narrow)", 433.65, 62.5, 8, 8, 0],
  ["Hungary", 869.618, 62.5, 7, 5, 2],
  ["Netherlands", 869.618, 62.5, 7, 5, 0],
  ["Netherlands (Limburg)", 869.618, 62.5, 8, 8, 2],
  ["New Zealand (Narrow)", 917.375, 62.5, 7, 5, 2],
  ["New Zealand (Gisborne)", 917.375, 250, 11, 5, 1],
  ["Portugal 433", 433.375, 62.5, 9, 6, 0],
  ["Portugal 868", 869.618, 62.5, 7, 6, 0],
  ["Slovakia", 869.618, 62.5, 7, 5, 2],
  ["Switzerland", 869.618, 62.5, 8, 8, 0],
  ["USA", 910.525, 62.5, 7, 5, 0],
  ["USA - Southern California", 927.875, 62.5, 7, 5, 3],
  ["Vietnam (Narrow)", 920.25, 62.5, 8, 5, 0],
].map(([name, freq, bw, sf, cr, hash]) => ({ name, freq, bw, sf, cr, hash }));
