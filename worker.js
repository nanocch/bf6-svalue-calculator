import { corsHeaders, jsonResponse, notFound, errorDetail } from "./server/http.js";
import { RATE_LIMITS, isRateLimited } from "./server/limits.js";
import { handleVerifyPassword } from "./server/admin.js";
import { eaConfigure } from "./server/crypto.js";
import { handleBackup } from "./server/backup.js";
import { handleTracker } from "./server/tracker.js";
import { handleFormula } from "./server/formula.js";
import { refreshRecords, handleRefresh } from "./server/refresh.js";
import { handleHistory, handleDelete, handleSave } from "./server/history.js";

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
          return await handleTracker(request, url, env);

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
