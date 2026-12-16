import { actionCooldowns, el, API_BASE, setStatus, takeActionSlot } from "./shared.js";
import { formulaSettings, formulaIsCustom, val, calc } from "./formula.js";
import { profileDataReady, currentSearchMeta, currentIdentifier, currentName } from "./player.js";
import { historyLoaded, sessionSavedRecords, updateHistoryCounts, renderHistory, upsertHistoryRecord } from "./history.js";

// 保存按钮锁到冷却结束：期间保持禁用并显示剩余秒数，避免连点把同一条记录写两次。
const SAVE_BTN_TEXT = '💾 保存当前记录';
let saveCooldownTimer = null;

function startSaveCooldown(btn) {
  clearTimeout(saveCooldownTimer);

  const tick = () => {
    const left = (actionCooldowns.get('save') || 0) - Date.now();

    if (left <= 0) {
      btn.disabled = false;
      btn.textContent = SAVE_BTN_TEXT;
      return;
    }

    btn.disabled = true;
    btn.textContent = `冷却中 ${Math.ceil(left / 1000)}s`;

    saveCooldownTimer = setTimeout(tick, 200);
  };

  tick();
}

el('saveBtn').addEventListener('click', async () => {
    const groupName = el('groupName').value.trim();
    if (!groupName) { setStatus('请填写完整的群内名称后再保存。', 'error'); el('groupName').focus(); return; }
    if (!currentIdentifier || !profileDataReady) { setStatus('请先成功查询玩家并获取完整数据，再保存记录。', 'error'); return; }
    const requiredIds = ['kpm', 'kd', 'kills', 'level'];
    const fieldLabels = { kpm: 'KPM', kd: 'K/D', kills: '真人击杀数', level: '等级' };
    const incomplete = requiredIds.filter(id => el(id).value.trim() === '' || !Number.isFinite(Number(el(id).value)) || Number(el(id).value) < 0);
    if (incomplete.length) { setStatus(`数据不完整，无法保存：缺少 ${incomplete.map(id => fieldLabels[id]).join('、')}。请重新查询。`, 'error'); return; }
    if (!takeActionSlot('save')) { setStatus('保存太频繁，请稍后再试。', 'error'); return; }
    const record = {
        recordId: crypto.randomUUID(),
        name: currentSearchMeta.matchedName || currentName || '',
        eaId: currentIdentifier || currentSearchMeta.eaId || '',
        platform: currentSearchMeta.platform || '',
        rank: currentSearchMeta.rank ?? val('level'),
        groupName,
        kpm: Number(el('kpm').value), kd: Number(el('kd').value), kills: Number(el('kills').value), level: Number(el('level').value),
        s: Number(calc().toFixed(4)),
        // 自定义公式时连同权重/基准值一起保存，便于之后分辨 S 值用的是哪套公式。
        ...(formulaIsCustom() ? {
            formula: {
                weights: { ...formulaSettings.weights },
                baselines: { ...formulaSettings.baselines }
            }
        } : {}),
        timestamp: new Date().toISOString()
    };
    const saveBtn = el('saveBtn');
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中...';
    try {
        const res = await fetch(`${API_BASE}/api/save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(record)
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(result.error || `保存失败 (${res.status})`);

        upsertHistoryRecord(result.record);
        if (result.record?.recordId) {
            sessionSavedRecords.set(result.record.recordId, result.record);
        }
        if (historyLoaded) await renderHistory();
        else updateHistoryCounts();

        setStatus(
            historyLoaded
                ? '保存成功！历史记录已更新。'
                : '保存成功！切换到「历史记录」后点击「查询历史」即可查看。',
            'success'
        );
    } catch(e) { setStatus('保存失败：' + e.message, 'error'); }
    finally { startSaveCooldown(saveBtn); }
});
