// Formulár "Pošli mi video z dashcamu" – Cloudflare Worker + R2
// Potrebné nastavenia vo Workeri:
//   R2 binding:  VIDEA          -> tvoj R2 bucket (napr. dashcam-videa)
//   Secret:      ADMIN_TOKEN    -> heslo do /admin
// Nepovinné premenné:
//   DISCORD_WEBHOOK   -> URL Discord webhooku (upozornenie na nové video)
//   MAX_FILE_GB       -> max. veľkosť jedného videa (predvolene 4)
//   STORAGE_LIMIT_GB  -> poistka, aby sa neprekročil free limit (predvolene 9.5)
//   ALLOWED_ORIGINS   -> adresy webu, z ktorých sa smie nahrávať (predvolene https://vychodnarublave.github.io)

const PART_SIZE = 20 * 1024 * 1024; // 20 MB na jeden kúsok
const DEFAULT_MAX_GB = 4;
const DEFAULT_STORAGE_LIMIT_GB = 9.5;
const ALLOWED_EXT = ["mp4", "mov", "mkv", "avi", "mts", "m2ts", "ts", "webm", "3gp", "m4v", "zip"];
const GB = 1024 * 1024 * 1024;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const p = url.pathname;
    const m = request.method;
    if (m === "OPTIONS" && p.startsWith("/api/")) return new Response(null, { status: 204, headers: cors(request, env) });
    try {
      if (p.startsWith("/api/")) return withCors(await route(request, env, ctx, url, p, m), request, env);
      if (m === "GET" && p === "/") return page(env);
      if (m === "GET" && p === "/admin") return await admin(env, url);
      if (m === "GET" && p === "/admin/dl") return await download(env, url);
      if (m === "POST" && p === "/admin/del") return await remove(env, url);
      return new Response("Nenájdené", { status: 404 });
    } catch (e) {
      return json({ error: "Chyba servera: " + ((e && e.message) || e) }, 500);
    }
  },
};

async function route(request, env, ctx, url, p, m) {
  try {
    if (m === "POST" && p === "/api/create") return await create(request, env);
    if (m === "PUT" && p === "/api/part") return await uploadPart(request, env, url);
    if (m === "POST" && p === "/api/complete") return await complete(request, env, ctx);
    if (m === "POST" && p === "/api/abort") return await abort(request, env);
    return new Response("Nenájdené", { status: 404 });
  } catch (e) {
    return json({ error: "Chyba servera: " + ((e && e.message) || e) }, 500);
  }
}

// ---------- CORS (aby formulár na webe mohol nahrávať sem) ----------
// ALLOWED_ORIGINS: čiarkou oddelené adresy webu, predvolene GitHub Pages
function cors(request, env) {
  const allowed = String(env.ALLOWED_ORIGINS || "https://vychodnarublave.github.io")
    .split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);
  const origin = request.headers.get("origin") || "";
  const h = { "access-control-allow-methods": "POST, PUT, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "86400", vary: "origin" };
  if (allowed.includes(origin)) h["access-control-allow-origin"] = origin;
  return h;
}
function withCors(res, request, env) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(cors(request, env))) r.headers.set(k, v);
  return r;
}

// ---------- pomocné ----------
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
function num(v, d) {
  const n = parseFloat(v);
  return n > 0 ? n : d;
}
function maxGb(env) {
  return num(env.MAX_FILE_GB, DEFAULT_MAX_GB);
}
function makeId() {
  const t = Date.now().toString(36).toUpperCase().slice(-5);
  const r = Math.random().toString(36).toUpperCase().slice(2, 5).padEnd(3, "0");
  return "DC-" + t + r;
}
function validKey(key, id) {
  return (
    typeof key === "string" &&
    key.startsWith("videa/") &&
    !key.includes("..") &&
    (!id || key.includes("/" + id + "-"))
  );
}
function validId(id) {
  return typeof id === "string" && /^DC-[A-Z0-9]{6,12}$/.test(id);
}
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function fmtSize(b) {
  return b >= GB ? (b / GB).toFixed(2) + " GB" : (b / 1048576).toFixed(1) + " MB";
}
async function listAll(env, prefix) {
  const out = [];
  let cursor;
  do {
    const r = await env.VIDEA.list({ prefix, cursor, limit: 1000 });
    out.push(...r.objects);
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  return out;
}

// ---------- API ----------
async function create(request, env) {
  const b = await request.json();
  const name = String(b.name || "").slice(0, 200);
  const size = Number(b.size);
  const ext = (name.split(".").pop() || "").toLowerCase();

  if (!ALLOWED_EXT.includes(ext))
    return json({ error: "Tento typ súboru nie je povolený. Pošli prosím video (mp4, mov…)." }, 400);
  if (!(size > 0) || size > maxGb(env) * GB)
    return json({ error: "Súbor je príliš veľký. Maximum je " + maxGb(env) + " GB – vystrihni prosím len úsek s incidentom." }, 400);

  const used = (await listAll(env, "videa/")).reduce((s, o) => s + o.size, 0);
  if (used + size > num(env.STORAGE_LIMIT_GB, DEFAULT_STORAGE_LIMIT_GB) * GB)
    return json({ error: "Úložisko je momentálne plné. Skús to prosím o pár dní." }, 507);

  const id = makeId();
  const day = new Date().toISOString().slice(0, 10);
  const safe = name.replace(/[^\w.\-]+/g, "_").slice(-80);
  const key = `videa/${day}/${id}-${safe}`;

  const mpu = await env.VIDEA.createMultipartUpload(key, {
    httpMetadata: { contentType: String(b.type || "application/octet-stream").slice(0, 100) },
    customMetadata: { id, original: encodeURIComponent(name) },
  });
  return json({ id, key, uploadId: mpu.uploadId, partSize: PART_SIZE });
}

async function uploadPart(request, env, url) {
  const key = url.searchParams.get("key");
  const uploadId = url.searchParams.get("uploadId");
  const n = parseInt(url.searchParams.get("part"), 10);
  const maxParts = Math.ceil((maxGb(env) * GB) / PART_SIZE);
  const len = Number(request.headers.get("content-length") || 0);

  if (!validKey(key) || !uploadId || !(n >= 1 && n <= maxParts))
    return json({ error: "Neplatná požiadavka." }, 400);
  if (!(len > 0) || len > PART_SIZE) return json({ error: "Neplatná veľkosť kúska." }, 413);

  try {
    const mpu = env.VIDEA.resumeMultipartUpload(key, uploadId);
    const part = await mpu.uploadPart(n, request.body);
    return json({ partNumber: part.partNumber, etag: part.etag });
  } catch (e) {
    // najčastejšie: nahrávanie vypršalo (staršie ako 7 dní) -> klient začne odznova
    return json({ error: "Nahrávanie už neexistuje." }, 409);
  }
}

async function complete(request, env, ctx) {
  const b = await request.json();
  if (!validId(b.id) || !validKey(b.key, b.id) || !b.uploadId)
    return json({ error: "Neplatná požiadavka." }, 400);

  const m = b.meta || {};
  if (!m.suhlas) return json({ error: "Treba potvrdiť súhlas so zverejnením." }, 400);
  const t = (v, n) => String(v || "").trim().slice(0, n);

  const parts = (Array.isArray(b.parts) ? b.parts : [])
    .map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) }))
    .sort((a, c) => a.partNumber - c.partNumber);
  if (!parts.length) return json({ error: "Video nie je nahrané." }, 400);

  let obj;
  try {
    obj = await env.VIDEA.resumeMultipartUpload(b.key, b.uploadId).complete(parts);
  } catch (e) {
    return json({ error: "Video sa nepodarilo dokončiť. Vyber ho prosím znova." }, 409);
  }

  const info = {
    id: b.id,
    key: b.key,
    size: obj.size,
    prijate: new Date().toISOString(),
    datum: t(m.datum, 20),
    cas: t(m.cas, 30),
    miesto: t(m.miesto, 200),
    popis: t(m.popis, 2000),
    email: t(m.email, 200),
    nick: t(m.nick, 100),
    suhlas: true,
  };
  await env.VIDEA.put(`info/${b.id}.json`, JSON.stringify(info, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });

  if (env.DISCORD_WEBHOOK) {
    const text =
      `🎥 **Nové video ${info.id}** (${fmtSize(info.size)})\n` +
      `📍 ${info.miesto || "-"}   📅 ${info.datum || "-"}   ⏱ ${info.cas || "-"}\n` +
      `${info.popis || ""}\n👤 ${info.nick || "-"}  ✉️ ${info.email || "-"}`;
    ctx.waitUntil(
      fetch(env.DISCORD_WEBHOOK, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: text.slice(0, 1900) }),
      }).catch(() => {})
    );
  }
  return json({ ok: true, id: info.id });
}

async function abort(request, env) {
  const b = await request.json().catch(() => ({}));
  if (validKey(b.key) && b.uploadId) {
    try {
      await env.VIDEA.resumeMultipartUpload(b.key, b.uploadId).abort();
    } catch (e) {}
  }
  return json({ ok: true });
}

// ---------- admin ----------
function authed(env, url) {
  return !!env.ADMIN_TOKEN && url.searchParams.get("t") === env.ADMIN_TOKEN;
}

async function admin(env, url) {
  if (!authed(env, url)) return new Response("Prístup zamietnutý", { status: 401 });
  const tok = encodeURIComponent(url.searchParams.get("t"));

  const infos = await listAll(env, "info/");
  const items = (
    await Promise.all(
      infos.map(async (o) => {
        const r = await env.VIDEA.get(o.key);
        return r ? r.json().catch(() => null) : null;
      })
    )
  )
    .filter(Boolean)
    .sort((a, b) => (a.prijate < b.prijate ? 1 : -1));

  const used = (await listAll(env, "videa/")).reduce((s, o) => s + o.size, 0);
  const limit = num(env.STORAGE_LIMIT_GB, DEFAULT_STORAGE_LIMIT_GB);

  const rows = items
    .map(
      (i) => `<tr>
  <td><b>${esc(i.id)}</b><br><small>${esc(new Date(i.prijate).toLocaleString("sk-SK", { timeZone: "Europe/Bratislava" }))}</small></td>
  <td>${esc(i.datum)}<br><small>čas: ${esc(i.cas)}</small></td>
  <td>${esc(i.miesto)}</td>
  <td class="p">${esc(i.popis)}</td>
  <td>${esc(i.nick)}<br><small>${esc(i.email)}</small></td>
  <td>${fmtSize(i.size || 0)}<br><a href="/admin/dl?t=${tok}&key=${encodeURIComponent(i.key)}">Stiahnuť</a>
  <form method="post" action="/admin/del?t=${tok}&id=${encodeURIComponent(i.id)}" onsubmit="return confirm('Naozaj zmazať video ${esc(i.id)}? Nedá sa to vrátiť.')"><button class="del">Zmazať</button></form></td>
</tr>`
    )
    .join("");

  const html = `<!doctype html><html lang="sk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Prijaté videá</title><style>
body{margin:0;padding:24px;background:#0f1115;color:#e9ecf1;font:14px/1.45 system-ui,sans-serif}
h1{margin:0 0 4px}.s{color:#9aa3b2;margin-bottom:16px}
table{width:100%;border-collapse:collapse;background:#181b22;border-radius:12px;overflow:hidden}
th,td{padding:10px;border-bottom:1px solid #2a2f3a;text-align:left;vertical-align:top}
th{background:#20242d}.del{margin-top:8px;padding:6px 10px;border:1px solid #ff6b6b;border-radius:8px;background:none;color:#ff6b6b;font:inherit;cursor:pointer}small{color:#9aa3b2}a{color:#ff8a1f}.p{max-width:360px;white-space:pre-wrap}
</style></head><body>
<h1>Prijaté videá (${items.length})</h1>
<div class="s">Využité miesto: ${fmtSize(used)} z ${limit} GB</div>
<table><tr><th>Číslo / prijaté</th><th>Dátum</th><th>Miesto</th><th>Popis</th><th>Autor</th><th>Video</th></tr>
${rows || '<tr><td colspan="6">Zatiaľ nič.</td></tr>'}</table></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function remove(env, url) {
  if (!authed(env, url)) return new Response("Prístup zamietnutý", { status: 401 });
  const id = url.searchParams.get("id");
  if (!validId(id)) return new Response("Zlá požiadavka", { status: 400 });
  const r = await env.VIDEA.get(`info/${id}.json`);
  const info = r ? await r.json().catch(() => null) : null;
  if (info && validKey(info.key, id)) await env.VIDEA.delete(info.key);
  await env.VIDEA.delete(`info/${id}.json`);
  return Response.redirect(new URL("/admin?t=" + encodeURIComponent(url.searchParams.get("t")), url).toString(), 303);
}

async function download(env, url) {
  if (!authed(env, url)) return new Response("Prístup zamietnutý", { status: 401 });
  const key = url.searchParams.get("key");
  if (!validKey(key)) return new Response("Zlá požiadavka", { status: 400 });
  const obj = await env.VIDEA.get(key);
  if (!obj) return new Response("Video už neexistuje (mohlo byť zmazané po 90 dňoch).", { status: 404 });
  const fname = key.split("/").pop();
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType || "application/octet-stream",
      "content-length": String(obj.size),
      "content-disposition": `attachment; filename="${fname}"`,
    },
  });
}

// ---------- stránka ----------
function page(env) {
  const html = PAGE.split("__MAXGB__").join(String(maxGb(env)));
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

const PAGE = `<!doctype html>
<html lang="sk"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pošli video – Východňar u Blave</title>
<style>
:root{--bg:#0f1115;--card:#181b22;--line:#2a2f3a;--txt:#e9ecf1;--mut:#9aa3b2;--acc:#ff8a1f;--ok:#3ccf7a;--err:#ff6b6b}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(1200px 600px at 50% -220px,#3a2410,transparent),var(--bg);color:var(--txt);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:640px;margin:0 auto;padding:36px 16px 64px}
h1{font-size:28px;line-height:1.2;margin:0 0 8px}
.sub{color:var(--mut);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px;margin-bottom:16px}
.drop{display:block;border:2px dashed var(--line);border-radius:14px;padding:30px 16px;text-align:center;cursor:pointer;transition:.2s}
.drop:hover,.drop.over{border-color:var(--acc);background:rgba(255,138,31,.06)}
.drop input{display:none}
.big{font-size:18px;font-weight:600;word-break:break-word}
.bar{height:10px;background:#0b0d11;border-radius:99px;overflow:hidden;margin:16px 0 6px;border:1px solid var(--line)}
.bar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#ff6a00,#ffb347);transition:width .3s}
.stat{display:flex;justify-content:space-between;color:var(--mut);font-size:14px;gap:8px;flex-wrap:wrap}
label.f{display:block;margin:14px 0 6px;font-weight:600;font-size:14px}
input[type=text],input[type=email],input[type=date],textarea{width:100%;padding:11px 12px;border-radius:10px;border:1px solid var(--line);background:#0f1218;color:var(--txt);font:inherit;color-scheme:dark}
input:focus,textarea:focus{outline:none;border-color:var(--acc)}
textarea{min-height:90px;resize:vertical}
.row{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}
@media(max-width:520px){.row{grid-template-columns:1fr}}
.hint{color:var(--mut);font-size:13px;margin-top:4px}
.chk{display:flex;gap:10px;align-items:flex-start;margin-top:18px;font-size:14px;cursor:pointer}
.chk input{margin-top:3px;width:18px;height:18px;flex:none;accent-color:var(--acc)}
button{width:100%;margin-top:20px;padding:14px;border:0;border-radius:12px;background:var(--acc);color:#1a0f00;font:600 17px system-ui,sans-serif;cursor:pointer}
button:disabled{opacity:.55;cursor:not-allowed}
.msg{margin-top:10px;font-size:14px;min-height:1px}
.msg.err{color:var(--err)}.msg.ok{color:var(--ok)}
.resume{background:#2a1d10;border-color:#5a3a14;font-size:15px}
.done{text-align:center}
.done .num{font-size:32px;font-weight:700;color:var(--acc);letter-spacing:1px;margin:6px 0 10px}
.foot{color:var(--mut);font-size:13px;text-align:center;margin-top:24px}
a{color:var(--acc)}
.hidden{display:none}
</style></head>
<body><div class="wrap">
<h1>Pošli mi video z dashcamu 🎥</h1>
<p class="sub">Zažil si na ceste niečo zaujímavé? Pošli mi záznam a možno sa objaví vo videu na
<a href="https://www.instagram.com/vychodnar.u.blave" target="_blank" rel="noopener">Východňar u Blave</a>.</p>

<div id="resumeBox" class="card resume hidden"></div>

<form id="form" novalidate>
<div class="card">
  <label class="drop" id="drop">
    <input type="file" id="file" accept="video/*,.mts,.m2ts,.mkv,.zip">
    <div class="big" id="dropTitle">Klikni a vyber video</div>
    <div class="hint" id="dropHint">alebo ho sem pretiahni · max. __MAXGB__ GB · z mobilu aj z PC</div>
  </label>
  <div id="prog" class="hidden">
    <div class="bar"><i id="barI"></i></div>
    <div class="stat"><span id="pct">0 %</span><span id="speed"></span><span id="eta"></span></div>
  </div>
  <div class="msg" id="upMsg"></div>
  <p class="hint">💡 Pošli prosím len úsek s incidentom (stačí 30 s – 1 min), nie celú jazdu.
  Kým sa video nahráva, môžeš vypĺňať formulár.</p>
</div>

<div class="card">
  <div class="row">
    <div><label class="f" for="datum">Dátum</label><input type="date" id="datum"></div>
    <div><label class="f" for="cas">Čas incidentu vo videu *</label><input type="text" id="cas" placeholder="napr. 2:30"></div>
  </div>
  <label class="f" for="miesto">Miesto</label>
  <input type="text" id="miesto" placeholder="napr. Bratislava, Prístavný most">
  <label class="f" for="popis">Čo sa stalo?</label>
  <textarea id="popis" placeholder="Stručne opíš situáciu…"></textarea>
  <div class="row">
    <div><label class="f" for="email">E-mail</label><input type="email" id="email" placeholder="ty@email.sk">
      <div class="hint">Len aby som ti dal vedieť, keď video použijem.</div></div>
    <div><label class="f" for="nick">Meno / nick do videa</label><input type="text" id="nick" placeholder="nepovinné">
      <div class="hint">Ak chceš byť vo videu spomenutý.</div></div>
  </div>
  <label class="chk"><input type="checkbox" id="suhlas">
    <span>Potvrdzujem, že video som natočil ja (alebo mám súhlas autora), a súhlasím, aby ho Východňar u Blave
    bezplatne použil, upravil a zverejnil, aj v speňažených videách na YouTube, TikToku a Instagrame. *</span></label>
  <button type="submit" id="send">Odoslať video</button>
  <div class="msg" id="sendMsg"></div>
</div>
</form>

<div id="doneBox" class="card done hidden">
  <div class="big">✅ Hotovo, ďakujem!</div>
  <p>Číslo tvojho videa:</p>
  <div class="num" id="doneId"></div>
  <p class="hint">Ak ho použijem a nechal si e-mail, dám ti vedieť.</p>
  <button type="button" onclick="location.reload()">Poslať ďalšie video</button>
</div>

<p class="foot">Viac videí pošli po jednom – každé dostane vlastné číslo.<br>
E-mail nikomu neposkytnem. Nepoužité klipy sa automaticky mažú po 90 dňoch.</p>
</div>

<script>
var MAX_GB = __MAXGB__, MAX_BYTES = MAX_GB * 1073741824;
var PARALLEL = 3, LS = "dashcam_upload_v1";
var st = null, uploading = false, uploadDone = false, wantSend = false, sent = false;
var inflight = {}, lastT = 0, lastB = 0, speed = 0;
function $(id){ return document.getElementById(id); }

function fmt(b){ return b >= 1073741824 ? (b/1073741824).toFixed(2) + " GB" : (b/1048576).toFixed(1) + " MB"; }
function escapeHtml(s){ var d = document.createElement("div"); d.textContent = s; return d.innerHTML; }
function upMsg(t, cls){ var e = $("upMsg"); e.textContent = t || ""; e.className = "msg" + (cls ? " " + cls : ""); }
function sendMsg(t, cls){ var e = $("sendMsg"); e.textContent = t || ""; e.className = "msg" + (cls ? " " + cls : ""); }
function save(){ try{ localStorage.setItem(LS, JSON.stringify({sig:st.sig,name:st.name,size:st.size,id:st.id,key:st.key,uploadId:st.uploadId,partSize:st.partSize,parts:st.parts})); }catch(e){} }
function load(){ try{ return JSON.parse(localStorage.getItem(LS) || "null"); }catch(e){ return null; } }
function clearSaved(){ try{ localStorage.removeItem(LS); }catch(e){} }
function sleep(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }

async function api(path, body){
  var r = await fetch(path, {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(body)});
  var j = {}; try{ j = await r.json(); }catch(e){}
  if(!r.ok){ var err = new Error(j.error || ("Chyba " + r.status)); err.status = r.status; throw err; }
  return j;
}

// nedokončené nahrávanie z minula
(function(){
  var s = load(); if(!s || !s.size) return;
  var total = Math.ceil(s.size / s.partSize), done = Object.keys(s.parts || {}).length;
  var b = $("resumeBox"); b.classList.remove("hidden");
  b.innerHTML = "<b>Máš nedokončené nahrávanie</b><br>" + escapeHtml(s.name) + " – " + Math.floor(done/total*100) +
    " %. Vyber ten istý súbor znova a nahrávanie bude pokračovať tam, kde skončilo.";
})();

$("file").addEventListener("change", function(){ if(this.files[0]) pick(this.files[0]); this.value = ""; });
var drop = $("drop");
drop.addEventListener("dragover", function(e){ e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", function(){ drop.classList.remove("over"); });
drop.addEventListener("drop", function(e){ e.preventDefault(); drop.classList.remove("over");
  if(e.dataTransfer.files[0]) pick(e.dataTransfer.files[0]); });

async function pick(file){
  if(uploading){ upMsg("Počkaj, kým sa dokončí aktuálne nahrávanie.", "err"); return; }
  if(file.size > MAX_BYTES){ upMsg("Súbor má " + fmt(file.size) + ", maximum je " + MAX_GB + " GB. Vystrihni prosím len úsek s incidentom.", "err"); return; }
  $("dropTitle").textContent = file.name;
  $("dropHint").textContent = fmt(file.size);
  $("prog").classList.remove("hidden");
  upMsg("");
  var sig = file.name + "|" + file.size + "|" + file.lastModified;
  var s = load();
  uploading = true; uploadDone = false; speed = 0;
  try{
    if(s && s.sig === sig){ st = s; st.file = file; upMsg("Pokračujem v nahrávaní…"); }
    else{
      if(s){ api("/api/abort", {key:s.key, uploadId:s.uploadId}).catch(function(){}); clearSaved(); }
      await createNew(file, sig);
    }
    $("resumeBox").classList.add("hidden");
    await runUpload();
  }catch(e){
    uploading = false; upMsg(e.message, "err");
    if(wantSend){ wantSend = false; $("send").disabled = false; sendMsg(""); }
  }
}

async function createNew(file, sig){
  var r = await api("/api/create", {name:file.name, size:file.size, type:file.type});
  st = {sig:sig, name:file.name, size:file.size, id:r.id, key:r.key, uploadId:r.uploadId, partSize:r.partSize, parts:{}, file:file};
  save();
}

function partLen(n){ return Math.min(st.partSize, st.size - (n-1)*st.partSize); }
function doneBytes(){ var b = 0; for(var k in st.parts) b += partLen(+k); return b; }

function updateProgress(){
  if(!st) return;
  var b = doneBytes(); for(var k in inflight) b += inflight[k];
  if(uploadDone) b = st.size;
  var p = Math.min(100, b / st.size * 100);
  $("barI").style.width = p + "%";
  $("pct").textContent = Math.floor(p) + " %  (" + fmt(b) + " / " + fmt(st.size) + ")";
  var now = Date.now();
  if(now - lastT > 1000){
    var cur = (b - lastB) / ((now - lastT) / 1000);
    if(cur >= 0) speed = speed ? speed * 0.7 + cur * 0.3 : cur;
    lastT = now; lastB = b;
  }
  if(uploadDone){ $("speed").textContent = ""; $("eta").textContent = ""; return; }
  $("speed").textContent = speed > 0 ? fmt(speed) + "/s" : "";
  if(speed > 1000){
    var s = Math.round((st.size - b) / speed);
    $("eta").textContent = "zostáva " + (s >= 60 ? Math.floor(s/60) + " min " : "") + (s % 60) + " s";
  }
}

async function runUpload(){
  var total = Math.ceil(st.size / st.partSize), queue = [], restart = false;
  for(var n = 1; n <= total; n++) if(!st.parts[n]) queue.push(n);
  inflight = {}; lastT = Date.now(); lastB = doneBytes(); updateProgress();
  async function worker(){
    while(queue.length && !restart){
      var n = queue.shift();
      try{ await partWithRetry(n); }
      catch(e){ if(e.status === 409){ restart = true; } else throw e; }
    }
  }
  var ws = []; for(var i = 0; i < PARALLEL; i++) ws.push(worker());
  await Promise.all(ws);
  if(restart){
    clearSaved(); upMsg("Predchádzajúce nahrávanie vypršalo, začínam odznova…");
    await createNew(st.file, st.sig); return runUpload();
  }
  uploading = false; uploadDone = true; updateProgress();
  upMsg("✅ Video je nahrané." + (wantSend ? "" : " Vyplň formulár a klikni na Odoslať."), "ok");
  if(wantSend) finalize();
}

async function partWithRetry(n){
  var wait = 1000;
  while(true){
    try{
      var etag = await sendPart(n);
      delete inflight[n]; st.parts[n] = etag; save(); updateProgress();
      if($("upMsg").dataset.retry === "1"){ $("upMsg").dataset.retry = ""; upMsg(""); }
      return;
    }catch(e){
      delete inflight[n];
      if(e.status && e.status < 500 && e.status !== 429) throw e;
      upMsg("Pripojenie vypadlo, skúšam znova… Nechaj stránku otvorenú."); $("upMsg").dataset.retry = "1";
      await sleep(wait); wait = Math.min(wait * 2, 15000);
    }
  }
}

function sendPart(n){
  return new Promise(function(resolve, reject){
    var start = (n-1) * st.partSize;
    var blob = st.file.slice(start, start + partLen(n));
    var x = new XMLHttpRequest();
    x.open("PUT", "/api/part?key=" + encodeURIComponent(st.key) + "&uploadId=" + encodeURIComponent(st.uploadId) + "&part=" + n);
    x.timeout = 300000;
    x.upload.onprogress = function(e){ inflight[n] = e.loaded; updateProgress(); };
    x.onload = function(){
      var j = {}; try{ j = JSON.parse(x.responseText); }catch(e){}
      if(x.status === 200 && j.etag) resolve(j.etag);
      else { var er = new Error(j.error || ("Chyba " + x.status)); er.status = x.status; reject(er); }
    };
    x.onerror = function(){ reject(new Error("Chyba siete")); };
    x.ontimeout = function(){ reject(new Error("Vypršal čas")); };
    x.send(blob);
  });
}

$("form").addEventListener("submit", function(e){
  e.preventDefault();
  if(!st){ sendMsg("Najprv vyber video.", "err"); return; }
  if(!$("cas").value.trim()){ sendMsg("Vyplň čas incidentu vo videu (napr. 2:30).", "err"); $("cas").focus(); return; }
  var em = $("email").value.trim();
  if(em && em.indexOf("@") < 1){ sendMsg("E-mail nevyzerá správne.", "err"); $("email").focus(); return; }
  if(!$("suhlas").checked){ sendMsg("Treba potvrdiť súhlas so zverejnením.", "err"); return; }
  if(!uploading && !uploadDone){ sendMsg("Nahrávanie sa nepodarilo, vyber video znova.", "err"); return; }
  wantSend = true; $("send").disabled = true;
  if(uploadDone) finalize();
  else sendMsg("Odošle sa automaticky hneď, ako sa video dorazí nahrávať. Nechaj stránku otvorenú.");
});

async function finalize(){
  sendMsg("Odosielam…");
  try{
    var parts = Object.keys(st.parts).map(function(k){ return {partNumber:+k, etag:st.parts[k]}; });
    var r = await api("/api/complete", {id:st.id, key:st.key, uploadId:st.uploadId, parts:parts, meta:{
      datum:$("datum").value, cas:$("cas").value, miesto:$("miesto").value, popis:$("popis").value,
      email:$("email").value, nick:$("nick").value, suhlas:$("suhlas").checked }});
    sent = true; clearSaved();
    $("form").classList.add("hidden");
    $("doneId").textContent = r.id;
    $("doneBox").classList.remove("hidden");
    window.scrollTo(0, 0);
  }catch(e){
    wantSend = false; $("send").disabled = false; sendMsg(e.message, "err");
  }
}

window.addEventListener("beforeunload", function(e){
  if(uploading || (uploadDone && !sent)){ e.preventDefault(); e.returnValue = ""; }
});
</script>
</body></html>`;
