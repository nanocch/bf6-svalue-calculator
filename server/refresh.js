import { TRACKER_PROFILE_PATH, REFRESH_DEFAULT_MAX_PER_RUN, REFRESH_HARD_MAX_PER_RUN, REFRESH_DEFAULT_MIN_INTERVAL_MINUTES } from "./config.js";
import { jsonResponse, methodNotAllowed, errorDetail } from "./http.js";
import { adminGate } from "./admin.js";
import { eaOpen, eaConfigure, isEncryptedRecordKey } from "./crypto.js";
import { recordVersion, nextRecordTimestamp } from "./records.js";
import { readBackupSnapshot, refreshBackup } from "./backup.js";
import { fetchTrackerJson } from "./tracker.js";
import { computeFormulaScore, readStoredFormula, normalizeFormulaPayload } from "./formula.js";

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

async function refreshOneRecord(kv, record, formula, options) {
  const name = record.key;
  const matchedName = String(record.matchedName || "").trim();

  // 最近一次保存/刷新的时间就是 timestamp。
  const lastRefreshed = Date.parse(String(record.timestamp || ""));

  if (
    !options.force &&
    Number.isFinite(lastRefreshed) &&
    Date.now() - lastRefreshed < options.minIntervalMs
  ) {
    return { key: name, status: "skipped", reason: "recent", matchedName };
  }

  // 记录来自 backup.json 快照，EA ID 是密文，用主密钥解回明文。
  const eaId = await eaOpen(record);

  if (!eaId) {
    return { key: name, status: "skipped", reason: "no-ea-id", matchedName };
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
  // 旧版本留下的字段，已不再使用（时间统一看 timestamp）。
  delete body.statsUpdatedAt;

  const stampedAt = nextRecordTimestamp(record.timestamp);

  // 重算 S 值：等级用这次查到的，没查到就用记录里原来的。
  const scoreValues = {
    ...stats,
    level: Number(stats.level ?? record.level ?? record.rank ?? 0)
  };

  // 数值没变也要写回一次：timestamp 前移后它才会排到队列末尾，
  // 否则它每天都是「最旧的」，会把后面的记录卡住。
  const next = changed.length
    ? {
        ...body,
        ...stats,
        s: computeFormulaScore(
          normalizeFormulaPayload(record.formula) || formula,
          scoreValues
        ),
        timestamp: stampedAt
      }
    : { ...body, timestamp: stampedAt };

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

// 排序用的时间就是记录的保存/最近更新时间。
function recordRefreshStamp(record) {
  const time = Date.parse(String(record.timestamp || ""));

  return Number.isFinite(time) ? time : 0;
}

export async function refreshRecords(env, options = {}) {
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

  const skipReasons = {};

  for (const result of results) {
    if (result.status !== "skipped") continue;

    const reason = result.reason || "unknown";
    skipReasons[reason] = (skipReasons[reason] || 0) + 1;
  }

  const updated = count("updated");
  // 数值没变也会写回一次（顺延 timestamp），所以 updated + unchanged 就是写回条数。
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
  // 否则快照里的 timestamp 还是旧的，下一轮会重复挑中同一批。
  if (written && !options.dryRun) {
    try {
      await refreshBackup(kv);
    } catch (error) {
      console.warn("[refresh] backup.json 重建失败", errorDetail(error));
    }
  }

  return summary;
}

// ?force=1 可跳过最小刷新间隔。
// ?limit=N 本轮条数（默认用 REFRESH_MAX_PER_RUN）；?dry=1 只看差异不写。
export async function handleRefresh(request, env) {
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
