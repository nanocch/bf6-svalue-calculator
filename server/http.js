export function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Password",
    "Access-Control-Max-Age": "86400",
  };
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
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

export function methodNotAllowed() {
  return jsonResponse({ error: "Method Not Allowed" }, 405);
}

export function notFound() {
  return jsonResponse({ error: "Not Found" }, 404);
}

export function isPlainObject(value) {
  return Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value);
}

export function errorDetail(error) {
  return String(error?.message || error);
}

export async function readJsonBody(request, maxBytes) {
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
