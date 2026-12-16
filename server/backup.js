import { BACKUP_KEY, BACKUP_VERSION, BACKUP_WRITE_ATTEMPTS, BACKUP_RETRY_DELAY_MS, KV_BULK_READ_LIMIT } from "./config.js";
import { jsonResponse, methodNotAllowed, errorDetail } from "./http.js";
import { adminGate } from "./admin.js";
import { eaSealRecord, eaConfigured } from "./crypto.js";
import { sanitizeRecord, listRecordEntries, getMany, ensureLegacyMigrated, recordTime, recordVersion, recordNeedsReload } from "./records.js";

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// 读取快照；缺失、损坏或版本不符时返回 null，由调用方回退到全量读取并重建。
export async function readBackupSnapshot(kv) {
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

  records.sort((a, b) => recordTime(b) - recordTime(a));

  return {
    version: BACKUP_VERSION,
    updatedAt: new Date().toISOString(),
    count: records.length,
    records
  };
}

export async function refreshBackup(kv, options = {}) {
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
export async function queueBackupRefresh(env, ctx) {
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

// 手动重建 backup.json：管理员触发，用于部署后初始化或外部改动数据后校准。
// 默认走增量（只读版本变了的记录）；带 ?full=1 时强制全量重读。
export async function handleBackup(request, env) {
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
