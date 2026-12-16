import { TRACKER_ORIGIN, REFRESH_FETCH_TIMEOUT_MS } from "./config.js";
import { corsHeaders, jsonResponse, methodNotAllowed, errorDetail } from "./http.js";

// BF6 Tracker API 代理。
async function proxyTracker(url, localRelay) {
  if (
    url.pathname !== "/api/v2/search" &&
    url.pathname !== "/api/v2/profile"
  ) {
    return jsonResponse({ error: "Not Found" }, 404);
  }

  const target = new URL(url.pathname.replace(/^\/api/, "") + url.search, TRACKER_ORIGIN);
  if (localRelay && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    const relay = URL.parse(localRelay);
    if (!relay || relay.protocol !== "https:" || relay.username || relay.password) {
      return jsonResponse({ error: "LOCAL_TRACKER_RELAY 需要 HTTPS 地址" }, 500);
    }
    target.host = relay.host;
    target.pathname = url.pathname;
    target.search = "";
    const keys = url.pathname === "/api/v2/search" ? ["name", "limit"] : ["identifier"];
    for (const key of keys) {
      if (url.searchParams.has(key)) target.searchParams.set(key, url.searchParams.get(key));
    }
  }

  try {
    const upstream = await fetch(target.toString(), {
      headers: {
        "Accept": "application/json",
        "User-Agent":
          "Mozilla/5.0 (compatible; BF6-S-Calculator/2.0)"
      }
    });

    if (upstream.headers.get("cf-mitigated") === "challenge") {
      console.warn("[tracker]", target.hostname, "需要浏览器验证");
      return jsonResponse({ error: "查询服务需要浏览器验证，请检查本地转发地址" }, 403);
    }
    if (!upstream.ok) {
      console.warn("[tracker]", target.pathname, "上游返回 HTTP", upstream.status);
    }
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
    console.error("[tracker]", target.hostname, target.pathname, "代理请求失败", error.cause?.code || errorDetail(error));
    return jsonResponse({
      error: "BF6 Tracker 请求失败",
      detail: errorDetail(error)
    }, 502);
  }
}

export async function fetchTrackerJson(path) {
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

export async function handleTracker(request, url, env) {
  if (request.method !== "GET") {
    return methodNotAllowed();
  }

  return proxyTracker(url, env.LOCAL_TRACKER_RELAY);
}
