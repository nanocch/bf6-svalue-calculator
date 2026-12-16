import { el, API_SEARCH, API_PROFILE, setStatus, takeActionSlot, requestErrorMessage } from "./shared.js";
import { calc } from "./formula.js";

export let profileDataReady = false;
export let currentSearchMeta = {};

const matchesEl = el('matches');

export let currentIdentifier = null;
export let currentName = '';

function clearMatches() {
  matchesEl.innerHTML = '';
  matchesEl.style.display = 'none';
}

function fillFromProfile(profile, rank, identifier, name) {
  const overview = profile?.stats?.all?.overview || {};
  const warfareOverview = profile?.stats?.warfare?.overview || {};
  const skillComponents = profile?.skillScopes?.warfare?.skillComponents || {};
  const rawKpm = skillComponents.humanKillsPerMinute ?? overview.killsPerMinute;
  const rawKd = skillComponents.humanKillDeath ?? overview.killDeath;
  // 击杀数统一取「真人击杀」，与 humanKillsPerMinute / humanKillDeath 口径一致。
  // 故意不回退到 overview.kills（含 AI 击杀），避免同一张表单里混用两种口径。
  const rawKills = warfareOverview.dividedKills?.human ?? overview.dividedKills?.human;
  const rawLevel = rank;
  const requiredValues = [rawKpm, rawKd, rawKills, rawLevel];
  if (!identifier || requiredValues.some(v => v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0)) {
    profileDataReady = false;
    throw new Error('查询数据不完整：缺少 KPM、K/D、真人击杀数或等级，请重新查询后再保存。');
  }

  el('groupName').value = name || '';
  el('kpm').value = Number(rawKpm).toFixed(2);
  el('kd').value = Number(rawKd).toFixed(2);
  el('kills').value = Math.round(Number(rawKills));
  el('level').value = Math.round(Number(rawLevel));

  currentIdentifier = identifier;
  currentName = name;
  currentSearchMeta = currentSearchMeta || {};
  currentSearchMeta.eaId = identifier;
  currentSearchMeta.rank = Number(rawLevel);
  currentSearchMeta.name = name || '';
  profileDataReady = true;
  calc();
}

async function fetchProfile(identifier, rank, name) {
  const url = `${API_PROFILE}?identifier=${encodeURIComponent(identifier)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(requestErrorMessage(res.status, 'Profile 请求失败'));
  const data = await res.json();
  fillFromProfile(data, rank, identifier, name);
}

async function searchPlayer(name) {
  const url = `${API_SEARCH}?name=${encodeURIComponent(name)}&limit=100`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(requestErrorMessage(res.status, '搜索请求失败'));
  const data = await res.json();
  const list = Array.isArray(data.data) ? data.data : [];
  if (list.length === 0) throw new Error('未找到匹配玩家');
  return list;
}

function renderMatches(list) {
  clearMatches();
  if (list.length === 1) {
    const item = list[0];
    setStatus(`正在获取 ${item.name} 的数据...`, 'loading');
    profileDataReady = false; currentIdentifier = null;
    currentSearchMeta = { eaId: item.identifier, platform: item.platform || '', rank: item.rank ?? null, matchedName: item.matchedName || '' };
    fetchProfile(item.identifier, item.rank, item.name)
      .then(() => {
        setStatus(`已填入 ${item.name} 的数据`, 'success');
        el('player').value = item.matchedName || item.name || '';
      })
      .catch(err => setStatus(err.message, 'error'));
    return;
  }

  matchesEl.innerHTML = '';
  list.slice(0, 30).forEach(item => {
    const li = document.createElement('li');
    const left = document.createElement('span');
    left.textContent = `${item.name} (${item.matchedName || ''})`;
    const right = document.createElement('span');
    right.className = 'meta';
    right.textContent = `${item.platform} · Rank ${item.rank}`;
    li.appendChild(left);
    li.appendChild(right);
    li.addEventListener('click', () => {
      clearMatches();
      el('player').value = item.matchedName || item.name || '';
      setStatus(`正在获取 ${item.name} 的数据...`, 'loading');
      profileDataReady = false; currentIdentifier = null;
      currentSearchMeta = { eaId: item.identifier, platform: item.platform || '', rank: item.rank ?? null, matchedName: item.matchedName || '' };
      fetchProfile(item.identifier, item.rank, item.name)
        .then(() => setStatus(`已填入 ${item.name} 的数据`, 'success'))
        .catch(err => setStatus(err.message, 'error'));
    });
    matchesEl.appendChild(li);
  });
  matchesEl.style.display = 'block';
  setStatus(`找到 ${list.length} 个结果，请点击选择`, '');
}

el('playerSearch').addEventListener('submit', async event => {
  event.preventDefault();
  if (el('search').disabled) return;
  const name = el('player').value.trim();
  if (!name) {
    setStatus('请输入玩家 ID', 'error');
    return;
  }
  if (!takeActionSlot('search')) {
    setStatus('查询太频繁，请稍后再试。', 'error');
    return;
  }
  clearMatches();
  profileDataReady = false; currentIdentifier = null; currentName = '';
  const btn = el('search');
  btn.disabled = true;
  btn.textContent = '查询中...';
  setStatus('正在搜索玩家...', 'loading');

  try {
    const list = await searchPlayer(name);
    renderMatches(list);
  } catch (err) {
    setStatus(err.message || '查询失败', 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '查询并填入';
  }
});
