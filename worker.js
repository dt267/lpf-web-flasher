// Cloudflare Worker: the production stand-in for serve.py's /fw proxy.
// GitHub release downloads send no CORS header, so the page fetches them through here; each
// request still goes to GitHub, so download_count keeps counting.
const REPO = "dt267/MeshCore-Low-Power-Firmware";
// No leading dot: "." and ".." would walk the GitHub URL up out of the release download path.
const SAFE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
// Only the hosted page may use this proxy, so a copy of the page on another site cannot spend its quota.
const ORIGIN = "https://dt267.github.io";
const CORS = { "Access-Control-Allow-Origin": ORIGIN, "Vary": "Origin" };

export default {
  async fetch(req) {
    if (req.headers.get("Origin") !== ORIGIN) return new Response("forbidden", { status: 403 });
    if (req.method === "OPTIONS") return new Response(null, { headers: { ...CORS, "Access-Control-Allow-Methods": "GET" } });
    const parts = new URL(req.url).pathname.split("/");
    // Only plain names: nothing here may steer the request to another URL.
    if (req.method !== "GET" || parts.length !== 4 || parts[1] !== "fw" || !SAFE.test(parts[2]) || !SAFE.test(parts[3]))
      return new Response("bad request", { status: 400, headers: CORS });
    const r = await fetch(`https://github.com/${REPO}/releases/download/${parts[2]}/${parts[3]}`, { redirect: "follow" });
    if (!r.ok) return new Response(`GitHub: ${r.status}`, { status: r.status, headers: CORS });
    const h = { ...CORS, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" };
    const len = r.headers.get("Content-Length");
    if (len) h["Content-Length"] = len;
    return new Response(r.body, { headers: h });
  },
};
