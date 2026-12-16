import { MAX_FORMULA_BODY_BYTES, DEFAULT_S_FORMULA, FORMULA_KEY, FORMULA_KEYS } from "./config.js";
import { jsonResponse, methodNotAllowed, isPlainObject, errorDetail, readJsonBody } from "./http.js";
import { adminGate } from "./admin.js";

// 与 public/js/formula.js 的 calc() 同一个公式：Σ 权重% × 数值 / 基准值。
export function computeFormulaScore(formula, values) {
  let total = 0;

  for (const key of FORMULA_KEYS) {
    const raw = Number(values[key]);
    const value = Number.isFinite(raw) && raw > 0 ? raw : 0;
    total += (formula.weights[key] / 100) * value / formula.baselines[key];
  }

  return Number(total.toFixed(4));
}

export async function readStoredFormula(kv) {
  try {
    const stored = await kv.get(FORMULA_KEY, "json");

    return normalizeFormulaPayload(stored) || defaultFormulaPayload();
  } catch {
    // 公式读取失败不阻塞刷新：用默认公式，至少把数值更新掉。
    return defaultFormulaPayload();
  }
}

function defaultFormulaPayload() {
  return {
    weights: { ...DEFAULT_S_FORMULA.weights },
    baselines: { ...DEFAULT_S_FORMULA.baselines }
  };
}

// 读取和写入共用同一套校验：四项齐全、权重 0–100、基准值 (0, 1e9]。
export function normalizeFormulaPayload(value) {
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

export async function handleFormula(request, env) {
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
