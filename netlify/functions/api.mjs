import { getStore } from "@netlify/blobs";
import { createHmac, timingSafeEqual } from "node:crypto";

// ข้อมูลเอกสารทั้งหมด (items, reg, config, log, ...) และไฟล์รูป/เอกสารแนบ เก็บใน Netlify Blobs
const docs = () => getStore({ name: "s19-data", consistency: "strong" });
const files = () => getStore({ name: "s19-files", consistency: "strong" });

const CHG_TTL = 15 * 60 * 1000; // เก็บประวัติการเปลี่ยนแปลงไว้ 15 นาที สำหรับอัปเดตเรียลไทม์
const SESSION_DAYS = 30;
const COOKIE = "s19s";
const VER = "2026-12-18.1"; // ต้องตรงกับเวอร์ชันของ public/index.html
const PW_MASK = "•"; // ค่าที่ส่งให้หน้าเว็บแทนรหัสผ่านจริง (ไม่ส่งรหัสผ่านออกจากเซิร์ฟเวอร์)

const enc = (s) => encodeURIComponent(String(s));
const dec = (s) => decodeURIComponent(s);
const san = (s) => String(s ?? "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 40);
const pad = (n) => Math.max(0, Math.floor(n)).toString(36).padStart(9, "0");
const rid = (n = 20) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => (b % 36).toString(36)).join("");
const json = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

const keyOf = (c, id) => `d/${c}/${enc(id)}`;
function splitPath(p) {
  const i = String(p || "").lastIndexOf("/");
  if (i <= 0) throw new Error("bad path");
  return [p.slice(0, i), p.slice(i + 1)];
}
// log: ใช้คีย์เรียงตามเวลา + รหัสเครื่องจักร เพื่อดึงรายการล่าสุด/ตามเครื่องได้เร็ว
const logId = (d) => `${pad(Number(d && d.at) || Date.now())}_${san(d && d.mid)}_${rid(8)}`;

async function getMany(st, keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += 64) {
    const part = await Promise.all(keys.slice(i, i + 64).map((k) => st.get(k, { type: "json" }).catch(() => null)));
    out.push(...part);
  }
  return out;
}
async function listKeys(st, prefix) {
  const { blobs } = await st.list({ prefix });
  return blobs.map((b) => b.key);
}
async function mark(st, c, id) {
  await st.set(`_chg/${pad(Date.now())}~${enc(c)}~${enc(id)}`, "1");
  if (Math.random() < 0.05) prune(st).catch(() => {});
}
async function prune(st) {
  const lim = pad(Date.now() - CHG_TTL);
  const old = (await listKeys(st, "_chg/")).filter((k) => k.slice(5, 14) < lim).slice(0, 300);
  await Promise.all(old.map((k) => st.delete(k)));
}

/* ================= การเข้าสู่ระบบ: ใช้ผู้ใช้/รหัสผ่าน/บทบาทจากหน้า "ตั้งค่า" ของแอปโดยตรง ================= */
const b64u = (s) => Buffer.from(s).toString("base64url");
const unb64u = (s) => Buffer.from(s, "base64url").toString();

async function secret(st) {
  if (process.env.S19_SECRET) return process.env.S19_SECRET;
  let s = await st.get("_meta/secret", { type: "text" });
  if (!s) { s = rid(48); await st.set("_meta/secret", s); }
  return s;
}
// ฟังก์ชันแฮชรหัสผ่านแบบเดียวกับหน้าเว็บ (ใช้กับการกู้รหัสผ่าน)
function pwHashS(p) { let h1 = 0xdeadbeef ^ 7, h2 = 0x41c6ce57 ^ 7; const s = "s19|" + p; for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); } h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909); h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909); return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0"); }
const sign = (sec, data) => createHmac("sha256", sec).update(data).digest("base64url");
const pwFp = (sec, pw) => sign(sec, "pw|" + String(pw || "")).slice(0, 16); // ลายนิ้วมือรหัสผ่าน: เปลี่ยนรหัส = เซสชันเดิมใช้ไม่ได้

async function loadSettings(st) {
  return (await st.get(keyOf("config", "settings"), { type: "json" })) || {};
}
const authUsers = (cfg) => (cfg.users || []).filter((u) => u && u.pw && u.pw !== PW_MASK);
const canSettings = (cfg, u) =>
  !!u && (u.custom ? (u.perms || []).includes("settings") : u.role === "admin" || (((cfg.roles || {})[u.role] || {}).perms || []).includes("settings"));

function readCookie(req) {
  const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)"));
  return m ? m[1] : "";
}
function cookieHeader(req, value, maxAge) {
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}
// ตรวจเซสชันกับการตั้งค่าล่าสุดทุกครั้ง: ผู้ใช้ต้องยังอยู่ ยังเปิดใช้งาน และรหัสผ่านต้องไม่ถูกเปลี่ยน
async function session(req, st, cfg) {
  const raw = readCookie(req);
  if (!raw) return null;
  const [body, sig] = raw.split(".");
  if (!body || !sig) return null;
  const sec = await secret(st);
  const good = sign(sec, body);
  const a = Buffer.from(sig), b = Buffer.from(good);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let p;
  try { p = JSON.parse(unb64u(body)); } catch { return null; }
  if (!p || Date.now() - p.t > SESSION_DAYS * 864e5) return null;
  const u = authUsers(cfg).find((x) => x.key === p.k);
  if (!u || u.on === false) return null;
  if (pwFp(sec, u.pw) !== p.v) return null;
  return u;
}
// ไม่ส่งรหัสผ่าน (แม้แต่ค่าแฮช) ออกไปยังหน้าเว็บ
function maskSettings(d) {
  if (!d || !Array.isArray(d.users)) return d;
  return { ...d, users: d.users.map((u) => (u && u.pw ? { ...u, pw: PW_MASK } : u)) };
}
const maskIf = (c, id, d) => (c === "config" && id === "settings" ? maskSettings(d) : d);
// รวมการตั้งค่าที่ส่งมา: ผู้ใช้ที่ไม่ได้เปลี่ยนรหัสผ่าน (ค่า •) ใช้รหัสเดิม
function mergeSettings(incoming, stored) {
  if (!incoming || !Array.isArray(incoming.users)) return incoming;
  const old = (stored && stored.users) || [];
  const byKey = new Map(old.filter((u) => u && u.key).map((u) => [u.key, u]));
  const byName = new Map(old.filter((u) => u && u.name).map((u) => [u.name, u]));
  incoming.users = incoming.users.map((u) => {
    if (!u || u.pw !== PW_MASK) return u;
    const o = byKey.get(u.key) || byName.get(u.name);
    const n = { ...u };
    if (o && o.pw && o.pw !== PW_MASK) n.pw = o.pw; else delete n.pw;
    return n;
  });
  return incoming;
}

export default async (req) => {
  const u = new URL(req.url);
  let p = u.pathname.replace(/^\/api/, "");
  if (u.pathname.startsWith("/_blob/")) p = "/asset/" + u.pathname.slice(7); // ลิงก์รูปเดิมจากระบบเก่า
  const m = req.method;
  try {
    const st = docs();

    const cfg = await loadSettings(st);
    const open = authUsers(cfg).length === 0; // ยังไม่ได้ตั้งรหัสผ่านให้ใคร = เปิดให้ตั้งค่าครั้งแรก
    const me = open ? null : await session(req, st, cfg);

    /* ---------- รูป/ไฟล์: เปิดได้เฉพาะผู้ที่เข้าสู่ระบบแล้ว (ยกเว้นโลโก้บนหน้าเข้าสู่ระบบ) ---------- */
    if ((p === "/asset" || p.startsWith("/asset/")) && m === "GET") {
      const id = p.slice(7);
      const isLogo = !!id && String(((cfg.gen || {}).logo) || "").endsWith("/" + id);
      if (!open && !me && !isLogo) {
        return new Response("ต้องเข้าสู่ระบบก่อนจึงจะเปิดไฟล์นี้ได้ / Please sign in to open this file", {
          status: 401, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        });
      }
      const cc = isLogo ? "public, max-age=3600" : "private, max-age=86400";
      const range = req.headers.get("range");
      // วิดีโอ: Safari บน iPhone/iPad เล่นวิดีโอได้เฉพาะเมื่อเซิร์ฟเวอร์ส่งไฟล์เป็นช่วง (HTTP Range / 206)
      if (range) {
        const r = await files().getWithMetadata(id, { type: "arrayBuffer" });
        if (!r) return new Response("not found", { status: 404 });
        const buf = new Uint8Array(r.data), size = buf.length, type = (r.metadata && r.metadata.type) || "application/octet-stream";
        const mm = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        let start = 0, end = size - 1;
        if (mm) {
          if (mm[1] === "" && mm[2] !== "") { start = Math.max(0, size - Number(mm[2])); }
          else { start = Number(mm[1] || 0); if (mm[2] !== "") end = Math.min(size - 1, Number(mm[2])); }
        }
        if (!mm || start >= size || start > end) {
          return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, "accept-ranges": "bytes" } });
        }
        return new Response(buf.slice(start, end + 1), {
          status: 206,
          headers: { "content-type": type, "content-range": `bytes ${start}-${end}/${size}`, "content-length": String(end - start + 1), "accept-ranges": "bytes", "cache-control": cc },
        });
      }
      const r = await files().getWithMetadata(id, { type: "stream" });
      if (!r) return new Response("not found", { status: 404 });
      return new Response(r.data, {
        headers: { "content-type": (r.metadata && r.metadata.type) || "application/octet-stream", "accept-ranges": "bytes", "cache-control": cc },
      });
    }

    /* ---------- เข้าสู่ระบบ / ออกจากระบบ ---------- */
    if (p === "/login" && m === "POST") {
      const { u: name, h } = await req.json();
      const un = String(name || "").trim().toLowerCase();
      // กู้รหัสผ่าน (ใช้เมื่อลืมรหัส): ตั้ง Environment variable S19_RESET_ADMIN = "ชื่อผู้ใช้:รหัสผ่านใหม่" แล้ว deploy
      const rs = String(process.env.S19_RESET_ADMIN || "");
      if (rs.includes(":")) {
        const i = rs.indexOf(":"), rk = rs.slice(0, i).trim().toLowerCase(), rp = rs.slice(i + 1);
        const ru = (cfg.users || []).find((x) => (x.key || "").toLowerCase() === rk || (x.name || "").toLowerCase() === rk);
        if (ru && un === rk && h && String(h) === pwHashS(rp)) {
          ru.pw = pwHashS(rp); ru.on = true;
          await st.setJSON(keyOf("config", "settings"), cfg); await mark(st, "config", "settings");
        }
      }
      const user = authUsers(cfg).find((x) => x.on !== false && ((x.key || "").toLowerCase() === un || (x.name || "").toLowerCase() === un));
      if (!user || !h || String(h) !== user.pw) {
        await new Promise((r) => setTimeout(r, 600));
        return json({ error: "wrong" }, 401);
      }
      const sec = await secret(st);
      const body = b64u(JSON.stringify({ k: user.key, v: pwFp(sec, user.pw), t: Date.now() }));
      return json({ ok: true, key: user.key }, 200, { "set-cookie": cookieHeader(req, body + "." + sign(sec, body), SESSION_DAYS * 86400) });
    }
    if (p === "/logout") return json({ ok: true }, 200, { "set-cookie": cookieHeader(req, "", 0) });
    if (p === "/me") return json({ open, ver: VER, user: me ? { key: me.key, role: me.role } : null });

    /* ---------- อ่านการตั้งค่า (ไม่ต้องเข้าสู่ระบบ เพื่อแสดงหน้าเข้าสู่ระบบ) ---------- */
    const cParam = u.searchParams.get("c");
    const pParam = u.searchParams.get("p") || "";
    // การตั้งค่า (ซ่อนรหัสผ่าน) และสถานะการล็อกอินซ้อน อ่านได้ก่อนเข้าสู่ระบบ
    const publicRead = m === "GET" && ((p === "/list" && (cParam === "config" || cParam === "sess")) || (p === "/doc" && (pParam.startsWith("config/") || pParam.startsWith("sess/"))));

    if (!open && !me && !publicRead) return json({ error: "auth" }, 401);

    /* ---------- อัปโหลด / ลบไฟล์ ---------- */
    if (p === "/asset" || p.startsWith("/asset/")) {
      const fs = files();
      let id = p.slice(7);
      if (m === "POST" || m === "PUT") {
        if (m === "POST" || !id) id = rid(32);
        if (!/^[A-Za-z0-9_-]{4,80}$/.test(id)) return json({ error: "bad id" }, 400);
        const type = req.headers.get("content-type") || "application/octet-stream";
        await fs.set(id, await req.arrayBuffer(), { metadata: { type } });
        return json({ id, url: "/_blob/" + id });
      }
      if (m === "DELETE") { if (id) await fs.delete(id); return new Response(null, { status: 204 }); }
    }

    /* ---------- อ่านทั้ง collection ---------- */
    if (p === "/list" && m === "GET") {
      const c = cParam;
      if (!c) return json({ error: "c required" }, 400);
      const pre = `d/${c}/`;
      const ws = u.searchParams.getAll("w").map((x) => { const i = x.indexOf("=="); return { f: x.slice(0, i), v: JSON.parse(x.slice(i + 2)) }; });
      const o = u.searchParams.get("o");
      const l = Number(u.searchParams.get("l")) || 0;
      let keys = await listKeys(st, pre);
      if (c === "log") {
        if (ws.length === 1 && ws[0].f === "mid") { const s = `_${san(ws[0].v)}_`; keys = keys.filter((k) => k.includes(s)); }
        keys.sort().reverse();
        if (l && (!o || o === "at:desc")) keys = keys.slice(0, l);
      }
      const vals = await getMany(st, keys);
      let out = keys.map((k, i) => { const id = dec(k.slice(pre.length)); return { id, data: maskIf(c, id, vals[i]) }; }).filter((x) => x.data != null);
      out = out.filter((x) => ws.every((w) => x.data[w.f] === w.v));
      if (o) {
        const [f, dir] = o.split(":"), s = dir === "desc" ? -1 : 1;
        out.sort((a, b) => { const A = a.data[f], B = b.data[f]; return (A > B ? 1 : A < B ? -1 : 0) * s; });
      }
      if (l) out = out.slice(0, l);
      return json({ now: Date.now(), docs: out });
    }

    /* ---------- การเปลี่ยนแปลงล่าสุด (เรียลไทม์แบบ polling) ---------- */
    if (p === "/changes" && m === "GET") {
      const since = Number(u.searchParams.get("since")) || 0, now = Date.now();
      if (!since) return json({ now, changes: [] });
      if (since < now - CHG_TTL + 60000) return json({ now, reset: true, changes: [] });
      // หลังนำเข้าข้อมูล ให้ทุกเครื่องโหลดข้อมูลใหม่ทั้งหมด
      const epoch = Number(await st.get("_meta/epoch", { type: "text" })) || 0;
      if (epoch && epoch >= since - 5000) return json({ now, reset: true, changes: [] });
      const from = pad(since - 5000);
      const seen = new Map();
      for (const k of await listKeys(st, "_chg/")) {
        const t = k.slice(5);
        if (t.slice(0, 9) < from) continue;
        const [, c, id] = t.split("~");
        seen.set(c + "~" + id, [dec(c), dec(id)]);
      }
      const arr = [...seen.values()];
      const vals = await getMany(st, arr.map(([c, id]) => keyOf(c, id)));
      return json({ now, changes: arr.map(([c, id], i) => ({ c, id, data: maskIf(c, id, vals[i]) })) });
    }

    /* ---------- เอกสารเดี่ยว ---------- */
    if (p === "/doc") {
      if (m === "POST") {
        const c = cParam;
        const d = await req.json();
        const id = c === "log" ? logId(d) : rid(20);
        await st.setJSON(keyOf(c, id), d);
        await mark(st, c, id);
        return json({ id });
      }
      const [c, id] = splitPath(pParam);
      const k = keyOf(c, id);
      const isSettings = c === "config" && id === "settings";
      if (m === "GET") { const d = await st.get(k, { type: "json" }); return json({ exists: d != null, data: maskIf(c, id, d) }); }
      // เฉพาะผู้มีสิทธิ์จัดการตั้งค่า (หรือยังไม่เคยตั้งผู้ใช้) จึงแก้การตั้งค่าได้
      if (isSettings && !open && !canSettings(cfg, me)) return json({ error: "forbidden" }, 403);
      if (m === "PUT") {
        let d = await req.json();
        if (isSettings) d = mergeSettings(d, cfg);
        await st.setJSON(k, d); await mark(st, c, id);
        return json({ ok: true });
      }
      if (m === "PATCH") {
        let d = Object.assign({}, (await st.get(k, { type: "json" })) || {}, await req.json());
        if (isSettings) d = mergeSettings(d, cfg);
        await st.setJSON(k, d); await mark(st, c, id);
        return json({ ok: true, data: maskIf(c, id, d) });
      }
      if (m === "DELETE") {
        if (isSettings) return json({ error: "forbidden" }, 403);
        await st.delete(k); await mark(st, c, id);
        return new Response(null, { status: 204 });
      }
    }

    /* ---------- นำเข้าข้อมูลจากระบบเดิม (ผู้ดูแลระบบ) ---------- */
    if (p === "/import" && m === "POST") {
      if (!open && !canSettings(cfg, me)) return json({ error: "forbidden" }, 403);
      const { docs: list = [] } = await req.json();
      for (let i = 0; i < list.length; i += 32) {
        await Promise.all(list.slice(i, i + 32).map(({ c, id, data }) => {
          const key = c === "log" ? keyOf(c, `${pad(Number(data && data.at) || 0)}_${san(data && data.mid)}_${san(id).slice(0, 16) || rid(8)}`) : keyOf(c, id);
          return st.setJSON(key, data);
        }));
      }
      await st.set("_meta/epoch", String(Date.now()));
      return json({ ok: true, n: list.length });
    }

    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
};

export const config = { path: ["/api/*", "/_blob/*"] };
