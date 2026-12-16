import { jsonResponse, methodNotAllowed } from "./http.js";

export function adminGate(request, env) {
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

export async function handleVerifyPassword(request, env) {
  if (request.method !== "POST") {
    return methodNotAllowed();
  }

  const denied = adminGate(request, env);

  if (denied) return denied;

  return jsonResponse({ status: "ok" });
}
