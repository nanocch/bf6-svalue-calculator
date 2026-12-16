import { el, API_FORMULA } from "./shared.js";
import { verifyAdminPassword } from "./admin.js";

// 公式解锁后暂存管理密码，仅用于保存全局 S 值公式。
let editPassword = '';

const FORMULA_STORAGE_KEY = 'bf6-s-formula-v1';
export const FORMULA_KEYS = ['kpm', 'kd', 'kills', 'level'];
// 结果区和表格里使用的名称，与公式里的符号分开，避免公式显示成「真人击杀 / 15000」这种长句。
export const FORMULA_LABELS = { kpm: 'KPM', kd: 'K/D', kills: '真人击杀', level: '等级' };
const FORMULA_SYMBOLS = { kpm: 'KPM', kd: 'KD', kills: 'Kill', level: 'Lv' };
const DEFAULT_FORMULA = Object.freeze({
  weights: Object.freeze({ kpm: 50, kd: 40, kills: 5, level: 5 }),
  baselines: Object.freeze({ kpm: 1.1, kd: 1.7, kills: 15000, level: 400 })
});
// 默认值必须与 server/config.js 的 DEFAULT_S_FORMULA 保持一致。

export let formulaSettings = null;
let formulaLocked = true;
// 是否有尚未写入云端的修改；云端公式是全站唯一来源。
let formulaDirty = false;
let formulaSaving = false;

function defaultFormula() {
  return {
    weights: { ...DEFAULT_FORMULA.weights },
    baselines: { ...DEFAULT_FORMULA.baselines }
  };
}

// 存储里的公式可能来自旧版本或被手动改坏，读取时逐项校验并回退到默认值。
function normalizeFormula(raw) {
  const formula = defaultFormula();
  if (!raw || typeof raw !== 'object') return formula;

  const weights = raw.weights && typeof raw.weights === 'object' ? raw.weights : {};
  const baselines = raw.baselines && typeof raw.baselines === 'object' ? raw.baselines : {};

  FORMULA_KEYS.forEach(key => {
    const weight = Number(weights[key]);
    if (weights[key] !== '' && Number.isFinite(weight)) {
      formula.weights[key] = Math.min(100, Math.max(0, weight));
    }

    const baseline = Number(baselines[key]);
    if (baselines[key] !== '' && Number.isFinite(baseline) && baseline > 0) {
      formula.baselines[key] = baseline;
    }
  });

  return formula;
}

function loadFormula() {
  let stored = null;
  try {
    stored = JSON.parse(localStorage.getItem(FORMULA_STORAGE_KEY) || 'null');
  } catch {
    stored = null;
  }
  formulaSettings = normalizeFormula(stored);
}

function saveFormula() {
  try {
    localStorage.setItem(FORMULA_STORAGE_KEY, JSON.stringify(formulaSettings));
  } catch {
    // 隐私模式等禁用 localStorage 的场景下，公式仍在当前页面生效。
  }
}

function setFormulaSaveStatus(message, type = '') {
  const node = el('formulaSaveStatus');
  node.textContent = message || '';
  node.className = `formula-save ${type}`.trim();
}

function applyFormulaSettings(formula) {
  formulaSettings = normalizeFormula(formula);
  saveFormula();
  applyFormulaToInputs();
  updateFormulaUI();
  calc();
}

// 云端公式是所有访客的统一来源；读取失败时才退回本机缓存/默认值。
export async function loadFormulaFromServer() {
  try {
    const res = await fetch(API_FORMULA, { cache: 'no-store' });
    if (!res.ok) throw new Error(`(${res.status})`);

    const data = await res.json();
    if (!data?.formula || typeof data.formula !== 'object') {
      throw new Error('返回数据缺少 formula');
    }
    const remote = normalizeFormula(data.formula);

    // 管理员正在编辑时不覆盖输入框，避免丢掉未保存的修改。
    if (formulaDirty) return;

    applyFormulaSettings(remote);
  } catch (error) {
    console.error('读取云端公式失败', error);
    setFormulaSaveStatus('未能从云端同步公式，当前使用本机缓存或默认值；保存前请确认 Worker 已部署新版本。', 'error');
  }
}

async function saveFormulaToServer() {
  if (!editPassword) {
    setFormulaSaveStatus('请先解锁公式编辑，再保存公式。', 'error');
    return;
  }

  readFormulaInputs();
  const formula = {
    weights: { ...formulaSettings.weights },
    baselines: { ...formulaSettings.baselines }
  };

  formulaSaving = true;
  updateFormulaUI();
  setFormulaSaveStatus('正在保存公式...', 'loading');

  try {
    const res = await fetch(API_FORMULA, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Password': editPassword
      },
      body: JSON.stringify({ formula })
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      if (res.status === 401) throw new Error('管理密码错误或已失效，请重新解锁');
      if (res.status === 503) throw new Error('Worker 未配置 ADMIN_PASSWORD');
      if (res.status === 429) throw new Error('请求过于频繁，请稍后再试');
      throw new Error(data.error || `保存失败 (${res.status})`);
    }

    formulaDirty = false;
    applyFormulaSettings(data.formula || formula);
    setFormulaSaveStatus('公式已保存，所有访客刷新页面后生效。', 'success');
  } catch (error) {
    setFormulaSaveStatus(`公式保存失败：${error.message}`, 'error');
  } finally {
    formulaSaving = false;
    updateFormulaUI();
  }
}

export function formulaIsCustom() {
  return FORMULA_KEYS.some(key =>
    Math.abs(formulaSettings.weights[key] - DEFAULT_FORMULA.weights[key]) > 1e-9 ||
    Math.abs(formulaSettings.baselines[key] - DEFAULT_FORMULA.baselines[key]) > 1e-9
  );
}

// 公式里的数字最多保留 4 位小数，并去掉末尾多余的 0。
function formatFormulaNumber(value, digits = 4) {
  return String(Number(value.toFixed(digits)));
}

export function formatPercent(value) {
  return `${formatFormulaNumber(value, 2)}%`;
}

function formulaText() {
  return FORMULA_KEYS
    .map(key => {
      const coefficient = formulaSettings.weights[key] / 100;
      return `${formatFormulaNumber(coefficient)} × ${FORMULA_SYMBOLS[key]} / ${formatFormulaNumber(formulaSettings.baselines[key])}`;
    })
    .reduce((text, term, index) => text + (index ? ' + ' : 'S = ') + term, '');
}

function updateFormulaUI() {
  const editorOpen = !el('formulaEditor').hidden;
  el('formulaText').textContent = formulaText();
  el('formulaToggle').textContent = editorOpen ? '收起公式设置' : '自定义公式';
  el('formulaToggle').title = formulaLocked ? '需先解锁公式编辑' : '';

  const custom = formulaIsCustom();
  const state = el('formulaState');
  let stateText = custom ? '已自定义公式' : '默认公式';
  if (formulaDirty) stateText += ' · 有未保存修改';
  if (formulaLocked) stateText += ' · 修改已锁定';
  state.textContent = stateText;
  state.className = custom ? 'formula-state custom' : 'formula-state';

  const saveBtn = el('saveFormula');
  saveBtn.disabled = formulaLocked || formulaSaving || !formulaDirty;
  saveBtn.textContent = formulaSaving ? '保存中...' : '保存公式';

  FORMULA_KEYS.forEach(key => {
    const percent = formatPercent(formulaSettings.weights[key]);
    el(`chip-${key}`).textContent = `${FORMULA_LABELS[key]} ${percent}`;
    el(`lbl-${key}`).textContent = `${FORMULA_LABELS[key]} 贡献（${percent}）`;
  });

  const sum = FORMULA_KEYS.reduce((total, key) => total + formulaSettings.weights[key], 0);
  const sumEl = el('weightSum');
  const balanced = Math.abs(sum - 100) < 1e-9;
  sumEl.textContent = `权重合计 ${formatPercent(sum)}${balanced ? '' : '（不等于 100%，S 值会整体放大或缩小）'}`;
  sumEl.className = balanced ? 'formula-sum' : 'formula-sum warn';
}

function applyFormulaToInputs() {
  FORMULA_KEYS.forEach(key => {
    el(`w-${key}`).value = String(formulaSettings.weights[key]);
    el(`b-${key}`).value = String(formulaSettings.baselines[key]);
  });
}

function clampWeight(value, fallback) {
  const weight = Number(value);
  if (value === '' || !Number.isFinite(weight)) return fallback;
  return Math.min(100, Math.max(0, weight));
}

function clampBaseline(value, fallback) {
  const baseline = Number(value);
  if (value === '' || !Number.isFinite(baseline) || baseline <= 0) return fallback;
  return baseline;
}

function readFormulaInputs() {
  FORMULA_KEYS.forEach(key => {
    formulaSettings.weights[key] = clampWeight(el(`w-${key}`).value, DEFAULT_FORMULA.weights[key]);
    formulaSettings.baselines[key] = clampBaseline(el(`b-${key}`).value, DEFAULT_FORMULA.baselines[key]);
  });
}

function syncFormula() {
  readFormulaInputs();
  formulaDirty = true;
  setFormulaSaveStatus('');
  updateFormulaUI();
  calc();
}

function normalizeWeights() {
  readFormulaInputs();
  const sum = FORMULA_KEYS.reduce((total, key) => total + formulaSettings.weights[key], 0);

  if (sum <= 0) {
    // 全为 0 时等分，避免缩放后仍然是 0。
    FORMULA_KEYS.forEach(key => { formulaSettings.weights[key] = 25; });
  } else {
    FORMULA_KEYS.forEach(key => {
      formulaSettings.weights[key] = Math.round((formulaSettings.weights[key] / sum) * 10000) / 100;
    });
    // 两位小数缩放后可能差 0.01，补到第一项，保证合计正好 100%。
    const scaledSum = FORMULA_KEYS.reduce((total, key) => total + formulaSettings.weights[key], 0);
    const diff = Math.round((100 - scaledSum) * 100) / 100;
    const first = FORMULA_KEYS[0];
    formulaSettings.weights[first] = Math.min(100, Math.max(0, Math.round((formulaSettings.weights[first] + diff) * 100) / 100));
  }

  formulaDirty = true;
  setFormulaSaveStatus('');
  applyFormulaToInputs();
  updateFormulaUI();
  calc();
}

function resetFormula() {
  formulaSettings = defaultFormula();
  formulaDirty = true;
  setFormulaSaveStatus('');
  applyFormulaToInputs();
  updateFormulaUI();
  calc();
}

function setFormulaLocked(locked) {
  formulaLocked = locked;
  FORMULA_KEYS.forEach(key => {
    el(`w-${key}`).disabled = locked;
    el(`b-${key}`).disabled = locked;
  });
  el('normalizeWeights').disabled = locked;
  el('resetFormula').disabled = locked;
  if (locked) editPassword = '';
  el('unlockBtn').hidden = !locked;
  el('lockBtn').hidden = locked;
  el('adminPassword').disabled = !locked;
  el('lockState').textContent = locked ? '公式已锁定' : '已解锁：可修改 S 值公式';
  el('lockState').style.color = locked ? 'var(--muted)' : 'var(--green)';
  updateFormulaUI();
}

export function initFormula() {
  loadFormula();
  applyFormulaToInputs();
  updateFormulaUI();

  const editor = el('formulaEditor');
  const toggle = el('formulaToggle');
  toggle.addEventListener('click', () => {
    editor.hidden = !editor.hidden;
    toggle.setAttribute('aria-expanded', editor.hidden ? 'false' : 'true');
    updateFormulaUI();
  });

  FORMULA_KEYS.forEach(key => {
    [`w-${key}`, `b-${key}`].forEach(id => {
      el(id).addEventListener('input', syncFormula);
      // 失焦时先读回并限制越界/无效输入，再写回输入框，避免显示值与实际计算值不一致。
      el(id).addEventListener('change', () => {
        readFormulaInputs();
        applyFormulaToInputs();
        syncFormula();
      });
    });
  });

  el('normalizeWeights').addEventListener('click', normalizeWeights);
  el('resetFormula').addEventListener('click', resetFormula);
  el('saveFormula').addEventListener('click', saveFormulaToServer);
  setFormulaLocked(true);
}

export function val(id) {
  const n = Number(el(id).value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function calc() {
  const values = {};
  FORMULA_KEYS.forEach(key => { values[key] = val(key); });
  const parts = FORMULA_KEYS.map(key =>
    (formulaSettings.weights[key] / 100) * values[key] / formulaSettings.baselines[key]
  );
  const total = parts.reduce((a, b) => a + b, 0);
  el('score').textContent = total.toFixed(4);
  FORMULA_KEYS.forEach((key, i) => el(`c-${key}`).textContent = parts[i].toFixed(5));
  return total;
}

function showUnlockError(message) {
  el('lockState').textContent = message;
  el('lockState').style.color = 'var(--red)';
}

el('unlockBtn').addEventListener('click', async () => {
  const password = el('adminPassword').value;
  if (!password) { showUnlockError('请输入管理密码'); return; }
  const btn = el('unlockBtn');
  btn.disabled = true;
  btn.textContent = '验证中...';
  try {
    await verifyAdminPassword(password);
    editPassword = password;
    setFormulaLocked(false);
    el('adminPassword').value = '';
  } catch (e) {
    showUnlockError(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '解锁编辑';
  }
});

el('lockBtn').addEventListener('click', () => {
  setFormulaLocked(true);
});
