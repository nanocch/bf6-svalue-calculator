import { el } from "./shared.js";
import { historyLoaded, historyLoading, historyLoadAttempted, maybeAutoLoadMore, loadHistory } from "./history.js";

const TAB_QUERY = 'query';
const TAB_HISTORY = 'history';
let activeTab = TAB_QUERY;

// 两个 Tab 的 DOM 一直存在，只是切换显示；切换历史 Tab 时放宽版心，避免宽表格横向滚动。
function applyTab(name, syncHash = true) {
  activeTab = name === TAB_HISTORY ? TAB_HISTORY : TAB_QUERY;
  const showingHistory = activeTab === TAB_HISTORY;

  [['tabBtnQuery', !showingHistory], ['tabBtnHistory', showingHistory]].forEach(([id, selected]) => {
    const btn = el(id);
    btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    btn.tabIndex = selected ? 0 : -1;
  });

  el('panelQuery').hidden = showingHistory;
  el('panelHistory').hidden = !showingHistory;
  document.querySelector('main').classList.toggle('wide', showingHistory);

  if (showingHistory) {
    // 首次进入历史 Tab 自动加载一次；之后只展示现有数据，等用户点「刷新历史」。
    if (!historyLoaded && !historyLoading && !historyLoadAttempted) loadHistory();
    // 补一次加载判断：首屏可能还没填满视口。
    requestAnimationFrame(maybeAutoLoadMore);
  }

  if (syncHash) {
    try {
      window.history.replaceState(null, '', `#${activeTab}`);
    } catch {
      // file:// 打开时浏览器不允许改写 URL，忽略即可，不影响 Tab 切换。
    }
  }
}

export function initTabs() {
  el('tabBtnQuery').addEventListener('click', () => applyTab(TAB_QUERY));
  el('tabBtnHistory').addEventListener('click', () => applyTab(TAB_HISTORY));

  el('tabBtnQuery').parentElement.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next = activeTab === TAB_QUERY ? TAB_HISTORY : TAB_QUERY;
    applyTab(next);
    el(next === TAB_HISTORY ? 'tabBtnHistory' : 'tabBtnQuery').focus();
  });

  window.addEventListener('hashchange', () => {
    applyTab(window.location.hash === '#history' ? TAB_HISTORY : TAB_QUERY, false);
  });

  applyTab(window.location.hash === '#history' ? TAB_HISTORY : TAB_QUERY, false);
}
