// 按 IP + 路径做固定窗口限流。
// 优先使用 Cloudflare Rate Limiting 绑定（RATE_LIMITER，跨实例生效）；未配置时退回单 isolate 内存计数，
// 只能挡住同一实例上的突发请求，不是严格防线。要真正防滥用请在 Cloudflare 侧再加 WAF Rate Limiting 规则。
export const RATE_LIMITS = {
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

export async function isRateLimited(request, env, path) {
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
