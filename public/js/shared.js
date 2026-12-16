
const ACTION_COOLDOWN_MS = {
  refreshHistory: 3000,
  save: 3000,
  delete: 1500,
  search: 800
};
export const actionCooldowns = new Map();

export const el = id => document.getElementById(id);
const statusEl = el('status');
export const historyStatusEl = el('historyStatus');

export const API_BASE = '';
export const API_SEARCH = `${API_BASE}/api/v2/search`;
export const API_PROFILE = `${API_BASE}/api/v2/profile`;
export const API_FORMULA = `${API_BASE}/api/formula`;

export function setStatus(msg, type) {
  statusEl.textContent = msg || '';
  statusEl.className = type || '';
}

// 历史记录 Tab 在另一个面板里，删除/刷新的提示不能写进 01 区域的 #status。
export function setHistoryStatus(msg, type) {
  historyStatusEl.textContent = msg || '';
  historyStatusEl.className = type || '';
}

// 客户端限流：同一个动作在冷却期内只允许触发一次，返回 false 表示这次触发被丢弃。
export function takeActionSlot(name) {
  const cooldown = ACTION_COOLDOWN_MS[name] || 0;
  if (!cooldown) return true;

  const now = Date.now();
  if (now < (actionCooldowns.get(name) || 0)) return false;

  actionCooldowns.set(name, now + cooldown);
  return true;
}

// Worker 触发限流时统一提示，不用把 429 暴露给用户。
export function requestErrorMessage(status, action) {
  return status === 429 ? '请求过于频繁，请稍后再试。' : `${action} (${status})`;
}
