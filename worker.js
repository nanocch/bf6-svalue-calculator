
/**
 * BF6 S 值计算器 Cloudflare Worker
 *
 * 一个 Worker 同时提供页面和接口：
 *   /api/*    → 接口逻辑（下面各个 handler），读写 KV
 *   其他路径  → Static Assets（wrangler.toml 的 [assets]，即 public/ 目录）
 *
 * Bindings:
 *   KV namespace: BF6_HISTORY
 *   Static assets: ASSETS（wrangler.toml 的 [assets]）
 *   Secret: ADMIN_PASSWORD
 *   Secret: EA_CRYPTO_SECRET（EA ID 与 KV key 的加密主密钥）
 *   Optional: RATE_LIMITER（跨实例限流；未配置时退回单 isolate 内存计数）
 *
 * 历史记录按 EA ID 的确定性密文分键存储：records/ea/e/<密文>。
 * 记录内的 EA ID 与 KV key 使用同一套 HKDF + AES-256-GCM 方案；
 * 解密只发生在 Worker 里（保存、定时刷新、迁移），页面只拿密文、不解密。
 * 无 EA ID 的旧记录迁移到 records/legacy/<recordId>。
 *
 * Cron Trigger（wrangler.toml 的 [triggers]）调用 scheduled()：
 * 每轮挑「最久没更新」的一批记录，重新查 Tracker，只更新数值与 S 值。
 */

// ===== 配置 =====

const TRACKER_ORIGIN = "https://api.battlefield6tracker.com";
const RECORD_PREFIX = "records/";
const EA_RECORD_PREFIX = `${RECORD_PREFIX}ea/`;
const EA_LEGACY_HASHED_PREFIX = `${EA_RECORD_PREFIX}h/`;
const LEGACY_RECORD_PREFIX = `${RECORD_PREFIX}legacy/`;
const LEGACY_HISTORY_KEY = "history.json";
// 读路径快照：/api/history 直接返回它，不再每次刷新都 KV.list。
// records/ 下的分键记录才是真源，快照只是物化的读模型：保存/删除后从真源重建，
// 因此并发覆盖最多让某条记录晚一点出现，不会丢数据。
const BACKUP_KEY = "backup.json";
// 快照结构版本：升到 2 后，旧版本或手工放入的快照会被判为无效并触发一次重建。
const BACKUP_VERSION = 2;
// 同一个 key 每秒只能写 1 次：重建写入失败时等一拍重试，并重新从真源生成。
const BACKUP_WRITE_ATTEMPTS = 3;
const BACKUP_RETRY_DELAY_MS = 1100;
const KV_BULK_READ_LIMIT = 100;
const MAX_SAVE_BODY_BYTES = 64 * 1024;
const MAX_DELETE_BODY_BYTES = 32 * 1024;
const MAX_DELETE_IDS = 500;
const MAX_FORMULA_BODY_BYTES = 8 * 1024;

// ===== 定时刷新玩家数据 =====
// 每次读一次 backup.json 快照，挑「最久没刷新」的一批记录，查 /v2/profile 更新数值与 S 值。
// 默认每次 8 条：免费计划单次调用 50 次 subrequest，8 条约 30 次；cron 见 wrangler.toml。
const TRACKER_PROFILE_PATH = "/v2/profile";
const REFRESH_DEFAULT_MAX_PER_RUN = 8;
// 上限保护：再大也只处理这么多，避免一次调用把配额打穿。
const REFRESH_HARD_MAX_PER_RUN = 100;
// 同一条记录在这段时间内不重复刷新（防止 Cron 重试 / 手动补跑时白跑）。
const REFRESH_DEFAULT_MIN_INTERVAL_MINUTES = 300;
const REFRESH_FETCH_TIMEOUT_MS = 10000;

// S 值公式存放在 config/ 前缀下，不会被 /api/history 当成记录读取。
// 必须与 index.html 中的 DEFAULT_FORMULA 保持一致。
const FORMULA_KEY = "config/s-formula";
const FORMULA_KEYS = ["kpm", "kd", "kills", "level"];
const DEFAULT_S_FORMULA = Object.freeze({
  weights: Object.freeze({ kpm: 50, kd: 40, kills: 5, level: 5 }),
  baselines: Object.freeze({ kpm: 1.1, kd: 1.7, kills: 15000, level: 400 })
});

// ===== 通用工具 =====

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Password",
    "Access-Control-Max-Age": "86400",
  };
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function methodNotAllowed() {
  return jsonResponse({ error: "Method Not Allowed" }, 405);
}

function notFound() {
  return jsonResponse({ error: "Not Found" }, 404);
}

function isPlainObject(value) {
  return Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function errorDetail(error) {
  return String(error?.message || error);
}

// ===== 限流 =====

// 按 IP + 路径做固定窗口限流。
// 优先使用 Cloudflare Rate Limiting 绑定（RATE_LIMITER，跨实例生效）；未配置时退回单 isolate 内存计数，
// 只能挡住同一实例上的突发请求，不是严格防线。要真正防滥用请在 Cloudflare 侧再加 WAF Rate Limiting 规则。
const RATE_LIMITS = {
  "/api/history": { limit: 30, windowMs: 60 * 1000 },
  "/api/save": { limit: 20, windowMs: 60 * 1000 },
  "/api/delete": { limit: 10, windowMs: 60 * 1000 },
  "/api/backup": { limit: 5, windowMs: 60 * 1000 },
  "/api/refresh": { limit: 3, windowMs: 60 * 1000 },
  "/api/verify-password": { limit: 10, windowMs: 60 * 1000 },
  "/api/formula": { limit: 120, windowMs: 60 * 1000 },
  "/api/v2/search": { limit: 60, windowMs: 60 * 1000 },
  "/api/v2/profile": { limit: 60, windowMs: 60 * 1000 }
};
const RATE_LIMIT_MAX_BUCKETS = 10000;
const rateBuckets = new Map();

function rateLimitKey(request, path) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return `${ip}:${path}`;
}

async function isRateLimited(request, env, path) {
  const rule = RATE_LIMITS[path];

  if (!rule) return false;

  const key = rateLimitKey(request, path);

  if (env.RATE_LIMITER) {
    try {
      const result = await env.RATE_LIMITER.limit({ key });
      return !result.success;
    } catch {
      // 绑定不可用时退回内存限流。
    }
  }

  const now = Date.now();
  let bucket = rateBuckets.get(key);

  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + rule.windowMs };
    rateBuckets.set(key, bucket);
  }

  bucket.count += 1;

  if (rateBuckets.size > RATE_LIMIT_MAX_BUCKETS) {
    for (const [name, value] of rateBuckets) {
      if (now >= value.resetAt) rateBuckets.delete(name);
    }
  }

  return bucket.count > rule.limit;
}

async function readJsonBody(request, maxBytes) {
  const contentLength = Number(
    request.headers.get("Content-Length") || 0
  );

  if (contentLength > maxBytes) {
    return {
      error: jsonResponse({ error: "请求内容过大" }, 413)
    };
  }

  let text;

  try {
    text = await request.text();
  } catch {
    return {
      error: jsonResponse({
        error: "请求内容不是有效 JSON"
      }, 400)
    };
  }

  if (new TextEncoder().encode(text).length > maxBytes) {
    return {
      error: jsonResponse({ error: "请求内容过大" }, 413)
    };
  }

  try {
    return { value: JSON.parse(text) };
  } catch {
    return {
      error: jsonResponse({
        error: "请求内容不是有效 JSON"
      }, 400)
    };
  }
}

function adminGate(request, env) {
  if (!env.ADMIN_PASSWORD) {
    return jsonResponse({
      error: "Worker 尚未配置 ADMIN_PASSWORD 密钥"
    }, 503);
  }

  if (!validAdmin(request, env)) {
    return jsonResponse({ error: "管理密码错误" }, 401);
  }

  return null;
}

// ===== 记录规范化 =====

// 兼容旧记录的 name 字段，并把旧字段 identifier 迁移为 eaId。
function sanitizeRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return null;
  }

  const {
    identifier,
    name: oldName,
    ...safe
  } = record;

  const eaId = String(
    record.eaId ?? identifier ?? ""
  ).trim();

  const sanitized = {
    ...safe,
    matchedName: String(
      record.matchedName || oldName || ""
    ).trim()
  };

  // 有 EA ID 时统一写入 eaId；没有则省略该字段。
  if (eaId) {
    sanitized.eaId = eaId;
  } else {
    delete sanitized.eaId;
  }

  return sanitized;
}

// ===== EA CRYPTO BEGIN =====
// 统一加密方案 v2：同一主密钥、同一 HKDF-SHA256 派生、同一 AES-256-GCM。
// 1) 记录里的 eaId 字段：每条记录随机盐 + 随机 IV；
// 2) KV 记录 key：盐和 IV 由 HMAC 从 EA ID 确定性派生（SIV 思路），
//    因此同一 EA ID 永远得到同一个 key，key 本身就是密文而不是哈希。
// 主密钥只存在于 Worker 的 Secret 里，源码和页面都不再包含它：
//   npx wrangler secret put EA_CRYPTO_SECRET
// 页面只拿密文，不解密也不展示 EA ID，所以不需要这份密钥。
// 派生方式与 v2 完全一致：同一个密钥值在升级前后算出的 key 和密文不变，
// 已有记录不需要迁移。
const EA_CRYPTO_SECRET_PLACEHOLDER =
  "REPLACE_WITH_YOUR_OWN_64_HEX_MASTER_KEY";
const EA_CRYPTO_SECRET_MIN_LENGTH = 32;
let EA_CRYPTO_SECRET = "";
const EA_CRYPTO_VERSION = 2;
const EA_CRYPTO_RECORD_PREFIX = "records/ea/e/";
const EA_CRYPTO_INFO_ENC = "bf6-ea-id-v2";
const EA_CRYPTO_INFO_MAC = "bf6-ea-mac-v2";
const EA_CRYPTO_INFO_KEY = "bf6-ea-key-v2";
const EA_CRYPTO_AAD = "bf6-ea-id-v2";
const EA_CRYPTO_SALT_BYTES = 16;
const EA_CRYPTO_IV_BYTES = 12;
// v1 旧格式参数：只用于兼容读取和迁移旧记录。
const EA_CRYPTO_V1_INFO_ENC = "bf6-ea-id-v1";
const EA_CRYPTO_V1_KEY_INFO = "bf6-kv-key-v1:";

const eaEncoder = new TextEncoder();
const eaDecoder = new TextDecoder();

function eaHexOf(bytes) {
  let hex = "";

  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }

  return hex;
}

function eaBytesOf(hex) {
  if (
    typeof hex !== "string" ||
    hex.length % 2 !== 0 ||
    /[^0-9a-f]/i.test(hex)
  ) {
    throw new Error("无效的加密数据");
  }

  const bytes = new Uint8Array(hex.length / 2);

  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }

  return bytes;
}

let eaHkdfKeyPromise = null;

function eaHkdfKey() {
  if (!eaHkdfKeyPromise) {
    eaHkdfKeyPromise = (async () => {
      try {
        return await crypto.subtle.importKey(
          "raw",
          eaEncoder.encode(EA_CRYPTO_SECRET),
          "HKDF",
          false,
          ["deriveKey"]
        );
      } catch (error) {
        eaHkdfKeyPromise = null;
        throw error;
      }
    })();
  }

  return eaHkdfKeyPromise;
}

// 由主密钥 + 盐 + info 派生 AES-256-GCM key。
async function eaCipherKey(salt, info) {
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: eaEncoder.encode(info)
    },
    await eaHkdfKey(),
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

let eaMacKeyPromise = null;

// 同一个主密钥派生的 HMAC key，只用于确定性派生盐和 IV。
function eaMacKey() {
  if (!eaMacKeyPromise) {
    eaMacKeyPromise = (async () => {
      try {
        return await crypto.subtle.deriveKey(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: eaEncoder.encode("bf6-ea-v2"),
            info: eaEncoder.encode(EA_CRYPTO_INFO_MAC)
          },
          await eaHkdfKey(),
          { name: "HMAC", hash: "SHA-256", length: 256 },
          false,
          ["sign"]
        );
      } catch (error) {
        eaMacKeyPromise = null;
        throw error;
      }
    })();
  }

  return eaMacKeyPromise;
}

async function eaSign(text) {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await eaMacKey(),
    eaEncoder.encode(text)
  );

  return new Uint8Array(signature);
}

// 由 EA ID 确定性派生盐和 IV：同一 EA ID 每次得到完全相同的值。
async function eaFixedSaltIv(eaId) {
  const salt = await eaSign(`${EA_CRYPTO_INFO_KEY}:salt:${eaId}`);
  const iv = await eaSign(`${EA_CRYPTO_INFO_KEY}:iv:${eaId}`);

  return {
    salt: salt.slice(0, EA_CRYPTO_SALT_BYTES),
    iv: iv.slice(0, EA_CRYPTO_IV_BYTES)
  };
}

function eaRandomSaltIv() {
  return {
    salt: crypto.getRandomValues(
      new Uint8Array(EA_CRYPTO_SALT_BYTES)
    ),
    iv: crypto.getRandomValues(
      new Uint8Array(EA_CRYPTO_IV_BYTES)
    )
  };
}

async function eaEncrypt(plain, salt, iv, info, aad) {
  const algorithm = { name: "AES-GCM", iv };

  if (aad) algorithm.additionalData = eaEncoder.encode(aad);

  const cipher = await crypto.subtle.encrypt(
    algorithm,
    await eaCipherKey(salt, info),
    eaEncoder.encode(plain)
  );

  return new Uint8Array(cipher);
}

async function eaDecrypt(cipher, salt, iv, info, aad) {
  const algorithm = { name: "AES-GCM", iv };

  if (aad) algorithm.additionalData = eaEncoder.encode(aad);

  const plain = await crypto.subtle.decrypt(
    algorithm,
    await eaCipherKey(salt, info),
    cipher
  );

  return eaDecoder.decode(plain);
}

// 加密 EA ID：随机盐/IV 用于记录字段，确定性盐/IV 用于 KV key。
async function eaSeal(eaId, salt, iv) {
  const plain = String(eaId || "").trim();

  if (!plain) return null;

  const cipher = await eaEncrypt(
    plain,
    salt,
    iv,
    EA_CRYPTO_INFO_ENC,
    EA_CRYPTO_AAD
  );

  return {
    eaIdCipher: eaHexOf(cipher),
    eaIdSalt: eaHexOf(salt),
    eaIdIv: eaHexOf(iv),
    eaIdEncVersion: EA_CRYPTO_VERSION
  };
}

// 解密记录里的 EA ID；v1 旧格式仍然可以读。
async function eaOpen(record) {
  if (
    !record ||
    !record.eaIdCipher ||
    !record.eaIdSalt ||
    !record.eaIdIv
  ) {
    return "";
  }

  const version = Number(record.eaIdEncVersion) || 1;

  try {
    return await eaDecrypt(
      eaBytesOf(record.eaIdCipher),
      eaBytesOf(record.eaIdSalt),
      eaBytesOf(record.eaIdIv),
      version >= 2
        ? EA_CRYPTO_INFO_ENC
        : EA_CRYPTO_V1_INFO_ENC,
      version >= 2 ? EA_CRYPTO_AAD : ""
    );
  } catch {
    return "";
  }
}

// KV 记录 key：确定性加密后的 EA ID，同一 EA ID 永远得到同一个 key。
async function eaRecordKey(eaId) {
  const plain = String(eaId || "").trim();

  if (!plain) return "";

  const { salt, iv } = await eaFixedSaltIv(plain);
  const sealed = await eaSeal(plain, salt, iv);

  return sealed
    ? `${EA_CRYPTO_RECORD_PREFIX}${sealed.eaIdCipher}`
    : "";
}

// v1 旧 key（HMAC 哈希）：只用来兼容删除尚未迁移的旧记录。
async function eaLegacyRecordKey(eaId) {
  const key = await crypto.subtle.importKey(
    "raw",
    eaEncoder.encode(EA_CRYPTO_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    eaEncoder.encode(
      `${EA_CRYPTO_V1_KEY_INFO}${String(eaId || "").trim()}`
    )
  );

  return `records/ea/h/${eaHexOf(
    new Uint8Array(signature)
  )}`;
}

// 把记录里的明文 eaId 换成 v2 密文，并清掉旧字段。
async function eaSealRecord(record, eaId) {
  const next = { ...record };

  delete next.eaId;
  delete next.identifier;
  delete next.eaIdCipher;
  delete next.eaIdSalt;
  delete next.eaIdIv;
  delete next.eaIdEncVersion;

  const { salt, iv } = eaRandomSaltIv();
  const sealed = await eaSeal(eaId, salt, iv);

  return sealed ? { ...next, ...sealed } : next;
}

// 每个请求开始时注入 Secret（一次部署内值恒定），并清掉按旧值缓存的派生 key，
// 避免换密钥后继续沿用上一个密钥算出的缓存。
function eaConfigure(env) {
  const next = String((env && env.EA_CRYPTO_SECRET) || "").trim();

  if (next !== EA_CRYPTO_SECRET) {
    EA_CRYPTO_SECRET = next;
    eaHkdfKeyPromise = null;
    eaMacKeyPromise = null;
  }

  return eaConfigured();
}

function eaConfigured() {
  return (
    EA_CRYPTO_SECRET.length >= EA_CRYPTO_SECRET_MIN_LENGTH &&
    EA_CRYPTO_SECRET !== EA_CRYPTO_SECRET_PLACEHOLDER
  );
}
// ===== EA CRYPTO END =====

function isEncryptedRecordKey(name) {
  if (
    typeof name !== "string" ||
    !name.startsWith(EA_CRYPTO_RECORD_PREFIX)
  ) {
    return false;
  }

  const suffix = name.slice(EA_CRYPTO_RECORD_PREFIX.length);

  return (
    /^[0-9a-f]+$/.test(suffix) &&
    suffix.length % 2 === 0 &&
    suffix.length >= 2 * (1 + EA_CRYPTO_SALT_BYTES)
  );
}

function legacyRecordKey(recordId) {
  return `${LEGACY_RECORD_PREFIX}${encodeURIComponent(recordId)}`;
}

// 迁移旧数组记录时选择 key：优先 EA ID 的加密 key，其次 recordId。
async function storageKeyFor(record) {
  const eaId = String(record.eaId || "").trim();

  if (eaId) {
    return eaRecordKey(eaId);
  }

  const recordId =
    String(record.recordId || "").trim() ||
    crypto.randomUUID();

  record.recordId = recordId;
  return legacyRecordKey(recordId);
}

// ===== KV 历史记录 =====

// 分页列出某个前缀下的全部 key，同时带上 list 返回的 metadata。
// 记录的 metadata 里存版本（保存时间戳），重建快照时用它判断哪些记录变过。
async function listKeyEntries(kv, prefix) {
  const entries = [];
  let cursor;

  do {
    const options = { prefix };

    if (cursor) options.cursor = cursor;

    const page = await kv.list(options);
    entries.push(
      ...page.keys.map(item => ({
        name: item.name,
        metadata: item.metadata || null
      }))
    );
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);

  return entries;
}

// 只保留真正属于历史记录的两个前缀，避免把其他 key 当成记录。
// 两个前缀都在 records/ 下，一次 list 前缀 records/ 即可拿到全部 key；
// 比分别 list 两个前缀少一半 list 次数。
async function listRecordEntries(kv) {
  const entries = await listKeyEntries(kv, RECORD_PREFIX);

  return entries.filter(entry =>
    entry.name.startsWith(EA_RECORD_PREFIX) ||
    entry.name.startsWith(LEGACY_RECORD_PREFIX)
  );
}

// 只需要 key 名时用这个（删除回退路径）。
async function listRecordNames(kv) {
  return (await listRecordEntries(kv)).map(
    entry => entry.name
  );
}

// 批量读取；运行时不支持数组 get 时回退到逐条读取。
async function getMany(kv, keys) {
  if (!keys.length) return new Map();

  try {
    const values = await kv.get(keys);

    if (values && typeof values.get === "function") {
      return values;
    }
  } catch {
    // 回退到逐条读取。
  }

  const values = new Map();

  await Promise.all(
    keys.map(async name => {
      try {
        values.set(name, await kv.get(name));
      } catch {
        values.set(name, null);
      }
    })
  );

  return values;
}

// 旧版把全部记录放在 history.json 数组中。
// 首次访问时拆分到独立 key，并删除旧数组，避免单个 key 无限增长。
const migrationCache = new WeakMap();

function ensureLegacyMigrated(kv) {
  let running = migrationCache.get(kv);

  if (!running) {
    running = migrateLegacyHistory(kv).catch(error => {
      migrationCache.delete(kv);
      throw error;
    });
    migrationCache.set(kv, running);
  }

  return running;
}

async function migrateLegacyHistory(kv) {
  const raw = await kv.get(LEGACY_HISTORY_KEY);

  if (!raw) return;

  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    data = null;
  }

  const records = Array.isArray(data)
    ? data.map(sanitizeRecord).filter(Boolean)
    : [];

  for (let i = 0; i < records.length; i += KV_BULK_READ_LIMIT) {
    const chunk = records.slice(i, i + KV_BULK_READ_LIMIT);
    const keys = await Promise.all(
      chunk.map(storageKeyFor)
    );
    const existing = await getMany(kv, keys);

    for (let j = 0; j < chunk.length; j += 1) {
      // 不覆盖迁移期间已经写入的新记录。
      if (existing.get(keys[j])) continue;

      const stored = await eaSealRecord(
        chunk[j],
        chunk[j].eaId || ""
      );

      // 迁移时一并写入版本 metadata，重建快照时不必再读这条记录。
      await kv.put(keys[j], JSON.stringify(stored), {
        metadata: { t: recordVersion(stored) }
      });
    }
  }

  await kv.delete(LEGACY_HISTORY_KEY);
}

function recordTime(record) {
  const time = Date.parse(record?.timestamp || "");
  return Number.isFinite(time) ? time : 0;
}

// 记录版本 = 保存时间戳，定时刷新后取「保存时间」和「数据刷新时间」里较晚的那个。
// 写入时放进 KV metadata，list 时随 key 一起返回，
// 重建快照就只需要重读「版本变了」的记录，不必每次读全表。
function recordVersion(record) {
  const candidates = [record?.timestamp, record?.statsUpdatedAt]
    .map(value => Date.parse(String(value || "")))
    .filter(time => Number.isFinite(time));

  if (!candidates.length) {
    return String(record?.timestamp || "");
  }

  return new Date(Math.max(...candidates)).toISOString();
}

// 同一记录在同一毫秒内被重复保存时把时间戳顺延 1ms：
// 版本一定变化，重建快照才会发现这次更新。
function nextRecordTimestamp(previous) {
  const now = Date.now();
  const prev = Date.parse(previous || "");
  const next =
    Number.isFinite(prev) && prev >= now ? prev + 1 : now;

  return new Date(next).toISOString();
}

// 快照里已有这条记录，且版本与 list 返回的 metadata 一致时可以直接复用。
// metadata 缺失（旧记录）视为需要重读，读完顺手补写一次。
function recordNeedsReload(known, entry) {
  if (!entry || !entry.metadata || typeof entry.metadata.t !== "string") {
    return true;
  }

  return entry.metadata.t !== recordVersion(known);
}

// 同一个 EA ID 出现新旧两个 key 时，保留时间更新的一条。
function pickNewerRecord(current, existing) {
  if (!existing) return current;

  return recordTime(current) > recordTime(existing)
    ? current
    : existing;
}

// 迁移/双 key 期间可能读到同一条记录两次，按 recordId 去重。
function dedupeRecords(records) {
  const byRecordId = new Map();

  for (const record of records) {
    if (!record.recordId) {
      byRecordId.set(
        `${record.matchedName || ""}|${record.timestamp || ""}`,
        record
      );
      continue;
    }

    const existing = byRecordId.get(record.recordId);

    if (!existing || recordTime(record) > recordTime(existing)) {
      byRecordId.set(record.recordId, record);
    }
  }

  return [...byRecordId.values()];
}

// 读取全部历史记录：先列 key，再按 100 个一批批量读取。
// v1 记录（HMAC key / 明文 key / 旧加密格式）在这里自动迁移到 v2：
// 同一个 EA ID 的加密 key，记录里的 EA ID 也换成同一套方案的密文。
async function listRecords(kv) {
  await ensureLegacyMigrated(kv);

  const names = await listRecordNames(kv);

  const records = [];
  const migratedTargets = new Map();

  for (let i = 0; i < names.length; i += KV_BULK_READ_LIMIT) {
    const chunk = names.slice(i, i + KV_BULK_READ_LIMIT);
    const values = await getMany(kv, chunk);

    for (const name of chunk) {
      // 同批次里旧 key 已迁移到目标 key，直接使用迁移后的记录。
      if (migratedTargets.has(name)) {
        records.push(migratedTargets.get(name));
        continue;
      }

      let record;

      try {
        record = sanitizeRecord(
          JSON.parse(values.get(name))
        );
      } catch {
        // 跳过无法解析的单条记录。
        continue;
      }

      if (!record) continue;

      // 已经是统一的 v2 格式：key 和记录都用同一套加密。
      if (
        Number(record.eaIdEncVersion) >=
          EA_CRYPTO_VERSION &&
        isEncryptedRecordKey(name)
      ) {
        if (record.eaId) {
          // 极端情况：v2 key 下仍有明文，补一次加密。
          record = await eaSealRecord(
            record,
            record.eaId
          );
          await kv.put(name, JSON.stringify(record), {
            metadata: { t: recordVersion(record) }
          });
        }

        // 返回 key（密文形式的 KV key），页面删除时可直接按 key 删除，不用再 list 全表。
        records.push({ ...record, key: name });
        continue;
      }

      // 旧格式：先拿到 EA ID（明文或 v1 密文），再换成 v2。
      const eaId =
        record.eaId || (await eaOpen(record));

      if (!eaId) {
        // 没有 EA ID 的旧记录没有可迁移的目标 key，保持原样。
        records.push({ ...record, key: name });
        continue;
      }

      const targetKey = await eaRecordKey(eaId);
      const stored = await eaSealRecord(record, eaId);

      if (targetKey === name) {
        // key 巧合相同（理论上不会）时只重写记录内容。
        await kv.put(name, JSON.stringify(stored), {
          metadata: { t: recordVersion(stored) }
        });
        records.push({ ...stored, key: name });
        continue;
      }

      let targetRecord = null;

      try {
        targetRecord = await kv.get(
          targetKey,
          "json"
        );
      } catch {
        targetRecord = null;
      }

      // 新旧两条同时存在时保留时间较新的，避免迁移覆盖新数据。
      const chosen = pickNewerRecord(
        stored,
        targetRecord
      );

      await kv.put(
        targetKey,
        JSON.stringify(chosen),
        { metadata: { t: recordVersion(chosen) } }
      );
      await kv.delete(name);

      migratedTargets.set(targetKey, { ...chosen, key: targetKey });
      records.push({ ...chosen, key: targetKey });
    }
  }

  return dedupeRecords(records);
}

// 兜底：按 recordId 查找并删除（没有 eaId 时使用）。
async function deleteRecordsByRecordId(kv, recordIds) {
  const wanted = new Set(recordIds);
  const deletedIds = new Set();
  const names = await listRecordNames(kv);

  for (let i = 0; i < names.length; i += KV_BULK_READ_LIMIT) {
    const chunk = names.slice(i, i + KV_BULK_READ_LIMIT);
    const values = await getMany(kv, chunk);

    for (const name of chunk) {
      let record;

      try {
        record = JSON.parse(values.get(name));
      } catch {
        continue;
      }

      if (
        !record ||
        typeof record !== "object" ||
        Array.isArray(record)
      ) {
        continue;
      }

      const recordId = String(record.recordId || "");

      if (!recordId || !wanted.has(recordId)) continue;

      await kv.delete(name);
      deletedIds.add(recordId);
    }
  }

  return [...deletedIds];
}

function isDeletableRecordKey(key) {
  if (
    typeof key !== "string" ||
    !key ||
    key.length > 512 ||
    key.includes("..") ||
    key.includes("//")
  ) {
    return false;
  }

  // v2：records/ea/e/<密文>。
  if (isEncryptedRecordKey(key)) return true;

  // v1 的 HMAC key，迁移完成前仍然允许删除。
  if (
    key.startsWith(EA_LEGACY_HASHED_PREFIX) &&
    /^[0-9a-f]{64}$/.test(
      key.slice(EA_LEGACY_HASHED_PREFIX.length)
    )
  ) {
    return true;
  }

  if (key.startsWith(LEGACY_RECORD_PREFIX)) {
    return key.length > LEGACY_RECORD_PREFIX.length;
  }

  // 更早的明文 key：records/ea/<encodeURIComponent(eaId)>。
  return (
    key.startsWith(EA_RECORD_PREFIX) &&
    key.length > EA_RECORD_PREFIX.length
  );
}

// 优先按 key 直接删除；没有 key 或 key 读取失败时才回退按 recordId 查找（会 list 一次）。
async function deleteRecords(kv, items) {
  const deletedIds = new Set();
  const fallbackIds = new Set();

  for (const item of items) {
    const recordId = String(item.recordId || "").trim();
    const key = String(item.key || "").trim();

    if (key && isDeletableRecordKey(key)) {
      let exists;

      try {
        exists = await kv.get(key);
      } catch {
        // 读取失败才回退到按 recordId 查找。
        exists = undefined;
      }

      if (exists != null) {
        await kv.delete(key);
      }

      // key 合法但已不存在时按“已删除”处理，不再全量 list。
      if (exists !== undefined) {
        if (recordId) deletedIds.add(recordId);
        continue;
      }
    }

    if (recordId) fallbackIds.add(recordId);
  }

  if (fallbackIds.size) {
    const found = await deleteRecordsByRecordId(
      kv,
      [...fallbackIds]
    );

    found.forEach(id => deletedIds.add(id));
  }

  return [...deletedIds];
}

// ===== 读取快照（backup.json）=====
// records/ 下的分键记录是真源，backup.json 只是物化的读模型：
//   - /api/history 直接返回它：1 次 get，不再 list、不再逐条读；
//   - 每次保存/删除后从真源重建并整包写回：1 次 list + 批量读 + 1 次写。
// 位置是根 key，不在 records/ 下，不会被当成历史记录。

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 读取快照；缺失、损坏或版本不符时返回 null，由调用方回退到全量读取并重建。
async function readBackupSnapshot(kv) {
  let raw;

  try {
    raw = await kv.get(BACKUP_KEY);
  } catch {
    return null;
  }

  if (!raw) return null;

  let snapshot;

  try {
    snapshot = JSON.parse(raw);
  } catch {
    return null;
  }

  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    Array.isArray(snapshot) ||
    snapshot.version !== BACKUP_VERSION ||
    !Array.isArray(snapshot.records)
  ) {
    return null;
  }

  return snapshot;
}

async function buildBackupSnapshot(kv, options = {}) {
  const full = options.full === true;

  // 旧版 history.json 数组先迁移成独立 key，否则快照会缺这些记录。
  await ensureLegacyMigrated(kv);

  // 上一次的快照作为复用基准：metadata 版本和快照里一致的记录不必重读。
  // full=true 时忽略基准，强制全部重读，用于手工改过 KV 之后校准。
  const previous = full ? null : await readBackupSnapshot(kv);
  const knownByKey = new Map();

  if (previous) {
    for (const record of previous.records) {
      if (record && typeof record.key === "string") {
        knownByKey.set(record.key, record);
      }
    }
  }

  const entries = await listRecordEntries(kv);
  const pending = [];

  for (const entry of entries) {
    const known = knownByKey.get(entry.name);

    if (!known || recordNeedsReload(known, entry)) {
      pending.push(entry);
    }
  }

  // 只读新增/改动/缺 metadata 的记录；正常情况就是刚保存的那一条。
  const loaded = new Map();

  for (let i = 0; i < pending.length; i += KV_BULK_READ_LIMIT) {
    const chunk = pending.slice(i, i + KV_BULK_READ_LIMIT);
    const values = await getMany(
      kv,
      chunk.map(entry => entry.name)
    );

    for (const entry of chunk) {
      const raw = values.get(entry.name);

      if (raw != null) loaded.set(entry.name, raw);
    }
  }

  const records = [];

  for (const entry of entries) {
    const name = entry.name;
    const known = knownByKey.get(name);
    const reusable = known && !recordNeedsReload(known, entry);
    let record;
    let raw = null;
    let sealedValue = null;

    if (reusable) {
      record = known;
    } else {
      raw = loaded.get(name);

      // 读取和 list 之间被删掉的记录：直接跳过。
      if (raw == null) continue;

      try {
        record = sanitizeRecord(JSON.parse(raw));
      } catch {
        // 汇总时跳过损坏的单条记录。
        continue;
      }

      if (!record) continue;
    }

    // 旧记录里若还留着明文 EA ID：快照不返回明文，并顺手加密回写记录。
    if (record.eaId) {
      if (eaConfigured()) {
        const sealed = await eaSealRecord(
          record,
          record.eaId
        );

        sealedValue = JSON.stringify(sealed);
        record = sanitizeRecord(sealed) || record;
      } else {
        // 没有主密钥时无法加密，至少不要把明文写进快照。
        record = { ...record };
        delete record.eaId;
      }
    }

    // 补 metadata，之后重建就不必再读这条：
    // 1) 旧记录没有 metadata（一次性回填）；2) 刚刚加密回写了值。
    const needsMetadata =
      raw != null &&
      (!entry.metadata || typeof entry.metadata.t !== "string");

    if (sealedValue || needsMetadata) {
      try {
        await kv.put(name, sealedValue || raw, {
          metadata: { t: recordVersion(record) }
        });
      } catch {
        // 回写失败不影响本次快照，下次重建还会再试。
      }
    }

    records.push({ ...record, key: name });
  }

  // 最新的排在前面，和历史页的默认顺序一致。
  records.sort((a, b) => recordTime(b) - recordTime(a));

  return {
    version: BACKUP_VERSION,
    updatedAt: new Date().toISOString(),
    count: records.length,
    records
  };
}

async function refreshBackup(kv, options = {}) {
  let snapshot = await buildBackupSnapshot(kv, options);
  let payload = JSON.stringify(snapshot);

  for (let attempt = 1; ; attempt += 1) {
    try {
      await kv.put(BACKUP_KEY, payload);
      return snapshot;
    } catch (error) {
      // 同一个 key 每秒只能写 1 次：等一拍后重新从真源重建，
      // 让这次写入包含这期间的新记录，而不是重放一份旧快照。
      if (attempt >= BACKUP_WRITE_ATTEMPTS) throw error;

      await sleep(BACKUP_RETRY_DELAY_MS);

      snapshot = await buildBackupSnapshot(kv, options);
      payload = JSON.stringify(snapshot);
    }
  }
}

// 同一 Worker isolate 内串行刷新备份，避免并发保存/删除时较早启动的全量快照
// 较晚写入 backup.json，覆盖更新的快照。不同 isolate 之间仍受 KV 最终一致性影响。
const backupRefreshQueues = new WeakMap();

// 保存/删除后刷新汇总：有 ctx 时交给 waitUntil，不拖慢响应；
// 本地测试或没有 ctx 的环境直接等待，保证任务完成。
async function queueBackupRefresh(env, ctx) {
  const kv = env.BF6_HISTORY;
  const previous = backupRefreshQueues.get(kv) || Promise.resolve();

  const task = previous
    .catch(() => null)
    .then(() => refreshBackup(kv))
    .catch(error => {
      console.error(
        "backup.json 刷新失败",
        errorDetail(error)
      );
      return null;
    });

  backupRefreshQueues.set(kv, task);

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(task);
    return null;
  }

  return task;
}

// ===== 管理员与 Tracker 代理 =====

function validAdmin(request, env) {
  const configured = env.ADMIN_PASSWORD;
  const supplied =
    request.headers.get("X-Admin-Password") || "";

  return (
    typeof configured === "string" &&
    configured.length > 0 &&
    supplied === configured
  );
}

// BF6 Tracker API 代理。
async function proxyTracker(url) {
  if (
    url.pathname !== "/api/v2/search" &&
    url.pathname !== "/api/v2/profile"
  ) {
    return jsonResponse({ error: "Not Found" }, 404);
  }

  const target = new URL(
    url.pathname.replace(/^\/api/, "") + url.search,
    TRACKER_ORIGIN
  );

  try {
    const upstream = await fetch(target.toString(), {
      headers: {
        "Accept": "application/json",
        "User-Agent":
          "Mozilla/5.0 (compatible; BF6-S-Calculator/2.0)"
      }
    });

    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: {
        ...corsHeaders(),
        "Content-Type":
          upstream.headers.get("Content-Type") ||
          "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      }
    });

  } catch (error) {
    return jsonResponse({
      error: "BF6 Tracker 请求失败",
      detail: errorDetail(error)
    }, 502);
  }
}

// ===== 定时刷新玩家数据 =====

function refreshMaxPerRun(env) {
  const value = Number(env && env.REFRESH_MAX_PER_RUN);

  if (!Number.isFinite(value) || value < 1) {
    return REFRESH_DEFAULT_MAX_PER_RUN;
  }

  return Math.min(REFRESH_HARD_MAX_PER_RUN, Math.floor(value));
}

function refreshMinIntervalMs(env) {
  const minutes = Number(env && env.REFRESH_MIN_INTERVAL_MINUTES);
  const safe = Number.isFinite(minutes) && minutes >= 0
    ? minutes
    : REFRESH_DEFAULT_MIN_INTERVAL_MINUTES;

  return safe * 60 * 1000;
}

function readFiniteNumber(value) {
  if (value === null || value === undefined || value === "") return null;

  const number = Number(value);

  return Number.isFinite(number) && number >= 0 ? number : null;
}

// 等级在 profile 响应里就有：profile.playerProfiles[0].playerCard.rank，
// 它和 /v2/rank 的 rank.career.rank 是同一个值（75 / 156 / 187 实测一致），
// 所以不需要额外请求一次 /v2/rank。页面是从搜索结果拿 rank，这里用同一来源的等价字段。
function levelFromProfile(profile) {
  const list = profile?.profile?.playerProfiles;

  if (!Array.isArray(list)) return null;

  for (const player of list) {
    const level =
      readFiniteNumber(player?.playerCard?.rank) ??
      readFiniteNumber(player?.rank);

    if (level !== null) return Math.round(level);
  }

  return null;
}

// 与前端 fillFromProfile 保持同一口径：KPM / K/D 优先用真人数据，
// 击杀数取「真人击杀」（dividedKills.human）。
// KPM / K/D / 击杀任一缺失就整条不更新，避免把好数据覆盖成残缺值。
function statsFromProfile(profile) {
  const overview = profile?.stats?.all?.overview || {};
  const warfareOverview = profile?.stats?.warfare?.overview || {};
  const skillComponents =
    profile?.skillScopes?.warfare?.skillComponents || {};

  const kpm = readFiniteNumber(
    skillComponents.humanKillsPerMinute ?? overview.killsPerMinute
  );
  const kd = readFiniteNumber(
    skillComponents.humanKillDeath ?? overview.killDeath
  );
  const kills = readFiniteNumber(
    warfareOverview.dividedKills?.human ??
      overview.dividedKills?.human
  );
  const level = levelFromProfile(profile);

  if ([kpm, kd, kills].some(value => value === null)) {
    return null;
  }

  const stats = {
    // 前端保存时是 toFixed(2)，这里保持一致，避免刷新后小数位变长。
    kpm: Number(kpm.toFixed(2)),
    kd: Number(kd.toFixed(2)),
    kills: Math.round(kills)
  };

  // profile 里没有等级时不带 level 字段：这一轮只更新前三项，等级沿用记录里的值。
  if (level !== null) stats.level = level;

  return stats;
}

// 与 index.html 的 calc() 同一个公式：Σ 权重% × 数值 / 基准值。
function computeFormulaScore(formula, values) {
  let total = 0;

  for (const key of FORMULA_KEYS) {
    const raw = Number(values[key]);
    const value = Number.isFinite(raw) && raw > 0 ? raw : 0;
    total += (formula.weights[key] / 100) * value / formula.baselines[key];
  }

  return Number(total.toFixed(4));
}

async function readStoredFormula(kv) {
  try {
    const stored = await kv.get(FORMULA_KEY, "json");

    return normalizeFormulaPayload(stored) || defaultFormulaPayload();
  } catch {
    // 公式读取失败不阻塞刷新：用默认公式，至少把数值更新掉。
    return defaultFormulaPayload();
  }
}

async function fetchTrackerJson(path) {
  const response = await fetch(`${TRACKER_ORIGIN}${path}`, {
    headers: {
      "Accept": "application/json",
      "User-Agent": "Mozilla/5.0 (compatible; BF6-S-Calculator/2.0)"
    },
    signal: AbortSignal.timeout(REFRESH_FETCH_TIMEOUT_MS)
  });

  if (!response.ok) {
    throw new Error(`Tracker ${response.status}`);
  }

  return await response.json();
}

// 刷新时间戳要严格大于旧的版本，否则 metadata.t 不变，快照重建发现不了这次更新。
function nextStatsTimestamp(previousTimestamp) {
  const now = Date.now();
  const previous = Date.parse(String(previousTimestamp || ""));
  const next = Number.isFinite(previous) && previous >= now
    ? previous + 1
    : now;

  return new Date(next).toISOString();
}

async function refreshOneRecord(kv, record, formula, options) {
  const name = record.key;
  const matchedName = String(record.matchedName || "").trim();

  // 最近一次成功刷新的时间就存在记录里（statsUpdatedAt），不再依赖 KV metadata。
  const lastRefreshed = Date.parse(String(record.statsUpdatedAt || ""));

  if (
    !options.force &&
    Number.isFinite(lastRefreshed) &&
    Date.now() - lastRefreshed < options.minIntervalMs
  ) {
    return { key: name, status: "skipped", reason: "recent" };
  }

  // 记录来自 backup.json 快照，EA ID 是密文，用主密钥解回明文。
  const eaId = await eaOpen(record);

  if (!eaId) {
    return { key: name, status: "skipped", reason: "no-ea-id" };
  }

  let profile;

  try {
    profile = await fetchTrackerJson(
      `${TRACKER_PROFILE_PATH}?identifier=${encodeURIComponent(eaId)}`
    );
  } catch (error) {
    return {
      key: name,
      status: "failed",
      matchedName,
      reason: errorDetail(error)
    };
  }

  const stats = statsFromProfile(profile);

  if (!stats) {
    return {
      key: name,
      status: "skipped",
      matchedName,
      reason: "incomplete-stats"
    };
  }

  // 等级只在 profile 响应里确实带出来时才参与比较；没有就只更新前三项。
  const changedKeys = ["kpm", "kd", "kills"];

  if (stats.level !== undefined) {
    changedKeys.push("level");

    // 记录里存了 rank（保存时从搜索结果带过来的同一个等级值），就一起改，
    // 免得同一个数字在两条字段里新旧不一致。
    if (Object.prototype.hasOwnProperty.call(record, "rank")) {
      stats.rank = stats.level;
      changedKeys.push("rank");
    }
  }

  const changed = changedKeys.filter(
    key => Number(record[key]) !== stats[key]
  );

  // 管理员接口的 ?dry=1：只报告差异，不写 KV。
  if (options.dryRun) {
    return changed.length
      ? { key: name, status: "changed", matchedName, changed, stats }
      : { key: name, status: "unchanged", matchedName };
  }

  // 写回用快照里的记录（去掉快照额外附加的 key 字段）。
  const body = { ...record };
  delete body.key;

  // statsUpdatedAt 顺延到严格大于旧版本，否则 metadata.t 不变，快照重建发现不了这次写入。
  const stampedAt = nextStatsTimestamp(
    record.statsUpdatedAt || record.timestamp
  );

  // 重算 S 值：等级用这次查到的，没查到就用记录里原来的。
  const scoreValues = {
    ...stats,
    level: Number(stats.level ?? record.level ?? record.rank ?? 0)
  };

  // 数值没变也要写回一次：statsUpdatedAt 前移后它才会排到队列末尾，
  // 否则它每天都是「最旧的」，会把后面的记录卡住。
  const next = changed.length
    ? {
        ...body,
        ...stats,
        s: computeFormulaScore(
          normalizeFormulaPayload(record.formula) || formula,
          scoreValues
        ),
        statsUpdatedAt: stampedAt
      }
    : { ...body, statsUpdatedAt: stampedAt };

  await kv.put(name, JSON.stringify(next), {
    metadata: { t: recordVersion(next) }
  });

  return {
    key: name,
    status: changed.length ? "updated" : "unchanged",
    matchedName,
    changed,
    stats
  };
}

// 记录上次刷新的时间：statsUpdatedAt（定时任务写回）优先，没有就用保存时间。
// 排序完全基于记录内容，不再依赖 KV metadata。
function recordRefreshStamp(record) {
  const time = Date.parse(
    String(record.statsUpdatedAt || record.timestamp || "")
  );

  return Number.isFinite(time) ? time : 0;
}

// 刷新一批记录：总是挑「最久没更新过」的一批，
// 所以按最旧 → 最新轮着刷，不会卡在某几条上。
// 入口有两个：Cron Trigger（凌晨 3 点起分批）和管理员接口 POST /api/refresh（页面不放按钮）。
async function refreshRecords(env, options = {}) {
  const kv = env && env.BF6_HISTORY;

  if (!kv) {
    return { error: "KV 未绑定", processed: 0 };
  }

  if (!eaConfigure(env)) {
    return { error: "EA_CRYPTO_SECRET 未配置，无法解密 EA ID", processed: 0 };
  }

  const requested = Number(options.limit);
  const maxPerRun =
    Number.isFinite(requested) && requested > 0
      ? Math.min(REFRESH_HARD_MAX_PER_RUN, Math.floor(requested))
      : refreshMaxPerRun(env);
  const minIntervalMs = options.force ? 0 : refreshMinIntervalMs(env);

  // 名单直接来自读路径快照 backup.json：一次 get 就拿到全部记录，
  // 每条都带它在 KV 里的 key 和加密后的 EA ID。不用 list，也不用逐条读。
  // 快照缺失 / 版本过旧时先重建一次再继续。
  let snapshot = await readBackupSnapshot(kv);

  if (!snapshot) {
    try {
      snapshot = await refreshBackup(kv);
    } catch (error) {
      return {
        error: `backup.json 不可用：${errorDetail(error)}`,
        processed: 0
      };
    }
  }

  const candidates = snapshot.records.filter(
    record =>
      record &&
      typeof record.key === "string" &&
      isEncryptedRecordKey(record.key)
  );

  if (!candidates.length) {
    return {
      processed: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      failed: 0,
      total: 0,
      records: []
    };
  }

  const picked = candidates
    .map(record => ({ record, stamp: recordRefreshStamp(record) }))
    .sort(
      (a, b) =>
        a.stamp - b.stamp ||
        (a.record.key < b.record.key ? -1 : a.record.key > b.record.key ? 1 : 0)
    )
    .slice(0, maxPerRun)
    .map(item => item.record);

  const formula = await readStoredFormula(kv);
  const results = [];

  for (const record of picked) {
    try {
      results.push(
        await refreshOneRecord(kv, record, formula, {
          force: Boolean(options.force),
          minIntervalMs,
          dryRun: Boolean(options.dryRun)
        })
      );
    } catch (error) {
      results.push({
        key: record.key,
        status: "failed",
        matchedName: String(record.matchedName || ""),
        reason: errorDetail(error)
      });
    }
  }

  const count = status =>
    results.filter(result => result.status === status).length;

  // 跳过原因分项统计：recent = 5 小时内刚刷过；no-ea-id = 解不出 EA ID（多半是主密钥不匹配）。
  const skipReasons = {};

  for (const result of results) {
    if (result.status !== "skipped") continue;

    const reason = result.reason || "unknown";
    skipReasons[reason] = (skipReasons[reason] || 0) + 1;
  }

  const updated = count("updated");
  // 数值没变也会写回一次（顺延 statsUpdatedAt），所以 updated + unchanged 就是写回条数。
  const written = updated + count("unchanged");
  const summary = {
    processed: results.length,
    updated,
    unchanged: count("unchanged"),
    skipped: count("skipped"),
    failed: count("failed"),
    total: candidates.length,
    maxPerRun,
    dryRun: Boolean(options.dryRun),
    skipReasons,
    // 手动排查时能看到每条的结果（含 skipped 的原因）。
    records: results.filter(result =>
      ["updated", "changed", "failed", "skipped"].includes(result.status)
    )
  };

  // 只要写回过（哪怕数值没变）就重建 backup.json，
  // 否则快照里的 statsUpdatedAt 还是旧的，下一轮会重复挑中同一批。
  if (written && !options.dryRun) {
    try {
      await refreshBackup(kv);
    } catch (error) {
      console.warn("[refresh] backup.json 重建失败", errorDetail(error));
    }
  }

  return summary;
}


// ===== 路由处理 =====

async function handleTracker(request, url) {
  if (request.method !== "GET") {
    return methodNotAllowed();
  }

  return proxyTracker(url);
}

async function handleHistory(request, env, ctx) {
  if (request.method !== "GET") {
    return methodNotAllowed();
  }

  const kv = env.BF6_HISTORY;
  const snapshot = await readBackupSnapshot(kv);

  // 正常路径：只读一次快照，不 list、不逐条读。
  if (snapshot) {
    return jsonResponse(snapshot.records, 200, {
      "X-History-Source": "snapshot",
      "X-Snapshot-Updated-At": snapshot.updatedAt || ""
    });
  }

  // 快照缺失/损坏/版本过旧：退回全量读取（顺带迁移旧格式），并后台重建快照。
  const records = await listRecords(kv);

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(
      refreshBackup(kv).catch(error => {
        console.warn(
          "快照重建失败",
          errorDetail(error)
        );
        return null;
      })
    );
  }

  return jsonResponse(records, 200, {
    "X-History-Source": "rebuild"
  });
}

async function handleVerifyPassword(request, env) {
  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  const denied = adminGate(request, env);

  if (denied) return denied;

  return jsonResponse({ status: "ok" });
}

// ===== S 值公式（全局配置） =====

function defaultFormulaPayload() {
  return {
    weights: { ...DEFAULT_S_FORMULA.weights },
    baselines: { ...DEFAULT_S_FORMULA.baselines }
  };
}

// 读取和写入共用同一套校验：四项齐全、权重 0–100、基准值 (0, 1e9]。
function normalizeFormulaPayload(value) {
  if (!isPlainObject(value)) return null;

  const weights = value.weights;
  const baselines = value.baselines;

  if (!isPlainObject(weights) || !isPlainObject(baselines)) {
    return null;
  }

  const formula = { weights: {}, baselines: {} };

  for (const key of FORMULA_KEYS) {
    const weight = Number(weights[key]);
    const baseline = Number(baselines[key]);

    if (
      !Number.isFinite(weight) ||
      weight < 0 ||
      weight > 100 ||
      !Number.isFinite(baseline) ||
      baseline <= 0 ||
      baseline > 1e9
    ) {
      return null;
    }

    formula.weights[key] = weight;
    formula.baselines[key] = baseline;
  }

  return formula;
}

async function handleFormula(request, env) {
  // 读取公开：所有访客都使用同一套公式。
  if (request.method === "GET") {
    let stored = null;

    try {
      stored = await env.BF6_HISTORY.get(FORMULA_KEY, "json");
    } catch (error) {
      // 让页面保留本机缓存，而不是把一次读取失败误判成“没有配置公式”。
      return jsonResponse({
        error: "公式读取失败",
        detail: errorDetail(error)
      }, 500);
    }

    const normalized = normalizeFormulaPayload(stored);
    const formula = normalized || defaultFormulaPayload();

    return jsonResponse({
      formula,
      updatedAt: normalized ? stored.updatedAt || null : null
    });
  }

  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  // 只有管理员可以修改全局公式。
  const denied = adminGate(request, env);

  if (denied) return denied;

  const parsed = await readJsonBody(
    request,
    MAX_FORMULA_BODY_BYTES
  );

  if (parsed.error) return parsed.error;

  const formula = normalizeFormulaPayload(
    parsed.value?.formula
  );

  if (!formula) {
    return jsonResponse({
      error:
        "公式格式不正确：需要 kpm、kd、kills、level 四项，权重 0–100，基准值大于 0"
    }, 400);
  }

  const stored = {
    ...formula,
    updatedAt: new Date().toISOString()
  };

  try {
    await env.BF6_HISTORY.put(
      FORMULA_KEY,
      JSON.stringify(stored)
    );
  } catch (error) {
    return jsonResponse({
      error: "公式保存失败",
      detail: errorDetail(error)
    }, 500);
  }

  return jsonResponse({
    status: "success",
    formula,
    updatedAt: stored.updatedAt
  });
}

async function handleDelete(request, env, ctx) {
  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  const denied = adminGate(request, env);

  if (denied) return denied;

  const parsed = await readJsonBody(
    request,
    MAX_DELETE_BODY_BYTES
  );

  if (parsed.error) return parsed.error;

  const body = parsed.value;
  const rawRecords = Array.isArray(body?.records)
    ? body.records
    : null;
  const rawIds = Array.isArray(body?.recordIds)
    ? body.recordIds
    : null;

  let items = [];

  if (rawRecords) {
    items = rawRecords
      .map(item => ({
        recordId:
          typeof item?.recordId === "string"
            ? item.recordId.trim()
            : "",
        key:
          typeof item?.key === "string"
            ? item.key.trim()
            : ""
      }))
      .filter(item => item.recordId);
  } else if (rawIds) {
    items = rawIds
      .filter(id => typeof id === "string" && id.trim())
      .map(id => ({
        recordId: id.trim(),
        key: ""
      }));
  }

  // 按 recordId 去重，保留可用的 key。
  const itemById = new Map();

  for (const item of items) {
    const existing = itemById.get(item.recordId);

    if (!existing) {
      itemById.set(item.recordId, { ...item });
    } else if (!existing.key && item.key) {
      existing.key = item.key;
    }
  }

  const deleteItems = [...itemById.values()];

  if (!deleteItems.length) {
    return jsonResponse({
      error: "请选择要删除的记录"
    }, 400);
  }

  if (deleteItems.length > MAX_DELETE_IDS) {
    return jsonResponse({
      error: `一次最多删除 ${MAX_DELETE_IDS} 条记录`
    }, 400);
  }

  try {
    const deletedIds = await deleteRecords(
      env.BF6_HISTORY,
      deleteItems
    );

    // 删除后重建读路径快照，失败不影响删除结果。
    await queueBackupRefresh(env, ctx);

    return jsonResponse({
      status: "success",
      deleted: deletedIds.length,
      deletedIds
    });
  } catch (error) {
    return jsonResponse({
      error: "删除失败",
      detail: errorDetail(error)
    }, 500);
  }
}

// 手动重建 backup.json：管理员触发，用于部署后初始化或外部改动数据后校准。
// 默认走增量（只读版本变了的记录）；带 ?full=1 时强制全量重读。
async function handleBackup(request, env) {
  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  const denied = adminGate(request, env);

  if (denied) return denied;

  const full = new URL(request.url).searchParams.get("full") === "1";

  try {
    const snapshot = await refreshBackup(
      env.BF6_HISTORY,
      { full }
    );

    return jsonResponse({
      status: "success",
      key: BACKUP_KEY,
      full,
      count: snapshot.count,
      updatedAt: snapshot.updatedAt
    });
  } catch (error) {
    return jsonResponse({
      error: "汇总写入失败",
      detail: errorDetail(error)
    }, 500);
  }
}

// 管理员手动刷新：页面不提供按钮，只留接口，方便临时补跑一次。
// ?limit=N 本轮条数（默认用 REFRESH_MAX_PER_RUN）；?force=1 忽略最小间隔；?dry=1 只看差异不写。
// 和 Cron 走完全相同的逻辑，跑完同样会重建 backup.json。
async function handleRefresh(request, env) {
  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  const denied = adminGate(request, env);

  if (denied) return denied;

  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit"));

  try {
    const summary = await refreshRecords(env, {
      limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
      force: url.searchParams.get("force") === "1",
      dryRun: url.searchParams.get("dry") === "1"
    });

    if (summary.error) {
      return jsonResponse({ error: summary.error }, 503);
    }

    console.log(
      "[refresh] 手动 " +
      JSON.stringify({
        processed: summary.processed,
        updated: summary.updated,
        skipped: summary.skipped,
        failed: summary.failed,
        dryRun: summary.dryRun
      })
    );

    return jsonResponse({ status: "success", ...summary });
  } catch (error) {
    return jsonResponse({
      error: "刷新失败",
      detail: errorDetail(error)
    }, 500);
  }
}

async function handleSave(request, env, ctx) {
  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  const parsed = await readJsonBody(
    request,
    MAX_SAVE_BODY_BYTES
  );

  if (parsed.error) return parsed.error;

  const record = parsed.value;

  if (!isPlainObject(record)) {
    return jsonResponse({
      error: "记录格式不正确"
    }, 400);
  }

  // 兼容旧前端 name 字段。
  // 新历史记录统一使用 matchedName。
  const matchedName = String(
    record.matchedName || record.name || ""
  ).trim();

  if (!matchedName) {
    return jsonResponse({
      error: "缺少玩家名称 matchedName，请重新查询玩家"
    }, 400);
  }

  if (
    typeof record.groupName !== "string" ||
    !record.groupName.trim()
  ) {
    return jsonResponse({
      error: "请填写完整的群内名称"
    }, 400);
  }

  // 数值校验。
  const requiredNumbers = [
    "kpm",
    "kd",
    "kills",
    "level",
    "s"
  ];

  const missing = requiredNumbers.filter((key) =>
    record[key] === null ||
    record[key] === undefined ||
    record[key] === "" ||
    !Number.isFinite(Number(record[key])) ||
    Number(record[key]) < 0
  );

  if (missing.length) {
    return jsonResponse({
      error:
        `查询数据不完整，缺少有效数值：${missing.join("、")}`
    }, 400);
  }

  // 历史记录以 EA ID 为 key，必须提供。
  const eaId = String(
    record.eaId || record.identifier || ""
  ).trim();

  if (!eaId) {
    return jsonResponse({
      error: "缺少 EA ID eaId，请重新查询玩家"
    }, 400);
  }

  try {
    // 旧版 history.json 数组首次访问时自动拆分迁移。
    await ensureLegacyMigrated(env.BF6_HISTORY);

    // key 使用 EA ID 的确定性密文，不再包含明文 EA ID。
    const key = await eaRecordKey(eaId);

    let existing = await env.BF6_HISTORY.get(
      key,
      "json"
    );

    // 兼容旧格式 key：明文 EA ID 的 key 和 v1 的 HMAC key。
    const staleKeys = [];

    for (const legacyKey of [
      `${EA_RECORD_PREFIX}${encodeURIComponent(eaId)}`,
      await eaLegacyRecordKey(eaId)
    ]) {
      if (!legacyKey || legacyKey === key) continue;

      try {
        const legacyRecord =
          await env.BF6_HISTORY.get(
            legacyKey,
            "json"
          );

        if (legacyRecord) {
          staleKeys.push(legacyKey);
          if (!existing) existing = legacyRecord;
        }
      } catch {
        // 旧 key 读取失败不影响本次保存。
      }
    }

    // 构造新记录，并把 EA ID 加密后写入。
    // identifier 只用于兼容旧请求，不会保留。
    // 时间戳同时是记录版本：同一毫秒内重复保存同一记录时顺延 1ms，
    // 保证每次修改都会让 metadata 版本变化，重建快照才能发现更新。
    const savedRecord = sanitizeRecord({
      ...record,
      matchedName,
      eaId,
      recordId:
        record.recordId ||
        existing?.recordId ||
        crypto.randomUUID(),
      timestamp: nextRecordTimestamp(existing?.timestamp)
    });

    const storedRecord = await eaSealRecord(
      savedRecord,
      eaId
    );

    // 写入记录。metadata 里的 t 是版本（保存时间戳）：
    // 重建快照时 list 能直接看到它，只重读版本变了的记录。
    // 刷新名单按记录里的 statsUpdatedAt / timestamp 排，不依赖 metadata。
    await env.BF6_HISTORY.put(
      key,
      JSON.stringify(storedRecord),
      { metadata: { t: recordVersion(storedRecord) } }
    );

    // 迁移成功后删除旧格式 key。
    for (const staleKey of staleKeys) {
      try {
        await env.BF6_HISTORY.delete(staleKey);
      } catch {
        // 删除失败会在下次读取历史时再次尝试迁移。
      }
    }

    // count 直接取读路径快照，避免保存后再 list 全表。
    // 新 EA ID +1；更新已有 EA ID 不变。并发写入时可能短暂不精确，
    // 快照重建后以文件里的 count 为准。
    let count = null;

    try {
      const snapshot = await readBackupSnapshot(
        env.BF6_HISTORY
      );

      if (snapshot) {
        count = snapshot.records.length + (existing ? 0 : 1);
      }
    } catch {
      count = null;
    }

    // 保存后排队重建读路径快照，失败不影响保存结果。
    await queueBackupRefresh(env, ctx);

    return jsonResponse({
      status: "success",
      count,
      updated: Boolean(existing),
      message: existing
        ? "该 EA ID 的记录已更新"
        : "记录保存成功",
      // 返回加密后的记录和 KV key：页面可先插入表格，删除时也能直接按 key 删。
      record: { ...storedRecord, key }
    });
  } catch (error) {
    return jsonResponse({
      error: "云端保存失败",
      detail: errorDetail(error)
    }, 500);
  }
}

// ===== Worker 入口 =====

// 非 /api/ 请求交给 Static Assets（wrangler.toml 里 [assets] 的目录，即 public/）。
// 部署后静态文件通常先于 Worker 命中，这里负责兜底，也覆盖本地 `wrangler dev`。
async function serveAsset(request, env) {
  if (!env.ASSETS) {
    return new Response(
      "ASSETS 绑定未配置：请在 wrangler.toml 的 [assets] 中设置 directory 与 binding",
      {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      }
    );
  }

  try {
    return await env.ASSETS.fetch(request);
  } catch (error) {
    return new Response(
      `静态资源读取失败：${errorDetail(error)}`,
      {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      }
    );
  }
}

export default {
  // Cron Trigger（wrangler.toml 的 [triggers].crons）：
  // 定时把一批历史记录按 EA ID 重新查 Tracker 并更新数值。
  // 只记日志，异常不往外抛（否则 Cloudflare 会把它算成失败调用）。
  async scheduled(event, env) {
    try {
      const summary = await refreshRecords(env);

      if (summary.error) {
        console.error("[refresh] 跳过：", summary.error);
        return;
      }

      console.log(
        "[refresh] 完成 " +
        JSON.stringify({
          processed: summary.processed,
          updated: summary.updated,
          unchanged: summary.unchanged,
          skipped: summary.skipped,
          failed: summary.failed,
          total: summary.total
        })
      );
    } catch (error) {
      console.error("[refresh] 失败", errorDetail(error));
    }
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 只有 /api/ 下的请求走接口逻辑，其余路径返回 public/ 里的静态文件。
    if (!url.pathname.startsWith("/api/")) {
      return serveAsset(request, env);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders()
      });
    }

    if (await isRateLimited(request, env, url.pathname)) {
      // 触发限流时打印 IP + 路径，方便在 Workers Logs 里按 [rate-limit] 搜索。
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const rule = RATE_LIMITS[url.pathname];

      console.warn(
        `[rate-limit] ${ip} ${url.pathname} ` +
        `${rule ? rule.limit : "?"}/${Math.round((rule?.windowMs || 60000) / 1000)}s`
      );

      return jsonResponse(
        { error: "请求过于频繁，请稍后再试" },
        429,
        { "Retry-After": "60" }
      );
    }

    // 每个请求都先注入 Secret：/api/delete、/api/backup 也会读写记录。
    const eaReady = eaConfigure(env);

    // 加密接口依赖 Worker Secret。缺配置时直接给出可操作的 503，
    // 而不是让每条记录都抛“服务器内部错误”。
    if (
      !eaReady &&
      (url.pathname === "/api/history" ||
        url.pathname === "/api/save")
    ) {
      return jsonResponse({
        error:
          "Worker 尚未配置 EA_CRYPTO_SECRET：请执行 npx wrangler secret put EA_CRYPTO_SECRET，填入至少 32 个字符的随机密钥（不要使用占位符）"
      }, 503);
    }

    try {
      switch (url.pathname) {
        case "/api/v2/search":
        case "/api/v2/profile":
          return await handleTracker(request, url);

        case "/api/history":
          return await handleHistory(request, env, ctx);

        case "/api/verify-password":
          return await handleVerifyPassword(request, env);

        case "/api/formula":
          return await handleFormula(request, env);

        case "/api/delete":
          return await handleDelete(request, env, ctx);

        case "/api/backup":
          return await handleBackup(request, env);

        case "/api/refresh":
          return await handleRefresh(request, env);

        case "/api/save":
          return await handleSave(request, env, ctx);

        default:
          return notFound();
      }
    } catch (error) {
      return jsonResponse({
        error: "服务器内部错误",
        detail: errorDetail(error)
      }, 500);
    }
  }
};
