import { API_BASE } from "./shared.js";

// ===== 管理员密码（公式编辑 / 删除历史 各自独立） =====

// 密码只由 Worker 校验，且只保存在当前页面内存中。
export async function verifyAdminPassword(password) {
  const res = await fetch(`${API_BASE}/api/verify-password`, {
    method: 'POST',
    headers: { 'X-Admin-Password': password }
  });
  if (res.ok) return;
  if (res.status === 401) throw new Error('管理密码错误');
  if (res.status === 503) throw new Error('Worker 未配置 ADMIN_PASSWORD');
  if (res.status === 429) throw new Error('请求过于频繁，请稍后再试。');
  throw new Error(`密码验证失败 (${res.status})`);
}
