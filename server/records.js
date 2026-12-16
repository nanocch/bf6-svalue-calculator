import { RECORD_PREFIX, EA_RECORD_PREFIX, EA_LEGACY_HASHED_PREFIX, LEGACY_RECORD_PREFIX, LEGACY_HISTORY_KEY, KV_BULK_READ_LIMIT } from "./config.js";
import { EA_CRYPTO_VERSION, eaOpen, eaRecordKey, eaSealRecord, isEncryptedRecordKey } from "./crypto.js";

// ===== 记录规范化 =====

// 兼容旧记录的 name 字段，并把旧字段 identifier 迁移为 eaId。
export function sanitizeRecord(record) {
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
export async function listRecordEntries(kv) {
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
export async function getMany(kv, keys) {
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

export function ensureLegacyMigrated(kv) {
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

export function recordTime(record) {
  const time = Date.parse(record?.timestamp || "");
  return Number.isFinite(time) ? time : 0;
}

// 记录版本 = 保存时间戳（定时刷新会把它更新成刷新时间）。
// 写入时放进 KV metadata，list 时随 key 一起返回，
// 重建快照就只需要重读「版本变了」的记录，不必每次读全表。
export function recordVersion(record) {
  return String(record?.timestamp || "");
}

// 同一记录在同一毫秒内被重复保存时把时间戳顺延 1ms：
// 版本一定变化，重建快照才会发现这次更新。
export function nextRecordTimestamp(previous) {
  const now = Date.now();
  const prev = Date.parse(previous || "");
  const next =
    Number.isFinite(prev) && prev >= now ? prev + 1 : now;

  return new Date(next).toISOString();
}

// 快照里已有这条记录，且版本与 list 返回的 metadata 一致时可以直接复用。
// metadata 缺失（旧记录）视为需要重读，读完顺手补写一次。
export function recordNeedsReload(known, entry) {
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
export async function listRecords(kv) {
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
export async function deleteRecords(kv, items) {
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
