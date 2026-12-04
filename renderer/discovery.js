'use strict';

(() => {
  const api = window.uwb;
  const $ = id => document.getElementById(id);

  const SERIAL_SCAN_MAX_CONCURRENCY = 8;
  const LAST_SUBNET_KEY = 'uwb_last_subnet_choice';

  const CELL_COLORS = {
    unscanned: 'color-mix(in srgb, var(--muted) 28%, var(--surface))',
    offline: 'var(--danger)',
    ping: 'var(--warning)',
    green: 'var(--success)'
  };

  let serialScanToken = 0;
  let currentSubnets = [];
  let currentIps = [];
  let ipCells = [];
  let ipStates = [];
  let ipDevices = new Map();
  const manualWsDisconnected = new Set();
  const wsConnectedPaths = new Set();

  async function syncWsConnectedPaths() {
    if (!api?.getSnapshot) return;
    try {
      const snap = await api.getSnapshot();
      wsConnectedPaths.clear();
      for (const p of snap?.ports || []) {
        if (p.connected && typeof p.path === 'string' && /^wss?:\/\//i.test(p.path)) wsConnectedPaths.add(p.path);
      }
    } catch {}
  }

  async function ensureWsConnected(ip) {
    if (!api?.connect || !ip || manualWsDisconnected.has(ip)) return;
    const wsPath = `ws://${ip}`;
    if (wsConnectedPaths.has(wsPath)) return;
    try {
      await api.connect({ path: wsPath, baudRate: 115200, encoding: 'utf8' });
      wsConnectedPaths.add(wsPath);
    } catch {}
  }
  let ipScanActive = false;
  let tooltipEl = null;

  function ensureTooltip() {
    if (tooltipEl) return tooltipEl;
    tooltipEl = document.createElement('div');
    tooltipEl.className = 'scan-ip-tooltip';
    const host = $('ip-scan-dialog') || document.body;
    host.appendChild(tooltipEl);
    return tooltipEl;
  }

  function showTooltip(e, text) {
    const tip = ensureTooltip();
    tip.textContent = text;
    tip.classList.add('visible');
    const pad = 12;
    const x = Math.min(window.innerWidth - tip.offsetWidth - pad, e.clientX + 14);
    const y = Math.min(window.innerHeight - tip.offsetHeight - pad, e.clientY + 14);
    tip.style.left = `${Math.max(pad, x)}px`;
    tip.style.top = `${Math.max(pad, y)}px`;
  }

  function hideTooltip() {
    if (tooltipEl) tooltipEl.classList.remove('visible');
  }

  function ipToInt(ip) {
    return ip.split('.').reduce((acc, oct) => ((acc << 8) + Number(oct)) >>> 0, 0);
  }

  function intToIp(n) {
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }

  function buildScanRangeFromSubnet(subnet) {
    const baseInt = ipToInt(subnet.base);
    const hostBits = Math.max(2, 32 - Number(subnet.cidr));
    const count = Math.min(1022, (1 << hostBits) - 2);
    const ips = [];
    for (let i = 1; i <= count; i++) {
      ips.push(intToIp((baseInt + i) >>> 0));
    }
    return ips;
  }

  function updateWifiCountBadge() {
    const label = $('wifi-devices-label');
    const dot = $('wifi-status-dot');
    const count = ipDevices.size;
    if (label) label.textContent = `已连接 ${count} 个 Wi-Fi 设备`;
    if (dot) dot.classList.toggle('neutral', count === 0);
  }

  async function renderWifiDeviceList() {
    await syncWsConnectedPaths();
    const host = $('wifi-device-list');
    const summary = $('wifi-list-summary');
    const clearBtn = $('wifi-clear-btn');
    if (!host) return;
    host.replaceChildren();
    const list = [...ipDevices.values()].sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
    if (summary) summary.textContent = `共 ${list.length} 台设备`;
    if (clearBtn) clearBtn.disabled = list.length === 0;

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '暂无已连接的 Wi-Fi 设备';
      host.appendChild(empty);
      return;
    }

    for (const dev of list) {
      const row = document.createElement('div');
      row.className = 'wifi-device-row';

      const main = document.createElement('div');
      main.className = 'wifi-device-main';
      const title = document.createElement('div');
      title.className = 'wifi-device-title';
      title.textContent = `${dev.ip}${dev.rac_addr ? ` · 节点 ${dev.rac_addr}` : ''}`;
      if (dev.fw_version) {
        const ver = document.createElement('span');
        ver.className = 'ota-transport-badge';
        ver.textContent = `v${dev.fw_version}`;
        title.appendChild(ver);
      }

      const sub = document.createElement('div');
      sub.className = 'wifi-device-sub';
      const parts = [];
      if (dev.ssid) parts.push(`SSID: ${dev.ssid}`);
      if (Number.isFinite(dev.battery_mv)) parts.push(`电池 ${dev.battery_mv} mV`);
      sub.textContent = parts.join(' · ') || 'HTTP 80 端口在线';
      main.append(title, sub);

      const pill = document.createElement('span');
      pill.className = `wifi-status-pill${dev.offline ? ' offline' : ''}`;
      pill.textContent = dev.offline ? '离线' : '在线';

      const wsPath = `ws://${dev.ip}`;
      const wsConnected = wsConnectedPaths.has(wsPath);
      const wsBtn = document.createElement('button');
      wsBtn.type = 'button';
      wsBtn.className = `button small${wsConnected ? '' : ' primary'}`;
      wsBtn.textContent = wsConnected ? '断开终端' : '连接终端';
      wsBtn.disabled = !!dev.offline && !wsConnected;
      wsBtn.addEventListener('click', async () => {
        wsBtn.disabled = true;
        try {
          if (wsConnectedPaths.has(wsPath)) {
            manualWsDisconnected.add(dev.ip);
            await api.disconnect(wsPath);
            wsConnectedPaths.delete(wsPath);
          } else {
            manualWsDisconnected.delete(dev.ip);
            await api.connect({ path: wsPath, baudRate: 115200, encoding: 'utf8' });
            wsConnectedPaths.add(wsPath);
          }
        } catch {} finally {
          void renderWifiDeviceList();
        }
      });

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'button icon-button';
      removeBtn.title = `移除 ${dev.ip}`;
      removeBtn.setAttribute('aria-label', removeBtn.title);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#i-trash');
      svg.appendChild(use);
      removeBtn.appendChild(svg);
      removeBtn.addEventListener('click', async () => {
        ipDevices.delete(dev.ip);
        manualWsDisconnected.add(dev.ip);
        if (wsConnectedPaths.has(wsPath) && api?.removePort) await api.removePort(wsPath);
        if (api?.removeWifiDevice) await api.removeWifiDevice(dev.ip);
        updateWifiCountBadge();
        void renderWifiDeviceList();
      });

      row.append(main, pill, wsBtn, removeBtn);
      host.appendChild(row);
    }
  }

  async function refreshWifiDevices() {
    if (!api) return;
    const btn = $('wifi-refresh-btn');
    if (btn) btn.disabled = true;
    try {
      const list = await api.getWifiDevices();
      ipDevices.clear();
      for (const dev of list || []) ipDevices.set(dev.ip, dev);
      await Promise.allSettled([...ipDevices.values()].map(async dev => {
        try {
          const res = await api.queryWifiFirmwareInfo(dev.ip);
          if (res?.ok) {
            dev.offline = false;
            if (res.info?.version) dev.fw_version = res.info.version;
          } else {
            dev.offline = true;
          }
        } catch {
          dev.offline = true;
        }
      }));
      updateWifiCountBadge();
      renderWifiDeviceList();
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function openWifiDevices() {
    renderWifiDeviceList();
    const dialog = $('wifi-devices-dialog');
    if (dialog && !dialog.open) dialog.showModal();
    if (ipDevices.size > 0) void refreshWifiDevices();
  }

  // ===== 串口扫描（WalkingJourney 一致 UI，固定 115200 + racaddr） =====
  function buildSerialRow(port) {
    const row = document.createElement('div');
    row.className = 'serial-row status-scanning';

    const main = document.createElement('div');
    main.className = 'serial-row-main';
    main.textContent = port.path;
    const desc = [port.manufacturer, port.friendlyName].filter(Boolean).join(' · ');
    if (desc) {
      const small = document.createElement('small');
      small.textContent = desc;
      main.appendChild(small);
    }

    const statusBadge = document.createElement('span');
    statusBadge.className = 'serial-row-status';
    statusBadge.textContent = '扫描中';

    const actions = document.createElement('div');
    actions.className = 'serial-row-actions';
    const spinner = document.createElement('span');
    spinner.className = 'serial-row-spinner';
    actions.appendChild(spinner);

    const detail = document.createElement('div');
    detail.className = 'serial-row-detail';
    detail.textContent = '115200 bps · 正在发送 racaddr 探测...';

    row.append(main, statusBadge, actions, detail);
    return { row, statusBadge, actions, detail };
  }

  async function probeSingleSerialRow(port, refs, token) {
    refs.row.className = 'serial-row status-scanning';
    refs.statusBadge.textContent = '扫描中';
    const spinner = document.createElement('span');
    spinner.className = 'serial-row-spinner';
    refs.actions.replaceChildren(spinner);
    refs.detail.textContent = '115200 bps · 正在发送 racaddr 探测...';

    try {
      const res = await api.probeSerialPort({ path: port.path, timeoutMs: 750 });
      if (token !== serialScanToken) return;

      if (res?.ok) {
        refs.row.className = 'serial-row status-connected';
        refs.statusBadge.textContent = res.kind === 'stm' ? 'STM设备' : 'ESP设备';
        refs.actions.textContent = '已连接';
        refs.detail.textContent = res.detail || '已连接 (115200)';
      } else if (res?.status === 'open-failed') {
        refs.row.className = 'serial-row status-failed';
        refs.statusBadge.textContent = '打开失败';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'button small';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', () => probeSingleSerialRow(port, refs, serialScanToken));
        refs.actions.replaceChildren(retryBtn);
        refs.detail.textContent = res.reason || '串口打开失败';
      } else {
        refs.row.className = 'serial-row status-non-target';
        refs.statusBadge.textContent = '非ESP32-C6';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'button small';
        retryBtn.textContent = '重试';
        retryBtn.addEventListener('click', () => probeSingleSerialRow(port, refs, serialScanToken));
        refs.actions.replaceChildren(retryBtn);
        refs.detail.textContent = res?.reason || '未识别为 ESP32-C6 设备';
      }
    } catch (err) {
      if (token !== serialScanToken) return;
      refs.row.className = 'serial-row status-failed';
      refs.statusBadge.textContent = '打开失败';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'button small';
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', () => probeSingleSerialRow(port, refs, serialScanToken));
      refs.actions.replaceChildren(retryBtn);
      refs.detail.textContent = err?.message || '探测异常';
    }
  }

  async function runSerialScan() {
    if (!api) return;
    const token = ++serialScanToken;
    const listEl = $('serial-scan-list');
    const progressEl = $('serial-scan-progress');
    const rescanBtn = $('serial-rescan-btn');

    listEl.replaceChildren();
    progressEl.textContent = '正在枚举串口...';
    rescanBtn.disabled = true;

    try {
      const ports = await api.listPorts();
      if (token !== serialScanToken) return;

      if (!Array.isArray(ports) || ports.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = '未发现可用串口';
        listEl.appendChild(empty);
        progressEl.textContent = '已扫描 0/0';
        return;
      }

      const items = ports.map(port => {
        const refs = buildSerialRow(port);
        listEl.appendChild(refs.row);
        return { port, refs };
      });

      let done = 0;
      const total = items.length;
      progressEl.textContent = `已扫描 0/${total}`;

      let cursor = 0;
      async function worker() {
        while (token === serialScanToken) {
          const idx = cursor++;
          if (idx >= total) return;
          const { port, refs } = items[idx];
          await probeSingleSerialRow(port, refs, token);
          if (token !== serialScanToken) return;
          done++;
          progressEl.textContent = `已扫描 ${done}/${total}`;
        }
      }

      const poolSize = Math.min(SERIAL_SCAN_MAX_CONCURRENCY, total);
      await Promise.all(Array.from({ length: poolSize }, () => worker()));
    } catch (err) {
      if (token === serialScanToken) {
        progressEl.textContent = `扫描失败：${err?.message || err}`;
      }
    } finally {
      if (token === serialScanToken) rescanBtn.disabled = false;
    }
  }

  function openSerialScan() {
    const dialog = $('serial-scan-dialog');
    if (!dialog.open) dialog.showModal();
    void runSerialScan();
  }

  // ===== IP 扫描（WalkingJourney 两步弹窗：选择子网 -> 网格热力图） =====
  async function loadSubnets() {
    if (!api) return;
    const btn = $('refresh-subnets');
    const select = $('subnet-select');
    const summary = $('subnet-summary');
    btn.classList.add('is-spinning');
    try {
      currentSubnets = await api.getSubnets();
      select.replaceChildren();
      if (!currentSubnets.length) {
        select.add(new Option('未检测到可用 IPv4 子网', ''));
        summary.textContent = '请检查网络连接';
        $('start-ip-scan').disabled = true;
      } else {
        for (const s of currentSubnets) {
          select.add(new Option(`${s.subnet}  (${s.ifname})`, s.subnet));
        }
        const saved = localStorage.getItem(LAST_SUBNET_KEY);
        if (saved && currentSubnets.some(s => s.subnet === saved)) {
          select.value = saved;
        }
        summary.textContent = `共 ${currentSubnets.length} 个网段`;
        $('start-ip-scan').disabled = false;
      }
      window.UwbDropdowns?.refreshAll();
    } finally {
      setTimeout(() => btn.classList.remove('is-spinning'), 300);
    }
  }

  function openIpScan() {
    const dialog = $('subnet-select-dialog');
    if (!dialog.open) dialog.showModal();
    void loadSubnets();
  }

  function renderIpGrid(ips) {
    const grid = $('ip-grid-container');
    grid.replaceChildren();
    ipCells = [];
    ipStates = new Array(ips.length).fill('unscanned');

    const cols = Math.max(1, Math.ceil(Math.sqrt(ips.length)));
    const gap = 4;
    const pad = 24;
    const maxBox = ips.length <= 256 ? 430 : 380;
    const fitSize = Math.floor((maxBox - pad - (cols - 1) * gap) / cols);
    const size = ips.length <= 256 ? Math.max(10, Math.min(fitSize, 30)) : Math.max(14, Math.min(fitSize, 26));
    grid.style.gridTemplateColumns = `repeat(${cols}, ${size}px)`;

    ips.forEach((ip, idx) => {
      const cell = document.createElement('div');
      cell.className = 'ip-cell';
      cell.style.width = `${size}px`;
      cell.style.height = `${size}px`;
      cell.style.backgroundColor = CELL_COLORS.unscanned;

      cell.addEventListener('mouseenter', e => {
        const dev = ipDevices.get(ip);
        let tip = `IP: ${ip}`;
        if (dev) {
          tip += `\nRAC: ${dev.rac_addr ?? '-'}`;
          if (dev.fw_version) tip += `\n固件: v${dev.fw_version}`;
        } else if (ipStates[idx] === 'ping') {
          tip += '\n状态: Ping 可达';
        } else if (ipStates[idx] === 'offline') {
          tip += '\n状态: 离线';
        }
        showTooltip(e, tip);
      });
      cell.addEventListener('mousemove', e => {
        if (tooltipEl?.classList.contains('visible')) {
          showTooltip(e, tooltipEl.textContent);
        }
      });
      cell.addEventListener('mouseleave', hideTooltip);

      grid.appendChild(cell);
      ipCells.push(cell);
    });
  }

  async function executeIpScan(ipsToScan) {
    if (!api || !ipsToScan.length) return;
    ipScanActive = true;
    $('ip-rescan-skip-green').hidden = true;
    $('ip-scan-progress').textContent = '进度: 0.0%';
    $('ip-scan-progress-bar').style.width = '0%';

    try {
      await api.scanIPs({ ips: ipsToScan, timeout: 800, concurrency: 64 });
    } finally {
      ipScanActive = false;
      $('ip-rescan-skip-green').hidden = false;
      updateWifiCountBadge();
    }
  }

  function startIpScanForSubnet(subnet) {
    localStorage.setItem(LAST_SUBNET_KEY, subnet.subnet);
    $('subnet-select-dialog').close();

    currentIps = buildScanRangeFromSubnet(subnet);
    $('ip-scan-title').textContent = `扫描子网 ${subnet.subnet}`;
    $('ip-scan-found').textContent = `已发现 ${ipDevices.size} 台`;
    renderIpGrid(currentIps);

    const dialog = $('ip-scan-dialog');
    if (!dialog.open) dialog.showModal();
    void executeIpScan(currentIps);
  }

  function stopIpScanAndClose() {
    hideTooltip();
    if (ipScanActive && api) {
      void api.cancelScan();
    }
    const dialog = $('ip-scan-dialog');
    if (dialog.open) dialog.close();
  }

  if (api) {
    api.onIpScanResult(({ ip, status, device }) => {
      const idx = currentIps.indexOf(ip);
      if (idx >= 0 && ipCells[idx]) {
        ipStates[idx] = status;
        ipCells[idx].style.backgroundColor = CELL_COLORS[status] || CELL_COLORS.unscanned;
      }
      if (status === 'green' && device) {
        ipDevices.set(ip, device);
        $('ip-scan-found').textContent = `已发现 ${ipDevices.size} 台`;
        updateWifiCountBadge();
        void ensureWsConnected(ip);
      }
    });

    api.onIpScanProgress(({ done, total }) => {
      const pct = total > 0 ? ((done * 100) / total).toFixed(1) : '0.0';
      $('ip-scan-progress').textContent = `进度: ${pct}% (${done}/${total})`;
      $('ip-scan-progress-bar').style.width = `${pct}%`;
    });
  }

  $('serial-rescan-btn')?.addEventListener('click', () => void runSerialScan());
  $('serial-scan-confirm')?.addEventListener('click', () => $('serial-scan-dialog').close());
  $('serial-scan-dialog')?.addEventListener('close', () => { serialScanToken++; });

  $('refresh-subnets')?.addEventListener('click', () => void loadSubnets());
  $('start-ip-scan')?.addEventListener('click', () => {
    const val = $('subnet-select').value;
    const sub = currentSubnets.find(s => s.subnet === val);
    if (sub) startIpScanForSubnet(sub);
  });
  $('ip-scan-close')?.addEventListener('click', stopIpScanAndClose);
  $('ip-scan-done')?.addEventListener('click', stopIpScanAndClose);
  $('ip-scan-dialog')?.addEventListener('close', () => {
    hideTooltip();
    if (ipScanActive && api) void api.cancelScan();
  });
  $('ip-rescan-skip-green')?.addEventListener('click', () => {
    const remaining = currentIps.filter((_ip, i) => ipStates[i] !== 'green');
    if (remaining.length) {
      remaining.forEach(ip => {
        const idx = currentIps.indexOf(ip);
        if (idx >= 0 && ipCells[idx]) {
          ipStates[idx] = 'unscanned';
          ipCells[idx].style.backgroundColor = CELL_COLORS.unscanned;
        }
      });
      void executeIpScan(remaining);
    }
  });

  $('wifi-refresh-btn')?.addEventListener('click', () => void refreshWifiDevices());
  $('wifi-clear-btn')?.addEventListener('click', async () => {
    ipDevices.clear();
    if (api?.clearWifiDevices) await api.clearWifiDevices();
    updateWifiCountBadge();
    renderWifiDeviceList();
  });

  window.UwbDiscovery = {
    openSerialScan,
    openIpScan,
    openWifiDevices,
    getWifiDevices: () => [...ipDevices.values()]
  };
})();
