// 2026 像素跑酷 · 分享版智能功能后台
// Cloudflare Worker 兼容（也可用 server.mjs 在 Node 本地跑）。
// 买家只拿到解锁码；LongCat key 只存在后台环境变量里，永不下发到页面。
//
// 环境变量（部署时在云平台后台填，不要写进代码）：
//   LONGCAT_API_KEY   必填，LongCat 的 key
//   UNLOCK_CODES      必填，解锁码列表，逗号分隔，可带每日限额后缀，如
//                     "MY2026-A1B2C3,MY2026-D4E5F6:30"（不写限额用 DAILY_LIMIT）
//   SESSION_SECRET    建议填，一串随机字符，用来签发解锁后的凭证
//   DAILY_LIMIT       可选，每码每天智能调用上限，默认 50
//   LONGCAT_MODEL     可选，默认 LongCat-2.6-Flash-Preview
//   LONGCAT_BASE_URL  可选，默认 https://api.longcat.chat/openai/v1
//   MOCK_LLM          本地测试用，=1 时不真调用模型，生产不要设
// 可选 KV 绑定 RATE_KV：绑了就用 KV 计数限次（跨实例准确），没绑用内存计数。
// 短链接存储 KV 绑定 SHARE_KV：专属短链接必须绑它（配置+压缩照片存 KV，
// 链接只带一个短 id，微信里不会被截断、照片也在）。没绑时 POST /share
// 直接报错，绝不生成打不开的假链接。本地测试可用 ALLOW_MEMORY_SHARE=1
// 走内存存储（重启即失效，只适合本地验证）。
//   SHARE_TTL_DAYS    可选，短链接保存天数，默认 365
//   SHARE_DAILY_LIMIT 可选，每 IP 每天生成短链接上限，默认 20

const DEFAULT_MODEL = "LongCat-2.6-Flash-Preview";
const DEFAULT_BASE = "https://api.longcat.chat/openai/v1";
const HAIR_STYLES = ["long","short","ponytail","bob","bun","curly","twin","hime","highlight","braid"];
const OUTFITS = ["tee","hoodie","dress","coat","sweater","shirt","gown","hanfu","uniform","cheer"];
const SHOES = ["sneakers","canvas","leather","boots","sandals","platform","heels","snowboots","maryjane"];
const ACCESSORIES = ["none","cap","beret","bow","scarf","glasses"];
const PROPS = ["none","lightstick","flower","cake","gift","balloon"];
const SCENES = ["snow","rain","blossom","lantern","wave","sun","maple","ginkgo","leaf","moon",""];

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Owner-Code",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: corsHeaders() });
}
function parseCodes(env) {
  const map = new Map();
  const daily = parseInt(env.DAILY_LIMIT || "50", 10) || 50;
  String(env.UNLOCK_CODES || "").split(",").map(s => s.trim()).filter(Boolean).forEach(part => {
    const [code, lim] = part.split(":");
    const c = code.trim().toUpperCase();
    if (c) map.set(c, lim ? (parseInt(lim, 10) || daily) : daily);
  });
  return map;
}
async function hmacHex(secret, msg) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function makeToken(env, code) {
  const secret = env.SESSION_SECRET || "dev-only-change-me";
  const exp = Date.now() + 180 * 24 * 3600 * 1000; // 180 天
  const payload = code + "." + exp;
  return payload + "." + (await hmacHex(secret, payload)).slice(0, 32);
}
async function verifyToken(env, token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 3) return null;
  const sig = parts.pop(), exp = parts.pop(), code = parts.join(".");
  if (!code || !(Number(exp) > Date.now())) return null;
  const secret = env.SESSION_SECRET || "dev-only-change-me";
  const expect = (await hmacHex(secret, code + "." + exp)).slice(0, 32);
  return sig === expect ? code : null;
}

// 限次：内存计数（Worker 单实例内有效）+ 可选 KV
const memCounts = new Map();
async function checkLimit(env, code, limit) {
  const day = new Date().toISOString().slice(0, 10);
  const key = "cnt:" + code + ":" + day;
  let n = 0;
  if (env.RATE_KV) {
    n = parseInt((await env.RATE_KV.get(key)) || "0", 10) || 0;
    if (n >= limit) return { ok: false, remaining: 0 };
    await env.RATE_KV.put(key, String(n + 1), { expirationTtl: 2 * 24 * 3600 });
  } else {
    n = memCounts.get(key) || 0;
    if (n >= limit) return { ok: false, remaining: 0 };
    memCounts.set(key, n + 1);
    if (memCounts.size > 5000) memCounts.clear();
  }
  return { ok: true, remaining: Math.max(0, limit - n - 1) };
}

async function callModel(env, prompt) {
  if (env.MOCK_LLM === "1") {
    // 本地测试假数据：按 prompt 里的标记返回对应结构
    if (prompt.includes("VOICE_JSON")) {
      return JSON.stringify({ month: 7, date: "7月1号", place: "演唱会现场", mood: "激动",
        people: "准准", event: "看准准的演唱会", scene: "snow", theme: "雪夜演唱会",
        line: "下雪天也要去见你", msg: "今晚一起唱 ♡", color: "#7fb7ff" });
    }
    return JSON.stringify({ name: "新朋友", month: 11, msg: "新年快乐", reply: "贴贴 ♡",
      hair: "#3a2a2a", cloth: "#ffffff", hairStyle: "long", outfit: "coat",
      shoes: "leather", accessory: "bow", prop: "lightstick" });
  }
  if (!env.LONGCAT_API_KEY) throw new Error("后台还没配置好");
  const base = String(env.LONGCAT_BASE_URL || DEFAULT_BASE).replace(/\/+$/, "");
  const r = await fetch(base + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.LONGCAT_API_KEY },
    body: JSON.stringify({
      model: env.LONGCAT_MODEL || DEFAULT_MODEL, temperature: 0.4,
      messages: [
        { role: "system", content: "你只输出合法 JSON，不要解释，不要代码块标记。" },
        { role: "user", content: prompt },
      ],
    }),
  });
  if (!r.ok) throw new Error("智能服务暂时不可用（" + r.status + "）");
  const data = await r.json();
  const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (!text) throw new Error("智能服务没有返回内容");
  return text;
}
function extractJson(text) {
  const cleaned = String(text).replace(/```json|```/g, "").trim();
  const a = cleaned.indexOf("{"), b = cleaned.lastIndexOf("}");
  if (a < 0 || b < 0) throw new Error("返回的不是 JSON");
  return JSON.parse(cleaned.slice(a, b + 1));
}
function sanitizeVoice(o) {
  o = o && typeof o === "object" ? o : {};
  const s = (v, n) => String(v || "").slice(0, n);
  let month = parseInt(o.month, 10);
  if (isNaN(month)) month = new Date().getMonth() + 1;
  month = Math.min(12, Math.max(1, month));
  return {
    month: month - 1, // 前端约定 0-11
    date: s(o.date, 12), place: s(o.place, 20), mood: s(o.mood, 16),
    people: s(o.people, 24), event: s(o.event, 30),
    scene: SCENES.includes(o.scene) ? o.scene : "",
    theme: s(o.theme, 10), line: s(o.line, 24), msg: s(o.msg, 14),
    color: /^#[0-9a-fA-F]{6}$/.test(o.color || "") ? o.color : "",
  };
}
function sanitizePatch(o, isHero) {
  o = o && typeof o === "object" ? o : {};
  const p = {};
  if (!isHero) {
    if (o.name) p.name = String(o.name).slice(0, 8);
    if (o.month !== undefined && o.month !== null && !isNaN(parseInt(o.month, 10)))
      p.month = Math.min(11, Math.max(0, parseInt(o.month, 10)));
    if (o.msg) p.msg = String(o.msg).slice(0, 14);
    if (o.reply) p.reply = String(o.reply).slice(0, 14);
  }
  if (/^#[0-9a-fA-F]{6}$/.test(o.hair || "")) p.hair = o.hair;
  if (/^#[0-9a-fA-F]{6}$/.test(o.cloth || "")) p.cloth = o.cloth;
  if (HAIR_STYLES.includes(o.hairStyle)) p.hairStyle = o.hairStyle;
  if (OUTFITS.includes(o.outfit)) p.outfit = o.outfit;
  if (SHOES.includes(o.shoes)) p.shoes = o.shoes;
  if (ACCESSORIES.includes(o.accessory)) p.accessory = o.accessory;
  if (PROPS.includes(o.prop)) p.prop = o.prop;
  return p;
}


/* ================= 专属短链接 =================
   旧版把配置 gzip+base64 塞进链接 # 后面：链接几千字符微信易截断、
   照片装不进去、在沙箱里生成的是内部地址朋友根本打不开。
   新版：配置+压缩照片 POST 到后台存 KV，只返回短 id，
   前端拼 https://lilylist.github.io/share/?s=<id>，打开时 GET /s/<id> 加载。 */
const memShares = new Map();
function shareStore(env) {
  if (env.SHARE_KV) return "kv";
  if (env.ALLOW_MEMORY_SHARE === "1" || env.MOCK_LLM === "1") return "memory";
  return null;
}
const SHARE_ID_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function newShareId() {
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  return [...buf].map(b => SHARE_ID_CHARS[b % SHARE_ID_CHARS.length]).join("");
}
function stripSecrets(v, depth) {
  if (depth > 8 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(x => stripSecrets(x, depth + 1));
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (/key|token|secret|password|authorization/i.test(k)) continue;
    out[k] = stripSecrets(val, depth + 1);
  }
  return out;
}
function sanitizeSharePayload(pay) {
  if (!pay || typeof pay !== "object" || Array.isArray(pay)) return null;
  const clean = stripSecrets(pay, 0);
  // 照片/头像只接受 data:image/，防塞任意大字符串
  const img = v => (typeof v === "string" && v.startsWith("data:image/") && v.length < 2_500_000) ? v : null;
  if (clean.photos && typeof clean.photos === "object") {
    const photos = {};
    let total = 0;
    for (let i = 0; i < 12; i++) {
      const arr = Array.isArray(clean.photos[i]) ? clean.photos[i].map(img).filter(Boolean).slice(0, 30) : [];
      total += arr.length;
      if (total > 180) return null;
      photos[i] = arr;
    }
    clean.photos = photos;
  }
  clean.avatar = img(clean.avatar);
  clean.avatarPixel = img(clean.avatarPixel);
  clean.heroSprite = img(clean.heroSprite);
  if (Array.isArray(clean.dolls)) {
    clean.dolls = clean.dolls.slice(0, 12).map(d => {
      if (!d || typeof d !== "object" || Array.isArray(d)) return null;
      return {
        id: String(d.id || "").slice(0, 40),
        name: String(d.name || "我的娃娃").slice(0, 12),
        sprite: img(d.sprite),
      };
    }).filter(d => d && d.id && d.sprite);
  } else {
    delete clean.dolls;
  }
  if (clean.companion && typeof clean.companion === "object" && !Array.isArray(clean.companion)) {
    clean.companion = {
      kind: clean.companion.kind === "custom" ? "custom" : "dog",
      variant: String(clean.companion.variant || "birthday").slice(0, 20),
      id: String(clean.companion.id || "").slice(0, 40),
    };
  } else {
    delete clean.companion;
  }
  if (Array.isArray(clean.characters)) {
    clean.characters = clean.characters.slice(0, 40).map(ch => {
      if (ch && typeof ch === "object" && !Array.isArray(ch)) ch.sprite = img(ch.sprite);
      return ch;
    });
  }
  return clean;
}
async function shareRateOk(env, request) {
  const limit = parseInt(env.SHARE_DAILY_LIMIT || "20", 10) || 20;
  const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "local";
  const day = new Date().toISOString().slice(0, 10);
  const key = "sharecnt:" + ip + ":" + day;
  let n = 0;
  const kv = env.RATE_KV || env.SHARE_KV;
  if (kv) {
    n = parseInt((await kv.get(key)) || "0", 10) || 0;
    if (n >= limit) return false;
    await kv.put(key, String(n + 1), { expirationTtl: 2 * 24 * 3600 });
  } else {
    n = memCounts.get(key) || 0;
    if (n >= limit) return false;
    memCounts.set(key, n + 1);
  }
  return true;
}
async function handleShareCreate(request, env) {
  const store = shareStore(env);
  if (!store) return json({ ok: false, error: "短链接存储还没配好（后台未绑定 SHARE_KV），先用完整分享包发朋友。" }, 503);
  let body = {};
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "请求格式不对" }, 400); }
  const payload = sanitizeSharePayload(body.payload || body);
  if (!payload) return json({ ok: false, error: "分享内容不对或照片太多了。" }, 400);
  const record = JSON.stringify({ createdAt: Date.now(), payload });
  if (record.length > 10 * 1024 * 1024)
    return json({ ok: false, error: "照片太大了，删几张或等压缩后再生成。" }, 413);
  if (!(await shareRateOk(env, request)))
    return json({ ok: false, error: "今天生成链接的次数够多啦，明天再来。" }, 429);
  const ttlDays = Math.min(3650, Math.max(1, parseInt(env.SHARE_TTL_DAYS || "365", 10) || 365));
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = newShareId();
    if (store === "kv") {
      if (await env.SHARE_KV.get("share:" + id)) continue;
      await env.SHARE_KV.put("share:" + id, record, { expirationTtl: ttlDays * 24 * 3600 });
    } else {
      if (memShares.has(id)) continue;
      memShares.set(id, record);
    }
    return json({ ok: true, id, expiresInDays: ttlDays });
  }
  return json({ ok: false, error: "生成失败，再点一次试试。" }, 500);
}
async function handleShareGet(env, id) {
  if (!/^[A-Za-z0-9]{4,16}$/.test(id)) return json({ ok: false, error: "链接不对。" }, 400);
  const store = shareStore(env);
  if (!store) return json({ ok: false, error: "短链接存储还没配好。" }, 503);
  const raw = store === "kv" ? await env.SHARE_KV.get("share:" + id.toUpperCase()) : memShares.get(id.toUpperCase());
  if (!raw) return json({ ok: false, error: "这个链接过期了或不存在，让朋友重新生成一个吧。" }, 404);
  try {
    const rec = JSON.parse(raw);
    return json({ ok: true, id: id.toUpperCase(), createdAt: rec.createdAt, payload: rec.payload });
  } catch (e) { return json({ ok: false, error: "这个链接读不出来了。" }, 500); }
}

/* ================= 个人版照片全设备统一 =================
   GET /photos：任何设备打开拉最新照片集覆盖本地默认（内嵌151张是兜底）。
   PUT /photos：只有她本人能改，body.ownerCode 必须等于后台 Secret
   OWNER_PHOTOS_CODE（她自己设，建议与页面解锁口令不同）；没设则拒绝写入。
   照片集存 SHARE_KV 的 owner:photos（无 TTL），本地 mock 用内存。 */
let memOwnerPhotos = null;
function sanitizeOwnerPhotos(pay) {
  if (!pay || typeof pay !== "object" || Array.isArray(pay)) return null;
  const img = v => (typeof v === "string" && v.startsWith("data:image/") && v.length < 2_500_000) ? v : null;
  const cells = {};
  let total = 0;
  for (const [k, arr] of Object.entries(pay)) {
    if (!/^[A-Za-z0-9_-]{1,24}$/.test(k) || !Array.isArray(arr)) continue;
    cells[k] = arr.map(img).filter(Boolean).slice(0, 60);
    total += cells[k].length;
    if (total > 300) return null;
  }
  return cells;
}
async function handlePhotosGet(env) {
  const store = shareStore(env);
  if (!store) return json({ ok: false, error: "照片同步还没配好（后台未绑定 SHARE_KV）。" }, 503);
  const raw = store === "kv" ? await env.SHARE_KV.get("owner:photos") : memOwnerPhotos;
  if (!raw) return json({ ok: true, photos: null, updatedAt: null });
  try {
    const rec = JSON.parse(raw);
    return json({ ok: true, photos: rec.photos, updatedAt: rec.updatedAt });
  } catch (e) { return json({ ok: false, error: "照片集读不出来了。" }, 500); }
}
async function handlePhotosPut(request, env) {
  const store = shareStore(env);
  if (!store) return json({ ok: false, error: "照片同步还没配好（后台未绑定 SHARE_KV）。" }, 503);
  if (!env.OWNER_PHOTOS_CODE)
    return json({ ok: false, error: "后台还没设 OWNER_PHOTOS_CODE，先在 Cloudflare Secret 里设一个只有你知道的口令。" }, 503);
  let body = {};
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "请求格式不对" }, 400); }
  if (String(body.ownerCode || "") !== String(env.OWNER_PHOTOS_CODE))
    return json({ ok: false, error: "口令不对，不能改照片集。" }, 403);
  const photos = sanitizeOwnerPhotos(body.photos);
  if (!photos) return json({ ok: false, error: "照片集不对或太多了。" }, 400);
  // 平时编辑只上传改过的格子，这里跟后台现有照片集合并，别把没改的格子冲掉
  let merged = photos;
  try {
    const prevRaw = store === "kv" ? await env.SHARE_KV.get("owner:photos") : memOwnerPhotos;
    if (prevRaw) {
      const prev = JSON.parse(prevRaw);
      if (prev && prev.photos && typeof prev.photos === "object") merged = Object.assign({}, prev.photos, photos);
    }
  } catch (e) {}
  const record = JSON.stringify({ updatedAt: Date.now(), photos: merged });
  if (record.length > 15 * 1024 * 1024)
    return json({ ok: false, error: "照片集太大了，压缩后再同步。" }, 413);
  if (store === "kv") await env.SHARE_KV.put("owner:photos", record);
  else memOwnerPhotos = record;
  return json({ ok: true, updatedAt: JSON.parse(record).updatedAt });
}

/* ================= 个人版资料/配置全设备统一 =================
   GET /prefs：任何设备打开拉最新资料（资料卡名字描述、朋友台词、自定义朋友、自定义娃娃、
   陪跑月份、当前陪跑、舞台场景、通关副标题），拉到就覆盖本机并刷新一次。
   PUT /prefs：只有她本人能改，body.ownerCode 必须等于后台 Secret OWNER_PHOTOS_CODE。
   资料存 SHARE_KV 的 owner:prefs（无 TTL），本地 mock 用内存。 */
let memOwnerPrefs = null;
function sanitizePrefs(pay) {
  if (!pay || typeof pay !== "object" || Array.isArray(pay)) return null;
  const out = {};
  const isObj = v => !!v && typeof v === "object" && !Array.isArray(v);
  const s = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
  const img = v => (typeof v === "string" && v.startsWith("data:image/") && v.length < 800_000) ? v : null;
  const badKey = k => k === "__proto__" || k === "constructor" || k === "prototype";
  if (isObj(pay.profiles)) {
    const p = {};
    let n = 0;
    for (const [k, v] of Object.entries(pay.profiles)) {
      if (n >= 400) break;
      if (typeof k !== "string" || k.length > 64 || badKey(k) || !isObj(v)) continue;
      p[k] = { name: s(v.name, 40), desc: s(v.desc, 300) };
      n++;
    }
    out.profiles = p;
  }
  if (isObj(pay.friendLines)) {
    const o = {};
    let n = 0;
    for (const [k, v] of Object.entries(pay.friendLines)) {
      if (n >= 600) break;
      if (typeof k !== "string" || k.length > 64 || badKey(k) || !isObj(v)) continue;
      o[k] = { msg: s(v.msg, 40), reply: s(v.reply, 40), msg2: s(v.msg2, 40), reply2: s(v.reply2, 40) };
      n++;
    }
    out.friendLines = o;
  }
  if (typeof pay.friendLinesAt === "number" && isFinite(pay.friendLinesAt) && pay.friendLinesAt > 0)
    out.friendLinesAt = Math.round(pay.friendLinesAt);
  if (Array.isArray(pay.deletedFriends))
    out.deletedFriends = pay.deletedFriends.filter(x => typeof x === "string").map(x => x.slice(0, 80)).slice(0, 400);
  if (isObj(pay.dollMonths)) {
    const o = {};
    for (let m = 1; m <= 12; m++) {
      const v = pay.dollMonths[m];
      if (typeof v === "string" && v.length <= 60) o[String(m)] = v;
    }
    out.dollMonths = o;
  }
  if (isObj(pay.companion)) {
    const c = pay.companion;
    out.companion = {
      kind: c.kind === "custom" ? "custom" : "dog",
      variant: s(c.variant, 20) || "auto",
      id: s(c.id, 80),
    };
  }
  if (pay.stageScene === "snow" || pay.stageScene === "classic") out.stageScene = pay.stageScene;
  if (typeof pay.finalSub === "string") out.finalSub = pay.finalSub.slice(0, 200);
  if (Array.isArray(pay.customDolls)) {
    out.customDolls = pay.customDolls.filter(isObj).map(d => {
      const spr = img(d.sprite);
      if (!spr || typeof d.id !== "string" || !d.id) return null;
      return { id: s(d.id, 60), name: s(d.name, 40) || "新娃娃", sprite: spr };
    }).filter(Boolean).slice(0, 80);
  }
  if (Array.isArray(pay.customChars)) {
    out.customChars = pay.customChars.filter(isObj).map(c => {
      const spr = img(c.sprite);
      if (!spr || typeof c.id !== "string" || !c.id) return null;
      return {
        id: s(c.id, 60), name: s(c.name, 40),
        m: Math.min(12, Math.max(1, parseInt(c.m, 10) || 1)),
        p: Math.min(0.95, Math.max(0.05, Number(c.p) || 0.52)),
        msg: s(c.msg, 40), reply: s(c.reply, 40), desc: s(c.desc, 300),
        sprite: spr, pending: false,
        inGame: c.inGame !== false,
        seat: s(c.seat, 20), spot: s(c.spot, 20),
      };
    }).filter(Boolean).slice(0, 120);
  }
  const raw = JSON.stringify(out);
  if (raw.length > 4 * 1024 * 1024) return null;
  return out;
}
async function handlePrefsGet(env) {
  const store = shareStore(env);
  if (!store) return json({ ok: false, error: "资料同步还没配好（后台未绑定 SHARE_KV）。" }, 503);
  const raw = store === "kv" ? await env.SHARE_KV.get("owner:prefs") : memOwnerPrefs;
  if (!raw) return json({ ok: true, prefs: null, updatedAt: null });
  try {
    const rec = JSON.parse(raw);
    return json({ ok: true, prefs: rec.prefs, updatedAt: rec.updatedAt });
  } catch (e) { return json({ ok: false, error: "资料读不出来了。" }, 500); }
}
async function handlePrefsPut(request, env) {
  const store = shareStore(env);
  if (!store) return json({ ok: false, error: "资料同步还没配好（后台未绑定 SHARE_KV）。" }, 503);
  if (!env.OWNER_PHOTOS_CODE)
    return json({ ok: false, error: "后台还没设 OWNER_PHOTOS_CODE，先在 Cloudflare Secret 里设一个只有你知道的口令。" }, 503);
  let body = {};
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "请求格式不对" }, 400); }
  if (String(body.ownerCode || "") !== String(env.OWNER_PHOTOS_CODE))
    return json({ ok: false, error: "口令不对，不能改资料。" }, 403);
  const prefs = sanitizePrefs(body.prefs);
  if (!prefs) return json({ ok: false, error: "资料不对或太多了。" }, 400);
  // 只上传本机有的那几项，这里跟后台现有资料合并，别把没带上的项冲掉（清空用空对象/空数组）
  let merged = prefs;
  try {
    const prevRaw = store === "kv" ? await env.SHARE_KV.get("owner:prefs") : memOwnerPrefs;
    if (prevRaw) {
      const prev = JSON.parse(prevRaw);
      if (prev && prev.prefs && typeof prev.prefs === "object" && !Array.isArray(prev.prefs))
        merged = Object.assign({}, prev.prefs, prefs);
    }
  } catch (e) {}
  const updatedAt = Date.now();
  const record = JSON.stringify({ updatedAt, prefs: merged });
  if (record.length > 4 * 1024 * 1024) return json({ ok: false, error: "资料太多了，没同步上。" }, 413);
  if (store === "kv") await env.SHARE_KV.put("owner:prefs", record);
  else memOwnerPrefs = record;
  return json({ ok: true, updatedAt });
}

/* ================= 收信箱：朋友匿名寄信，主人凭同步口令看汇总 =================
   POST /guestbook：个人版和分享版都能寄，存 SHARE_KV owner:guestbook（无 TTL）
   GET  /guestbook：要 X-Owner-Code 或 ?code= 等于 OWNER_PHOTOS_CODE 才能看全部 */
let memGuestbook = null;
function sanitizeGuestItem(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const name = String(v.name || "").trim().slice(0, 12) || "一位朋友";
  const msg = String(v.msg || "").trim().slice(0, 120);
  const photo = (typeof v.photo === "string" && v.photo.startsWith("data:image/") && v.photo.length < 1_200_000) ? v.photo : "";
  if (!msg && !photo) return null;
  const t = Number(v.at);
  const at = t > 0 && isFinite(t) ? Math.min(Date.now() + 60000, Math.round(t)) : Date.now();
  const from = v.from === "share" ? "share" : "personal";
  return {
    id: String(v.id || "").slice(0, 40) || ("g" + at.toString(36) + Math.random().toString(36).slice(2, 8)),
    name, msg, photo, at, from,
  };
}
function gbOwnerOk(request, env) {
  if (!env.OWNER_PHOTOS_CODE) return false;
  // 只认请求头，不把口令放进 URL；没口令或口令不对一律 403，别人看不到汇总
  const code = request.headers.get("X-Owner-Code") || "";
  return String(code) === String(env.OWNER_PHOTOS_CODE);
}
async function readGuestbook(env) {
  const store = shareStore(env);
  if (store !== "kv") {
    if (!memGuestbook) return { items: [], updatedAt: 0 };
    try {
      const rec = JSON.parse(memGuestbook);
      return { items: Array.isArray(rec.items) ? rec.items : [], updatedAt: rec.updatedAt || 0 };
    } catch (e) { return { items: [], updatedAt: 0 }; }
  }
  const raw = await env.SHARE_KV.get("owner:guestbook");
  if (!raw) return { items: [], updatedAt: 0 };
  try {
    const rec = JSON.parse(raw);
    return { items: Array.isArray(rec.items) ? rec.items : [], updatedAt: rec.updatedAt || 0 };
  } catch (e) { return { items: [], updatedAt: 0 }; }
}
async function handleGuestbookGet(request, env) {
  if (!shareStore(env)) return json({ ok: false, error: "留言存储还没配好（后台未绑定 SHARE_KV）。" }, 503);
  if (!env.OWNER_PHOTOS_CODE)
    return json({ ok: false, error: "后台还没设 OWNER_PHOTOS_CODE，先在 Cloudflare Secret 里设一个只有你知道的口令。" }, 503);
  if (!gbOwnerOk(request, env)) return json({ ok: false, error: "需要主人同步口令才能看留言汇总。" }, 403);
  const rec = await readGuestbook(env);
  return json({ ok: true, items: rec.items, updatedAt: rec.updatedAt });
}
async function handleGuestbookPost(request, env) {
  const store = shareStore(env);
  if (!store) return json({ ok: false, error: "留言暂时寄不出去（后台未绑定 SHARE_KV）。" }, 503);
  let body = {};
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "请求格式不对" }, 400); }
  const item = sanitizeGuestItem(body);
  if (!item) return json({ ok: false, error: "留言是空的" }, 400);
  // 每 IP 每天最多 60 封，防刷
  const ip = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "local";
  const day = new Date().toISOString().slice(0, 10);
  const key = "gbcnt:" + ip + ":" + day;
  const cntStore = env.RATE_KV || env.SHARE_KV;
  if (cntStore) {
    const n = parseInt((await cntStore.get(key)) || "0", 10) || 0;
    if (n >= 60) return json({ ok: false, error: "今天寄的信太多啦，明天再寄吧。" }, 429);
    await cntStore.put(key, String(n + 1), { expirationTtl: 2 * 24 * 3600 });
  }
  const cur = await readGuestbook(env);
  const items = cur.items.slice();
  if (items.some(x => x.id === item.id || (x.at === item.at && x.name === item.name && x.msg === item.msg)))
    return json({ ok: true, id: item.id, updatedAt: cur.updatedAt });
  items.unshift(item);
  const kept = items.slice(0, 200);
  const updatedAt = Date.now();
  const record = JSON.stringify({ updatedAt, items: kept });
  if (record.length > 4 * 1024 * 1024) return json({ ok: false, error: "留言箱满啦，稍后再试。" }, 413);
  if (store === "kv") await env.SHARE_KV.put("owner:guestbook", record);
  else memGuestbook = record;
  return json({ ok: true, id: item.id, updatedAt });
}

async function authCode(env, body) {
  const codes = parseCodes(env);
  let code = String(body.code || "").trim().toUpperCase();
  if (!code && body.token) code = (await verifyToken(env, body.token)) || "";
  if (!code || !codes.has(code)) return null;
  return { code, limit: codes.get(code) };
}

export async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
  if (url.pathname === "/health")
    return json({ ok: true, service: "my2026-share-backend", shareStorage: shareStore(env) || "none" });
  const shareGet = url.pathname.match(/^\/(?:s|share)\/([A-Za-z0-9]{4,16})$/);
  if (request.method === "GET" && shareGet) return handleShareGet(env, shareGet[1]);
  if (request.method === "POST" && url.pathname === "/share") return handleShareCreate(request, env);
  if (request.method === "GET" && url.pathname === "/photos") return handlePhotosGet(env);
  if (request.method === "PUT" && url.pathname === "/photos") return handlePhotosPut(request, env);
  if (request.method === "GET" && url.pathname === "/prefs") return handlePrefsGet(env);
  if (request.method === "PUT" && url.pathname === "/prefs") return handlePrefsPut(request, env);
  if (request.method === "GET" && url.pathname === "/guestbook") return handleGuestbookGet(request, env);
  if (request.method === "POST" && url.pathname === "/guestbook") return handleGuestbookPost(request, env);
  if (request.method !== "POST") return json({ ok: false, error: "只支持 POST" }, 405);

  let body = {};
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "请求格式不对" }, 400); }

  const auth = await authCode(env, body);
  if (!auth) return json({ ok: false, error: "解锁码不对，再看看。" }, 403);

  if (url.pathname === "/unlock") {
    return json({ ok: true, token: await makeToken(env, auth.code), dailyLimit: auth.limit });
  }

  // 智能调用先限次，防一个码被刷爆额度
  const lim = await checkLimit(env, auth.code, auth.limit);
  if (!lim.ok) return json({ ok: false, error: "今天的智能次数用完啦，明天再来。" }, 429);

  try {
    if (url.pathname === "/smart") {
      const text = String(body.text || "").trim().slice(0, 500);
      if (!text) return json({ ok: false, error: "先说一句这个月的事吧。" }, 400);
      const fallbackMonth = Math.min(12, Math.max(1, parseInt(body.fallbackMonth, 10) || (new Date().getMonth() + 1)));
      const prompt = "VOICE_JSON 用户口头回忆了这一年里的一个月：「" + text + "」。" +
        "请整理成规整字段，只输出一个 JSON 对象。字段：" +
        "month（1到12的整数，1是一月；没提到就按节日/季节推断，实在没有填" + fallbackMonth + "）、" +
        "date（如「7月1号」，没提到留空）、place（地点，没提到留空，不要编造）、" +
        "mood（心情，几个词）、people（人物：和谁一起或看的是谁，没提到留空）、" +
        "event（事件，一句短语）、" +
        "scene（背景氛围，只能是 snow 下雪、rain 下雨、blossom 樱花、lantern 灯笼、wave 海浪、sun 夏日、maple 枫叶、ginkgo 银杏、leaf 绿叶、moon 星星舞台 或空字符串；提到天气优先按天气）、" +
        "theme（2到8字月份主题）、line（一句20字以内的温柔文案）、" +
        "msg（路边小人打招呼的话，14字以内）、color（#开头的十六进制配色）。";
      const fields = sanitizeVoice(extractJson(await callModel(env, prompt)));
      return json({ ok: true, fields, remaining: lim.remaining });
    }
    if (url.pathname === "/generate-pixel") {
      const desc = String(body.description || "").trim().slice(0, 300);
      if (!desc) return json({ ok: false, error: "先描述一下小人吧。" }, 400);
      const isHero = !!body.isHero;
      const current = body.current && typeof body.current === "object" ? body.current : {};
      const prompt = "PIXEL_JSON 一个像素跑酷年终总结里有一个像素小人，当前设定是：" + JSON.stringify(current).slice(0, 600) + "。" +
        "用户用一句话描述想把这个小人改成什么样：「" + desc + "」。" +
        "请只输出一个 JSON 对象，表示修改后的完整设定。字段：" +
        (isHero ? "" : "name（1到8字）、month（0到11的整数，0是一月）、msg（朋友打招呼的话，14字以内）、reply（主人公回的话，14字以内）、") +
        "hair（发色 #十六进制）、cloth（衣服颜色 #十六进制）、" +
        "hairStyle（long/short/ponytail/bob/bun/curly/twin/hime/highlight/braid 之一）、" +
        "outfit（tee/hoodie/dress/coat/sweater/shirt/gown/hanfu/uniform/cheer 之一）、" +
        "shoes（sneakers/canvas/leather/boots/sandals/platform/heels/snowboots/maryjane 之一）、" +
        "accessory（none/cap/beret/bow/scarf/glasses 之一）、" +
        "prop（none/lightstick/flower/cake/gift/balloon 之一）。" +
        "没提到的方面保持当前设定不变；说不要某样东西时对应字段设为 none。";
      const patch = sanitizePatch(extractJson(await callModel(env, prompt)), isHero);
      return json({ ok: true, patch, remaining: lim.remaining });
    }
    return json({ ok: false, error: "没有这个接口" }, 404);
  } catch (e) {
    return json({ ok: false, error: String(e && e.message || e).slice(0, 160) }, 502);
  }
}

export default {
  fetch(request, env) { return handleRequest(request, env || {}); },
};
