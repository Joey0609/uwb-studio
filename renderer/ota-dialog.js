'use strict';

(() => {
  const api = window.uwb;
  const $ = id => document.getElementById(id);

  const LAST_OTA_BIN_KEY = 'uwb_last_ota_bin_path';
  let selectedBin = null;
  let running = false;
  let devices = []; // { targetKey, type: 'serial' | 'wifi', id, label, sub, version }
  let latestSnapshot = null;
  let watchTimer = null;
  let openRetryTimer = null;
  const selectedKeys = new Set();
  const progressMap = new Map();
  const versionCache = new Map();
  const openFailedKeys = new Map(); // targetKey -> error message

  function formatBytes(n) {
    const v = Number(n) || 0;
    return v < 1024 ? `${v} B` : v < 1048576 ? `${(v / 1024).toFixed(1)} KB` : `${(v / 1048576).toFixed(2)} MB`;
  }

  function updateSummary() {
    $('ota-summary').textContent = `已选 ${selectedKeys.size} 台设备`;
    const allSelected = devices.length > 0 && devices.every(d => selectedKeys.has(d.targetKey));
    const selectAllBtn = $('ota-select-all');
    if (selectAllBtn) {
      selectAllBtn.textContent = allSelected ? '取消全选' : '全选';
      selectAllBtn.disabled = running || devices.length === 0;
    }
    $('ota-start-btn').disabled = running || !selectedBin || selectedKeys.size === 0;
    $('ota-interrupt-btn').hidden = !running;
    $('ota-close-btn').disabled = running;
    $('ota-close-x').disabled = running;
    $('ota-select-bin').disabled = running;
  }

  function renderDeviceList() {
    const host = $('ota-device-list');
    host.replaceChildren();

    if (!devices.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '暂无可用串口或 Wi-Fi 设备，请先扫描串口或扫描 IP';
      host.appendChild(empty);
      updateSummary();
      return;
    }

    for (const dev of devices) {
      const card = document.createElement('label');
      card.className = 'ota-device-card';
      const checked = selectedKeys.has(dev.targetKey);
      card.classList.toggle('selected', checked);

      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = checked;
      check.disabled = running;
      check.addEventListener('change', () => {
        if (check.checked) selectedKeys.add(dev.targetKey);
        else selectedKeys.delete(dev.targetKey);
        card.classList.toggle('selected', check.checked);
        updateSummary();
      });

      const info = document.createElement('div');
      info.className = 'ota-device-info';
      const title = document.createElement('div');
      title.className = 'ota-device-title';
      title.textContent = dev.label;
      if (dev.version) {
        const ver = document.createElement('span');
        ver.className = 'ota-transport-badge';
        ver.textContent = `v${dev.version}`;
        title.appendChild(ver);
      }

      const sub = document.createElement('div');
      sub.className = 'ota-device-sub';
      const openErr = openFailedKeys.get(dev.targetKey);
      if (openErr) {
        sub.textContent = `${openErr}（3秒后自动重试）`;
        sub.style.color = 'var(--danger)';
      } else {
        sub.textContent = dev.sub;
      }
      info.append(title, sub);

      const badge = document.createElement('span');
      badge.className = `ota-transport-badge ${dev.type}`;
      badge.textContent = dev.type === 'wifi' ? 'Wi-Fi HTTP' : 'USB 串口';

      card.append(check, info, badge);

      const prog = progressMap.get(dev.targetKey);
      if (prog) {
        const box = document.createElement('div');
        box.className = 'ota-progress-box';
        const meta = document.createElement('div');
        meta.className = 'ota-progress-meta';
        const msg = document.createElement('span');
        msg.textContent = prog.message || '';
        const pctSpan = document.createElement('span');
        pctSpan.textContent = `${Math.round(prog.ackPercent ?? prog.sendPercent ?? 0)}%`;
        meta.append(msg, pctSpan);

        const track = document.createElement('div');
        track.className = 'ota-progress-bar-track';
        const fill = document.createElement('div');
        fill.className = `ota-progress-bar-fill${prog.state === 'done' ? ' done' : prog.state === 'error' ? ' error' : ''}`;
        fill.style.width = `${Math.max(0, Math.min(100, prog.ackPercent ?? prog.sendPercent ?? 0))}%`;
        track.appendChild(fill);
        box.append(meta, track);
        card.appendChild(box);
      }

      host.appendChild(card);
    }

    updateSummary();
  }

  async function collectDevices(snapshot) {
    if (snapshot) latestSnapshot = snapshot;
    const next = [];
    const seenSerial = new Set();
    const snapPorts = latestSnapshot?.ports || [];
    const listedPorts = api ? await api.listPorts().catch(() => []) : [];
    const liveMap = new Map();
    for (const lp of listedPorts || []) {
      const upper = String(lp.path || '').toUpperCase();
      if (upper && lp.kind !== 'probe') liveMap.set(upper, lp);
    }

    for (const p of snapPorts) {
      if (p.kind === 'probe') continue;
      const upper = p.path.toUpperCase();
      if (!liveMap.has(upper)) continue;
      seenSerial.add(upper);
      const targetKey = `serial:${p.path}`;
      const prev = devices.find(d => d.targetKey === targetKey);
      next.push({
        targetKey,
        type: 'serial',
        id: p.path,
        kind: p.kind || liveMap.get(upper)?.kind || 'unknown',
        label: `${p.path}${p.nodeId ? ` · 节点 ${p.nodeId}` : ''}`,
        sub: p.connected ? '已连接 · esptool 烧录' : '未连接 · esptool 烧录',
        version: versionCache.get(targetKey) || prev?.version || null
      });
    }

    for (const [upper, lp] of liveMap.entries()) {
      if (seenSerial.has(upper)) continue;
      seenSerial.add(upper);
      const targetKey = `serial:${lp.path}`;
      const prev = devices.find(d => d.targetKey === targetKey);
      const desc = [lp.manufacturer, lp.friendlyName].filter(Boolean).join(' · ') || '检测到串口设备';
      next.push({
        targetKey,
        type: 'serial',
        id: lp.path,
        kind: lp.kind || 'unknown',
        label: lp.path,
        sub: `${desc} · esptool 烧录`,
        version: versionCache.get(targetKey) || prev?.version || null
      });
    }

    const wifiList = api ? await api.getWifiDevices().catch(() => []) : [];
    for (const w of wifiList || []) {
      const targetKey = `wifi:${w.ip}`;
      const prev = devices.find(d => d.targetKey === targetKey);
      if (w.fw_version) versionCache.set(targetKey, w.fw_version);
      next.push({
        targetKey,
        type: 'wifi',
        id: w.ip,
        label: `${w.ip}${w.rac_addr ? ` · 节点 ${w.rac_addr}` : ''}`,
        sub: w.ssid ? `SSID: ${w.ssid}` : 'Wi-Fi HTTP 80',
        version: w.fw_version || versionCache.get(targetKey) || prev?.version || null
      });
    }

    const prevKeys = new Set(devices.map(d => d.targetKey));
    const changed = next.length !== devices.length || next.some((d, i) =>
      d.targetKey !== devices[i]?.targetKey || d.label !== devices[i]?.label || d.sub !== devices[i]?.sub);

    devices = next;
    for (const key of [...selectedKeys]) {
      if (!devices.some(d => d.targetKey === key)) selectedKeys.delete(key);
    }
    for (const d of devices) {
      if (!prevKeys.has(d.targetKey) && (d.type === 'wifi' || d.kind === 'esp' || !d.kind)) {
        selectedKeys.add(d.targetKey);
      }
    }
    for (const key of [...openFailedKeys.keys()]) {
      if (!devices.some(d => d.targetKey === key)) openFailedKeys.delete(key);
    }
    if (changed || !watchTimer) {
      renderDeviceList();
    }
  }

  function scheduleOpenRetry() {
    clearTimeout(openRetryTimer);
    openRetryTimer = null;
    const dialog = $('ota-dialog');
    if (!dialog?.open || running || openFailedKeys.size === 0) return;
    openRetryTimer = setTimeout(async () => {
      openRetryTimer = null;
      if (!dialog.open || running || openFailedKeys.size === 0) return;
      const targets = [...openFailedKeys.keys()]
        .map(k => devices.find(d => d.targetKey === k))
        .filter(Boolean);
      if (!targets.length) {
        openFailedKeys.clear();
        return;
      }
      await refreshTargetListVersions(targets);
      scheduleOpenRetry();
    }, 3000);
  }

  async function refreshTargetListVersions(targetList) {
    await Promise.allSettled(targetList.map(async dev => {
      try {
        const res = dev.type === 'wifi'
          ? await api.queryWifiFirmwareInfo(dev.id)
          : await api.querySerialFirmwareInfo({ path: dev.id });
        if (res?.ok) {
          openFailedKeys.delete(dev.targetKey);
          if (res.info?.version) {
            versionCache.set(dev.targetKey, res.info.version);
            const live = devices.find(d => d.targetKey === dev.targetKey);
            if (live) live.version = res.info.version;
          }
        } else if (res?.openFailed) {
          openFailedKeys.set(dev.targetKey, res.error || '打开串口失败');
        } else {
          openFailedKeys.delete(dev.targetKey);
        }
      } catch {}
    }));
    renderDeviceList();
  }

  async function refreshVersions() {
    if (!api || running) return;
    const btn = $('ota-refresh-versions');
    btn.disabled = true;
    try {
      await refreshTargetListVersions([...devices]);
      scheduleOpenRetry();
    } finally {
      btn.disabled = false;
    }
  }

  function applySelectedBin(res) {
    selectedBin = res;
    $('ota-file-name').textContent = `${res.fileName} (v${res.version})`;
    $('ota-file-detail').textContent = `${formatBytes(res.size)} · SHA-256: ${res.sha256.slice(0, 16)}...`;
    try { localStorage.setItem(LAST_OTA_BIN_KEY, res.filePath); } catch {}
    updateSummary();
  }

  async function restoreLastBin() {
    if (selectedBin || !api?.inspectOtaBin) return;
    let lastPath = '';
    try { lastPath = localStorage.getItem(LAST_OTA_BIN_KEY) || ''; } catch {}
    if (!lastPath) return;
    try {
      const res = await api.inspectOtaBin(lastPath);
      if (res?.filePath) applySelectedBin(res);
    } catch {
      try { localStorage.removeItem(LAST_OTA_BIN_KEY); } catch {}
    }
  }

  async function openOtaDialog(snapshot) {
    progressMap.clear();
    await restoreLastBin();
    await collectDevices(snapshot);
    const dialog = $('ota-dialog');
    if (!dialog.open) dialog.showModal();
    if (devices.length) void refreshVersions();
    clearInterval(watchTimer);
    watchTimer = setInterval(() => {
      if (!dialog.open) {
        clearInterval(watchTimer);
        watchTimer = null;
        return;
      }
      if (!running) void collectDevices();
    }, 1200);
  }

  $('ota-select-bin')?.addEventListener('click', async () => {
    if (!api || running) return;
    try {
      const res = await api.selectOtaBin();
      if (res?.canceled) return;
      applySelectedBin(res);
    } catch (err) {
      $('ota-file-detail').textContent = `读取失败：${err?.message || err}`;
    }
  });

  $('ota-select-all')?.addEventListener('click', () => {
    if (running || devices.length === 0) return;
    const allSelected = devices.every(d => selectedKeys.has(d.targetKey));
    if (allSelected) selectedKeys.clear();
    else devices.forEach(d => selectedKeys.add(d.targetKey));
    renderDeviceList();
  });

  $('ota-refresh-versions')?.addEventListener('click', async () => {
    await collectDevices();
    await refreshVersions();
  });

  $('ota-start-btn')?.addEventListener('click', async () => {
    if (!api || running || !selectedBin || selectedKeys.size === 0) return;
    clearTimeout(openRetryTimer);
    openRetryTimer = null;
    openFailedKeys.clear();
    const targets = devices.filter(d => selectedKeys.has(d.targetKey)).map(d => ({ type: d.type, id: d.id }));
    running = true;
    progressMap.clear();
    for (const t of targets) {
      progressMap.set(`${t.type}:${t.id}`, { state: 'running', sendPercent: 0, ackPercent: 0, message: '等待开始...' });
    }
    renderDeviceList();
    try {
      await api.startOta({ targets, filePath: selectedBin.filePath });
    } finally {
      running = false;
      renderDeviceList();
    }
  });

  $('ota-interrupt-btn')?.addEventListener('click', async () => {
    if (!api || !running) return;
    const targets = devices.filter(d => selectedKeys.has(d.targetKey)).map(d => ({ type: d.type, id: d.id }));
    await api.interruptOta(targets);
  });

  const closeOta = () => {
    if (running) return;
    const dialog = $('ota-dialog');
    if (dialog.open) dialog.close();
  };
  $('ota-close-btn')?.addEventListener('click', closeOta);
  $('ota-close-x')?.addEventListener('click', closeOta);
  $('ota-dialog')?.addEventListener('close', () => {
    clearInterval(watchTimer);
    watchTimer = null;
    clearTimeout(openRetryTimer);
    openRetryTimer = null;
    openFailedKeys.clear();
  });

  if (api) {
    api.onSnapshot?.(snap => { latestSnapshot = snap; });
    api.onOtaProgress(data => {
      if (!data?.targetKey) return;
      progressMap.set(data.targetKey, data);
      if (data.state === 'done' && data.newVersion) {
        versionCache.set(data.targetKey, data.newVersion);
        const dev = devices.find(d => d.targetKey === data.targetKey);
        if (dev) dev.version = data.newVersion;
      }
      renderDeviceList();
    });
  }

  window.UwbOtaDialog = {
    open: openOtaDialog,
    isRunning: () => running
  };
})();
