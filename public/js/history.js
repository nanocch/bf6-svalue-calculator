import { actionCooldowns, el, historyStatusEl, API_BASE, setStatus, setHistoryStatus, takeActionSlot, requestErrorMessage } from "./shared.js";
import { verifyAdminPassword } from "./admin.js";

let historyPassword = '';
let historyUnlocked = false;

let historyRecords = [];
let selectedRecordIds = new Set();
const deletedRecordIds = new Set();
export let historyLoaded = false;
export let historyLoading = false;
let historyLoadFailed = false;
// 只自动加载一次：失败后要由用户点「查询历史」重试，避免每次切 Tab 都请求。
export let historyLoadAttempted = false;
export const sessionSavedRecords = new Map();
// 当前筛选 + 排序后的记录，以及已经渲染到表格里的条数（前端滚动分页）。
let historyView = [];
let historyRendered = 0;
let historySearchQuery = '';
let historySearchTimer = null;
let historyScrollScheduled = false;
const HISTORY_PAGE_SIZE = 50;
// 分批删除，避免请求体超过服务端大小限制。
const DELETE_BATCH_SIZE = 100;

let sortSDescending = true;
let sortTimeDescending = true;
let historySortKey = 's';

let historyRenderToken = 0;
// 刷新按钮的代次：慢请求回来时不能覆盖后一次请求的按钮状态。
let refreshButtonEpoch = 0;
// 追加渲染串行化，避免滚动和“加载更多”同时触发时重复插入同一批记录。
let historyAppendChain = Promise.resolve();

function setHistoryLoadButton(busy = false) {
  const btn = el('refreshHistoryBtn');
  if (!btn) return;
  if (busy) btn.textContent = historyLoaded ? '刷新中...' : '查询中...';
  else btn.textContent = historyLoaded ? '↻ 刷新历史' : '查询历史';
}

function updateHistorySelectionUI() {
  const viewIds = historyView.map(row => row.recordId).filter(Boolean);
  const selectedInView = viewIds.filter(id =>
    selectedRecordIds.has(id)
  ).length;
  const selectAll = el('selectAllHistory');

  if (selectAll) {
    selectAll.checked =
      viewIds.length > 0 && selectedInView === viewIds.length;
    selectAll.indeterminate =
      selectedInView > 0 && selectedInView < viewIds.length;
    selectAll.disabled = viewIds.length === 0;
  }

  const btn = el('deleteSelectedBtn');

  if (btn) {
    btn.disabled = selectedRecordIds.size === 0;
    btn.textContent = `删除选中 (${selectedRecordIds.size})`;
  }
}

// 全选/清除只改内存状态，再同步已渲染行的勾选框，避免整表重建导致回到第一页。
function syncRowCheckboxes() {
  document.querySelectorAll('#historyTable tbody input.history-check').forEach(checkbox => {
    const recordId = checkbox.dataset.recordId;
    if (recordId) checkbox.checked = selectedRecordIds.has(recordId);
  });
}

export function updateHistoryCounts() {
  if (!historyLoaded) {
    el('tabHistoryCount').textContent = historyLoading ? '…' : '–';
    el('historyCount').textContent = historyLoading
      ? '加载中...'
      : historyLoadFailed ? '加载失败' : '尚未加载';
    return;
  }

  const total = historyRecords.length;
  el('tabHistoryCount').textContent = total;
  el('historyCount').textContent = historySearchQuery.trim()
    ? `匹配 ${historyView.length} 条 / 共 ${total} 条`
    : `共 ${total} 条记录`;
}

function updateHistoryMoreUI() {
  const remaining = historyView.length - historyRendered;
  el('historyMore').hidden = remaining <= 0;
  el('historyRenderedCount').textContent = remaining > 0
    ? `已显示 ${historyRendered} / ${historyView.length} 条`
    : '';
  el('loadMoreHistoryBtn').disabled = remaining <= 0;
}

function matchesHistoryQuery(record, query) {
  return [record.groupName, record.matchedName || record.name]
    .some(value => String(value || '').toLowerCase().includes(query));
}

function scoreTier(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const score = Number(value);
  if (!Number.isFinite(score)) return null;
  if (score <= 0.5) return { key: 'potato', label: '🌱 薯薯' };
  if (score <= 1) return { key: 'fries', label: '🍟 薯条' };
  if (score <= 1.5) return { key: 'pro', label: '💎 Pro' };
  return { key: 'top', label: '👑 大Pro' };
}

function createHistoryRow(row) {
  const tr = document.createElement('tr');

  const selectTd = document.createElement('td');
  selectTd.className = 'col-select';
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.className = 'history-check';

  if (row.recordId) {
    checkbox.dataset.recordId = row.recordId;
    checkbox.checked = selectedRecordIds.has(row.recordId);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedRecordIds.add(row.recordId);
      else selectedRecordIds.delete(row.recordId);
      updateHistorySelectionUI();
    });
  } else {
    checkbox.disabled = true;
    checkbox.title = '该记录没有 recordId，无法删除';
  }

  selectTd.appendChild(checkbox);
  tr.appendChild(selectTd);

  // 第二列表头是「EA ID」，展示的仍是玩家名称（matchedName）；
  // 数值 EA ID 已加密存储，不再在表格里展示。
  const values = [
    row.groupName || '',
    row.matchedName || row.name || '未知',
    row.s ?? '',
    row.platform || '',
    row.kpm ?? '',
    row.kd ?? '',
    row.kills ?? '',
    row.level ?? '',
    row.timestamp ? new Date(row.timestamp).toLocaleString() : ''
  ];

  values.forEach((value, index) => {
    const td = document.createElement('td');

    if (index === 0 || index === 1) {
      td.className = index === 0 ? 'col-group' : 'col-ea';
      const inner = document.createElement('div');
      inner.className = 'cell-scroll';
      inner.textContent = String(value);
      inner.title = String(value);
      td.appendChild(inner);
    } else if (index === 2) {
      const pill = document.createElement('span');
      pill.className = 's-pill';
      pill.textContent = String(value);
      const tier = scoreTier(value);
      if (tier) {
        pill.dataset.tier = tier.key;
        const tooltip = document.createElement('span');
        tooltip.className = 's-tooltip';
        tooltip.textContent = tier.label;
        pill.tabIndex = 0;
        pill.appendChild(tooltip);
      }
      td.appendChild(pill);
    } else {
      td.textContent = String(value);
    }

    tr.appendChild(td);
  });

  return tr;
}

function createEmptyHistoryRow(message = '暂无记录') {
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.colSpan = 10;
  td.textContent = message;
  td.style.textAlign = 'center';
  td.style.color = 'var(--muted)';
  tr.appendChild(td);
  return tr;
}

export async function renderHistory() {
  const token = ++historyRenderToken;
  const tbody = document.querySelector('#historyTable tbody');
  const query = historySearchQuery.trim().toLowerCase();

  // 未加载时不要把空数组渲染成“暂无记录”，否则会被误读成云端没有记录。
  if (!historyLoaded) {
    const message = historyLoading
      ? '正在加载历史记录...'
      : historyLoadFailed
        ? '历史记录加载失败，点击「查询历史」重试'
        : '尚未加载历史记录，切换到本页会自动加载';
    historyView = [];
    historyRendered = 0;
    updateHistoryCounts();
    updateHistorySelectionUI();
    tbody.replaceChildren(createEmptyHistoryRow(message));
    updateHistoryMoreUI();
    return;
  }

  let records = historyRecords;

  if (query) {
    records = historyRecords.filter(row => matchesHistoryQuery(row, query));
  }

  const sorted = [...records].sort((a, b) => {
    if (historySortKey === 'time') {
      const diff = new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime();
      return sortTimeDescending ? -diff : diff;
    }
    const diff = Number(a.s || 0) - Number(b.s || 0);
    return sortSDescending ? -diff : diff;
  });

  historyView = sorted;
  historyRendered = 0;
  updateHistoryCounts();
  updateHistorySelectionUI();

  if (!sorted.length) {
    tbody.replaceChildren(createEmptyHistoryRow(query ? '没有匹配的记录' : '暂无记录'));
    updateHistoryMoreUI();
    return;
  }

  tbody.replaceChildren();
  await appendHistoryRows(HISTORY_PAGE_SIZE, token);
}

async function appendHistoryRowsNow(count, token) {
  if (token !== historyRenderToken) return;

  const start = historyRendered;
  const end = Math.min(start + count, historyView.length);
  if (start >= end) return;

  const slice = historyView.slice(start, end);

  if (token !== historyRenderToken) return;

  const tbody = document.querySelector('#historyTable tbody');
  tbody.append(...slice.map(row => createHistoryRow(row)));
  historyRendered = end;

  updateHistoryMoreUI();
  updateHistorySelectionUI();
  // 首屏或追加后视口仍未填满时继续加载。
  requestAnimationFrame(maybeAutoLoadMore);
}

function appendHistoryRows(count = HISTORY_PAGE_SIZE, token = historyRenderToken) {
  const run = historyAppendChain.then(
    () => appendHistoryRowsNow(count, token),
    () => appendHistoryRowsNow(count, token)
  );
  historyAppendChain = run.catch(() => {});
  return run;
}

export function maybeAutoLoadMore() {
  if (el('panelHistory').hidden) return;

  const more = el('historyMore');
  if (!more || more.hidden) return;
  if (historyRendered >= historyView.length) return;

  const rect = more.getBoundingClientRect();
  if (rect.top <= window.innerHeight + 400) appendHistoryRows();
}

export function upsertHistoryRecord(record) {
  if (!record) return;
  if (record.recordId) {
    deletedRecordIds.delete(record.recordId);
  }
  const index = historyRecords.findIndex(item =>
    item.recordId && item.recordId === record.recordId
  );
  if (index >= 0) historyRecords[index] = record;
  else historyRecords.push(record);
}

// KV 列表有最终一致性：保存后马上刷新，可能还看不到刚写入的记录。
// 用本页保存时服务端返回的记录补齐，避免刚保存的条目“消失”。
function mergeSessionSavedRecords(records) {
  const merged = records.slice();

  for (const saved of sessionSavedRecords.values()) {
    if (!saved?.recordId || deletedRecordIds.has(saved.recordId)) continue;

    const index = merged.findIndex(row => row.recordId === saved.recordId);

    if (index < 0) {
      merged.push(saved);
    } else if (
      new Date(saved.timestamp || 0).getTime() >
      new Date(merged[index].timestamp || 0).getTime()
    ) {
      merged[index] = saved;
    }
  }

  return merged;
}

export async function loadHistory() {
  if (historyLoading) return;

  historyLoadAttempted = true;
  historyLoading = true;
  historyLoadFailed = false;

  const refreshBtn = el('refreshHistoryBtn');
  const buttonEpoch = ++refreshButtonEpoch;
  refreshBtn.disabled = true;
  setHistoryLoadButton(true);

  // 首次加载时把占位改成「正在加载」；手动刷新时保留当前表格。
  if (!historyLoaded) renderHistory();

  try {
    const res = await fetch(`${API_BASE}/api/history`, { cache: 'no-store' });
    if (!res.ok) throw new Error(requestErrorMessage(res.status, '历史记录请求失败'));
    const data = await res.json();
    historyRecords = Array.isArray(data) ? data : [];
    historyRecords = historyRecords.filter(
      row => !deletedRecordIds.has(row.recordId)
    );
    historyRecords = mergeSessionSavedRecords(historyRecords);
    historyLoaded = true;
    historyLoadFailed = false;
    if (historyStatusEl.className === 'error') setHistoryStatus('', '');

    // 记录可能在别处被删除，清理已不存在的选中项。
    const availableIds = new Set(
      historyRecords.map(row => row.recordId).filter(Boolean)
    );
    for (const id of [...selectedRecordIds]) {
      if (!availableIds.has(id)) selectedRecordIds.delete(id);
    }

    await renderHistory();
  } catch (e) {
    console.error('读取历史失败', e);
    const message = '历史记录读取失败：' + e.message;
    setHistoryStatus(message, 'error');
    historyLoadFailed = true;
    // 请求期间切回查询 Tab 时，错误提示不能只写进隐藏的历史面板。
    if (el('panelHistory').hidden) setStatus(message, 'error');
  } finally {
    historyLoading = false;
    // 失败后刷新占位和计数（成功时 try 里已经渲染过）。
    if (!historyLoaded) renderHistory();
    if (buttonEpoch === refreshButtonEpoch) setHistoryLoadButton(false);
    // 冷却结束前保持禁用，避免刷新刚完成就再次连点。
    const wait = Math.max(0, (actionCooldowns.get('refreshHistory') || 0) - Date.now());
    const enable = () => {
      if (buttonEpoch === refreshButtonEpoch) refreshBtn.disabled = false;
    };
    if (wait > 0) setTimeout(enable, wait);
    else enable();
  }
}

async function deleteSelectedRecords() {
  const ids = [...selectedRecordIds];
  if (!ids.length) return;

  if (!historyUnlocked || !historyPassword) {
    setHistoryStatus('删除记录需要先解锁：请在上方输入管理密码并点击「解锁删除」。', 'error');
    el('historyPassword').focus();
    return;
  }

  if (!confirm(`确定删除选中的 ${ids.length} 条记录？此操作不可恢复。`)) return;
  if (!takeActionSlot('delete')) {
    setHistoryStatus('操作太频繁，请稍后再试。', 'error');
    return;
  }

  const btn = el('deleteSelectedBtn');
  btn.disabled = true;

  try {
    // 历史接口会返回记录在 KV 里的 key（密文 key，不是解密密钥）：
    // 带上 key 后服务端可以直接删除，不必再 list 全部记录。
    const recordById = new Map(historyRecords.map(row => [row.recordId, row]));
    const items = ids.map(recordId => {
      const record = recordById.get(recordId);
      return record?.key ? { recordId, key: record.key } : { recordId };
    });

    const removed = new Set();
    let failure = null;

    for (let i = 0; i < items.length; i += DELETE_BATCH_SIZE) {
      const chunk = items.slice(i, i + DELETE_BATCH_SIZE);

      try {
        const res = await fetch(`${API_BASE}/api/delete`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Admin-Password': historyPassword
          },
          body: JSON.stringify({ records: chunk })
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || `删除失败 (${res.status})`);
        chunk.forEach(item => removed.add(item.recordId));
      } catch (error) {
        failure = error;
        break;
      }
    }

    if (removed.size) {
      historyRecords = historyRecords.filter(row => !removed.has(row.recordId));
      removed.forEach(id => {
        selectedRecordIds.delete(id);
        deletedRecordIds.add(id);
      });
      await renderHistory();
    }

    if (failure) {
      setHistoryStatus(
        `已删除 ${removed.size} 条，剩余 ${ids.length - removed.size} 条失败：${failure.message}`,
        'error'
      );
    } else {
      setHistoryStatus(`已删除 ${removed.size} 条记录`, 'success');
    }
  } catch (e) {
    setHistoryStatus('删除失败：' + e.message, 'error');
  } finally {
    updateHistorySelectionUI();
  }
}

// 历史记录 Tab：只解锁删除按钮，和 03 区域的公式编辑解锁互相独立。
function setHistoryLocked(locked) {
  historyUnlocked = !locked;
  if (locked) historyPassword = '';
  el('unlockHistoryBtn').hidden = !locked;
  el('lockHistoryBtn').hidden = locked;
  el('historyPassword').disabled = !locked;
  el('historyLockState').textContent = locked ? '已锁定：可查看历史，不能删除' : '已解锁：可删除选中的记录';
  el('historyLockState').style.color = locked ? 'var(--muted)' : 'var(--green)';
}

el('unlockHistoryBtn').addEventListener('click', async () => {
  const password = el('historyPassword').value;
  if (!password) { setHistoryStatus('请输入管理密码', 'error'); return; }
  const btn = el('unlockHistoryBtn');
  btn.disabled = true;
  btn.textContent = '验证中...';
  try {
    await verifyAdminPassword(password);
    historyPassword = password;
    setHistoryLocked(false);
    el('historyPassword').value = '';
    setHistoryStatus('删除已解锁', 'success');
  } catch (e) {
    setHistoryStatus(e.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '解锁删除';
  }
});

el('lockHistoryBtn').addEventListener('click', () => {
  setHistoryLocked(true);
  setHistoryStatus('已重新锁定删除', 'success');
});

el('sortSBtn').addEventListener('click', () => {
  if (historySortKey !== 's') { historySortKey = 's'; sortSDescending = true; }
  else sortSDescending = !sortSDescending;
  el('sortSBtn').textContent = sortSDescending ? 'S 值排序：降序 ↓' : 'S 值排序：升序 ↑';
  renderHistory();
});

el('sortTimeBtn').addEventListener('click', () => {
  if (historySortKey !== 'time') { historySortKey = 'time'; sortTimeDescending = true; }
  else sortTimeDescending = !sortTimeDescending;
  el('sortTimeBtn').textContent = sortTimeDescending ? '保存时间：最新优先 ↓' : '保存时间：最早优先 ↑';
  renderHistory();
});

// 手动刷新历史记录：首次切 Tab 已自动加载，之后只有这里会再次请求；3 秒冷却。
el('refreshHistoryBtn').addEventListener('click', () => {
  if (!takeActionSlot('refreshHistory')) return;
  loadHistory();
});

// 历史记录搜索：本地过滤群内名称与玩家名；数值 EA ID 已加密存储，不支持搜索。
function applyHistorySearch(value) {
  historySearchQuery = value;
  el('clearHistorySearch').hidden = !value.trim();
  // 搜索改变了可见集合，清空选择，避免误删当前看不到的记录。
  selectedRecordIds.clear();
  renderHistory();
}

el('historySearch').addEventListener('input', event => {
  const value = event.target.value;
  clearTimeout(historySearchTimer);
  historySearchTimer = setTimeout(() => applyHistorySearch(value), 220);
});

el('historySearch').addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  clearTimeout(historySearchTimer);
  applyHistorySearch(event.target.value);
});

el('clearHistorySearch').addEventListener('click', () => {
  el('historySearch').value = '';
  clearTimeout(historySearchTimer);
  applyHistorySearch('');
  el('historySearch').focus();
});

// 滚动分页：滚到接近底部时追加下一页；“加载更多”按钮用于手动加载。
function onHistoryScroll() {
  if (historyScrollScheduled) return;
  historyScrollScheduled = true;
  requestAnimationFrame(() => {
    historyScrollScheduled = false;
    maybeAutoLoadMore();
  });
}

window.addEventListener('scroll', onHistoryScroll, { passive: true });
el('loadMoreHistoryBtn').addEventListener('click', () => appendHistoryRows());

// 历史记录多选与删除（全选只作用于当前筛选结果，而不是内存里的全部记录）
el('selectAllHistory').addEventListener('change', event => {
  const ids = historyView
    .map(row => row.recordId)
    .filter(Boolean);

  if (event.target.checked) {
    ids.forEach(id => selectedRecordIds.add(id));
  } else {
    ids.forEach(id => selectedRecordIds.delete(id));
  }

  syncRowCheckboxes();
  updateHistorySelectionUI();
});

el('deleteSelectedBtn').addEventListener('click', deleteSelectedRecords);
