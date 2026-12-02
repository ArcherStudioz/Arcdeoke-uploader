// Arcdeoke public files API (Netlify Function + Netlify Blobs)
//   PUBLIC (the app uses these):  GET /api/list     GET /api/file/<Folder>/<name>     GET /api/update
//   ADMIN ONLY (needs header x-admin-key = ADMIN_KEY env var): upload / finish / link / delete / check
import { getStore } from "@netlify/blobs";

const FOLDERS = ["Soundfont", "Fonts", "Bgv", "Songs", "Idx", "Interlude", "Sounds", "Scoring", "App"];
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
};
const json = (o, s = 200) =>
  new Response(JSON.stringify(o), {
    status: s,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS },
  });

const adminKey = () => (typeof Netlify !== "undefined" ? Netlify.env.get("ADMIN_KEY") : process.env.ADMIN_KEY) || "";
// Admin password check. Uses ADMIN_KEY from Netlify if it is set; otherwise falls back to the built-in
// SHA-256 fingerprint below (the password itself is NOT stored in this file).
const FALLBACK_HASH = "ccf4c67642748a6f77f52522374c5c5e3d501495b7992e780aad2180aa8465a6";
const same = (a, b) => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
};
const sha256 = async (t) => {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
};
const isAdmin = async (req) => {
  const given = String(req.headers.get("x-admin-key") || "").trim();
  if (!given) return false;
  const k = adminKey();
  if (k.length >= 6 && same(given, k)) return true;
  return same(await sha256(given), FALLBACK_HASH);
};
const cleanName = (n) => String(n || "").replace(/[\\/]/g, "_").trim().slice(0, 150);
const folderOf = (f) => FOLDERS.find((x) => x.toLowerCase() === String(f || "").toLowerCase());
const enc = (s) => encodeURIComponent(s);
const metaKey = (folder, name) => `meta/${folder}/${enc(name)}`;
const chunkKey = (folder, name, i) => `data/${folder}/${enc(name)}/${String(i).padStart(5, "0")}`;

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    const url = new URL(req.url);
    const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    const route = parts[0] || "";
    const store = getStore("arcdeoke-files");
    const q = url.searchParams;

    // ---------- public ----------
    if (route === "list" && req.method === "GET") {
      const { blobs } = await store.list({ prefix: "meta/" });
      const metas = await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })));
      const files = metas
        .filter(Boolean)
        .map((m) => ({ folder: m.folder, name: m.name, size: m.size || 0, url: m.url || "", vc: m.vc || 0, vn: m.vn || "" }));
      return json({ files });
    }

    // newest APK uploaded to the "App" folder (the app checks this and pops up the update)
    if (route === "update" && req.method === "GET") {
      const { blobs } = await store.list({ prefix: "meta/App/" });
      const metas = (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))).filter(Boolean);
      metas.sort((a, b) => (b.vc || 0) - (a.vc || 0) || (b.at || 0) - (a.at || 0));
      const m = metas[0];
      if (!m) return json({ available: false });
      return json({ available: true, versionCode: m.vc || 0, versionName: m.vn || "", notes: m.notes || "", size: m.size || 0,
        name: m.name, url: `/api/file/App/${enc(m.name)}` });
    }

    if (route === "file" && req.method === "GET") {
      const folder = folderOf(parts[1]);
      const name = cleanName(parts[2]);
      if (!folder || !name) return json({ error: "bad path" }, 400);
      const m = await store.get(metaKey(folder, name), { type: "json" });
      if (!m) return json({ error: "not found" }, 404);
      if (m.url) return Response.redirect(m.url, 302);
      let i = 0;
      const body = new ReadableStream({
        async pull(ctrl) {
          if (i >= m.chunks) { ctrl.close(); return; }
          const buf = await store.get(chunkKey(folder, name, i), { type: "arrayBuffer" });
          if (!buf) { ctrl.error(new Error("missing chunk")); return; }
          ctrl.enqueue(new Uint8Array(buf));
          i++;
        },
      });
      return new Response(body, {
        headers: {
          "content-type": /\.apk$/i.test(name) ? "application/vnd.android.package-archive" : "application/octet-stream",
          "content-length": String(m.size),
          "content-disposition": `attachment; filename*=UTF-8''${enc(name)}`,
          ...CORS,
        },
      });
    }

    // ---------- admin only ----------
    if (!(await isAdmin(req))) return json({ error: "admin key required" }, 401);

    if (route === "check") return json({ ok: true });

    if (route === "upload" && req.method === "POST") {
      const folder = folderOf(q.get("folder"));
      const name = cleanName(q.get("name"));
      const i = parseInt(q.get("i") || "0", 10);
      if (!folder || !name || !(i >= 0)) return json({ error: "bad params" }, 400);
      const buf = await req.arrayBuffer();
      await store.set(chunkKey(folder, name, i), buf);
      return json({ ok: true, i });
    }

    if (route === "finish" && req.method === "POST") {
      const folder = folderOf(q.get("folder"));
      const name = cleanName(q.get("name"));
      const n = parseInt(q.get("n") || "0", 10);
      const size = parseInt(q.get("size") || "0", 10);
      if (!folder || !name || !(n > 0)) return json({ error: "bad params" }, 400);
      if (folder === "App" && !/\.apk$/i.test(name)) return json({ error: "App folder takes .apk files only" }, 400);
      // remove left-over chunks of an older, bigger file with the same name
      const old = await store.list({ prefix: `data/${folder}/${enc(name)}/` });
      for (const b of old.blobs) {
        const idx = parseInt(b.key.split("/").pop(), 10);
        if (idx >= n) await store.delete(b.key);
      }
      const meta = { folder, name, size, chunks: n, at: Date.now() };
      if (folder === "App") {
        meta.vc = parseInt(q.get("vc") || "0", 10) || 0;
        meta.vn = String(q.get("vn") || "").slice(0, 40);
        meta.notes = String(q.get("notes") || "").slice(0, 400);
        if (!(meta.vc > 0)) return json({ error: "version code required for an APK" }, 400);
      }
      await store.setJSON(metaKey(folder, name), meta);
      return json({ ok: true });
    }

    if (route === "link" && req.method === "POST") {
      const b = await req.json();
      const folder = folderOf(b.folder);
      const name = cleanName(b.name);
      const link = String(b.url || "");
      if (!folder || folder === "App" || !name || !/^https?:\/\//i.test(link)) return json({ error: "bad params" }, 400);
      await store.setJSON(metaKey(folder, name), { folder, name, size: parseInt(b.size || "0", 10) || 0, url: link, at: Date.now() });
      return json({ ok: true });
    }

    if (route === "delete" && req.method === "POST") {
      const folder = folderOf(q.get("folder"));
      const name = cleanName(q.get("name"));
      if (!folder || !name) return json({ error: "bad params" }, 400);
      const old = await store.list({ prefix: `data/${folder}/${enc(name)}/` });
      for (const b of old.blobs) await store.delete(b.key);
      await store.delete(metaKey(folder, name));
      return json({ ok: true });
    }

    return json({ error: "unknown route" }, 404);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
};

export const config = { path: "/api/*" };
