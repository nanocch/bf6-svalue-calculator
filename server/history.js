import { EA_RECORD_PREFIX, MAX_SAVE_BODY_BYTES, MAX_DELETE_BODY_BYTES, MAX_DELETE_IDS } from "./config.js";
import { jsonResponse, methodNotAllowed, isPlainObject, errorDetail, readJsonBody } from "./http.js";
import { adminGate } from "./admin.js";
import { eaRecordKey, eaLegacyRecordKey, eaSealRecord } from "./crypto.js";
import { sanitizeRecord, ensureLegacyMigrated, recordVersion, nextRecordTimestamp, listRecords, deleteRecords } from "./records.js";
import { readBackupSnapshot, refreshBackup, queueBackupRefresh } from "./backup.js";

export async function handleHistory(request, env, ctx) {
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

export async function handleDelete(request, env, ctx) {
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

export async function handleSave(request, env, ctx) {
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

    // 刷新名单按记录里的 timestamp 排，不依赖 metadata。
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
