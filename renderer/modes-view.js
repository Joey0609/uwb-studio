'use strict';

(() => {
  const api = window.uwb;
  const distanceMatrix = window.UwbDistanceMatrix;
  const positionCells = window.UwbPositionCells;
  const $ = id => document.getElementById(id);

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
  }

  function metricStrip(items) {
    const sec = el('section', 'lab-metrics');
    const refs = {};
    for (const item of items) {
      const box = el('div', `lab-metric-item${item.accent ? ' accent' : ''}`);
      box.append(el('span', 'lab-metric-label', item.label));
      const val = el('strong', 'lab-metric-value', item.initial ?? '—');
      box.append(val);
      sec.append(box);
      refs[item.key] = val;
    }
    return { sec, refs };
  }

  function svgEl(tag, attrs = {}, text) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /** @brief 绘制与 web_lab 视觉一致的原生 SVG 测距拓扑图。 */
  function renderTopologySvg(svg, nodes, edges, selfId) {
    if (!svg) return;
    svg.replaceChildren();
    const W = 600, H = 290, CX = W / 2, CY = H / 2;

    for (let x = 60; x < W; x += 60) {
      svg.append(svgEl('line', { x1: x, y1: 0, x2: x, y2: H, stroke: 'var(--line)', 'stroke-width': 1, opacity: 0.45 }));
    }
    for (let y = 58; y < H; y += 58) {
      svg.append(svgEl('line', { x1: 0, y1: y, x2: W, y2: y, stroke: 'var(--line)', 'stroke-width': 1, opacity: 0.45 }));
    }

    if (!nodes.length) {
      svg.append(svgEl('text', {
        x: CX, y: CY, 'text-anchor': 'middle', 'dominant-baseline': 'middle',
        fill: 'var(--muted)', 'font-size': 12
      }, '等待节点与测距拓扑数据'));
      return;
    }

    const pos = new Map();
    const sorted = [...nodes].sort((a, b) => Number(a.id) - Number(b.id));
    if (sorted.length === 1) {
      pos.set(Number(sorted[0].id), { x: CX, y: CY });
    } else {
      const rx = 185, ry = 98;
      sorted.forEach((n, idx) => {
        const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / sorted.length;
        pos.set(Number(n.id), {
          x: CX + Math.cos(angle) * rx,
          y: CY + Math.sin(angle) * ry
        });
      });
    }

    for (const e of edges) {
      const p1 = pos.get(Number(e.source));
      const p2 = pos.get(Number(e.peer));
      if (!p1 || !p2) continue;
      const valid = e.valid !== false && Number.isFinite(e.distance) && e.distance >= 0;
      svg.append(svgEl('line', {
        x1: p1.x, y1: p1.y, x2: p2.x, y2: p2.y,
        stroke: valid ? 'var(--accent)' : 'var(--warning)',
        'stroke-width': valid ? 2.2 : 1.4,
        'stroke-dasharray': valid ? 'none' : '5 4',
        opacity: valid ? 0.85 : 0.55
      }));
      if (valid) {
        const mx = (p1.x + p2.x) / 2;
        const my = (p1.y + p2.y) / 2;
        svg.append(svgEl('rect', {
          x: mx - 24, y: my - 9, width: 48, height: 18, rx: 5,
          fill: 'var(--surface)', stroke: 'var(--line)', 'stroke-width': 1
        }));
        svg.append(svgEl('text', {
          x: mx, y: my + 1, 'text-anchor': 'middle', 'dominant-baseline': 'middle',
          fill: 'var(--text)', 'font-size': 11, 'font-family': 'var(--mono)'
        }, `${Number(e.distance).toFixed(2)}m`));
      }
    }

    for (const n of sorted) {
      const id = Number(n.id);
      const p = pos.get(id);
      if (!p) continue;
      const isSelf = selfId && id === Number(selfId);
      svg.append(svgEl('circle', {
        cx: p.x, cy: p.y, r: isSelf ? 18 : 15,
        fill: isSelf ? 'var(--accent)' : 'var(--surface-raised)',
        stroke: isSelf ? 'var(--accent)' : 'var(--accent-ink)',
        'stroke-width': 2.2
      }));
      svg.append(svgEl('text', {
        x: p.x, y: p.y + 1, 'text-anchor': 'middle', 'dominant-baseline': 'middle',
        fill: isSelf ? '#fff' : 'var(--text)', 'font-size': 11, 'font-weight': 700,
        'font-family': 'var(--mono)'
      }, String(id).slice(-4)));
      svg.append(svgEl('text', {
        x: p.x, y: p.y + (isSelf ? 29 : 26), 'text-anchor': 'middle',
        fill: 'var(--muted)', 'font-size': 11, 'font-family': 'var(--mono)'
      }, String(id)));
    }
  }

  let overviewRefs = null;
  let swarmRefs = null;
  let netlibRefs = null;
  let netlibPortKey = '';

  function mountOverview(page, { aggregatePanel }) {
    const { sec, refs } = metricStrip([
      { key: 'ports', label: '已连串口', initial: '0' },
      { key: 'wifi', label: 'Wi-Fi 设备', initial: '0' },
      { key: 'nodes', label: '在线节点', initial: '0', accent: true },
      { key: 'edges', label: '有效测距边', initial: '0' },
      { key: 'mode', label: '活跃模式', initial: '待机' },
      { key: 'recording', label: '采集状态', initial: '就绪' }
    ]);
    const grid = el('div', 'overview-node-grid');
    grid.id = 'overview-node-grid';
    page.append(sec, grid);
    if (aggregatePanel) page.append(aggregatePanel);
    overviewRefs = { refs, grid };
  }

  function mountSwarm(page, { overviewSection, historyPanel }) {
    const { sec, refs } = metricStrip([
      { key: 'nodes', label: 'Swarm 节点', initial: '0' },
      { key: 'edges', label: '有效测距边', initial: '0', accent: true },
      { key: 'period', label: '广播周期', initial: '—' },
      { key: 'format', label: '遥测协议', initial: '—' },
      { key: 'scope', label: '控制范围', initial: '无线全网' },
      { key: 'updated', label: '最近更新', initial: '尚未更新' }
    ]);

    const plots = el('section', 'lab-plots');
    const topoPanel = el('section', 'lab-plot-panel');
    const topoHead = el('div', 'lab-plot-header');
    topoHead.append(el('h2', '', 'Swarm 测距拓扑'));
    const pill = el('span', 'lab-status-pill neutral', '等待节点');
    topoHead.append(pill);

    const svgWrap = el('div', 'lab-svg-wrap');
    const svg = svgEl('svg', { class: 'lab-svg', viewBox: '0 0 600 290' });
    svgWrap.append(svg);

    const footer = el('div', 'lab-plot-footer');
    const legend = el('div', 'lab-legend');
    const l1 = el('span', 'lab-legend-item');
    l1.append(el('i', 'lab-legend-line'), el('span', '', '有效测距'));
    const l2 = el('span', 'lab-legend-item');
    l2.append(el('i', 'lab-legend-line dashed'), el('span', '', '超时/过期'));
    legend.append(l1, l2);
    const compText = el('span', '', '0 个节点');
    footer.append(legend, compText);
    topoPanel.append(topoHead, svgWrap, footer);

    const histPanelWrap = el('section', 'lab-plot-panel');
    if (historyPanel) histPanelWrap.append(historyPanel);
    plots.append(topoPanel, histPanelWrap);

    page.append(sec);
    if (overviewSection) page.append(overviewSection);
    page.append(plots);
    swarmRefs = { refs, pill, svg, compText };
  }

  function mountNetlib(page) {
    const { sec, refs } = metricStrip([
      { key: 'port', label: '观察串口', initial: '未选择' },
      { key: 'selfId', label: '本机地址', initial: '—' },
      { key: 'edges', label: 'NetLib 测距边', initial: '0', accent: true },
      { key: 'rf', label: '射频状态', initial: '空闲' },
      { key: 'lastDist', label: '最近测距', initial: '—' },
      { key: 'logs', label: 'NetLib 记录', initial: '0 条' }
    ]);

    const ws = el('div', 'netlib-workspace');
    const sidebar = el('aside', 'lab-sidebar');

    const s1 = el('div', 'lab-control-section');
    s1.append(el('h3', '', '观察串口'));
    const portLabel = el('label', 'lab-field');
    const portSelect = el('select');
    portSelect.id = 'netlib-port';
    portSelect.add(new Option('选择已连接串口', ''));
    portLabel.append(portSelect);
    s1.append(portLabel);

    const s2 = el('div', 'lab-control-section');
    s2.append(el('h3', '', '点对点测距'));
    const targetLabel = el('label', 'lab-field', '目标节点地址');
    const targetInput = el('input');
    targetInput.id = 'netlib-target';
    targetInput.placeholder = '例如 16544156';
    targetLabel.append(targetInput);
    const btnGrid1 = el('div', 'lab-btn-grid');
    const btnRange = el('button', 'button primary', '单次测距');
    const btnRangeTest = el('button', 'button', '连续测距');
    const btnDstwr = el('button', 'button', '双边测距');
    const btnPing = el('button', 'button', 'Ping 节点');
    const btnStatus = el('button', 'button', '读取状态');
    [btnRange, btnRangeTest, btnDstwr, btnPing, btnStatus].forEach(b => { b.type = 'button'; });
    btnGrid1.append(btnRange, btnRangeTest, btnDstwr, btnPing, btnStatus);
    s2.append(targetLabel, btnGrid1);

    const s3 = el('div', 'lab-control-section');
    s3.append(el('h3', '', '组网与广播'));
    const btnGrid2 = el('div', 'lab-btn-grid');
    const btnDiscover = el('button', 'button', '邻居发现');
    const btnNeighborList = el('button', 'button', '邻居列表');
    const btnNeighborClear = el('button', 'button', '清空邻居');
    const btnTopoList = el('button', 'button', '拓扑表');
    const btnRoutingList = el('button', 'button', '路由表');
    const btnLocate = el('button', 'button', '执行定位');
    [btnDiscover, btnNeighborList, btnNeighborClear, btnTopoList, btnRoutingList, btnLocate].forEach(b => { b.type = 'button'; });
    btnGrid2.append(btnDiscover, btnNeighborList, btnNeighborClear, btnTopoList, btnRoutingList, btnLocate);

    const bcLabel = el('label', 'lab-field', '无线广播指令 (broadcastsend)');
    const bcInput = el('input');
    bcInput.placeholder = '如 wifi station 231 23111111';
    bcLabel.append(bcInput);
    const btnBroadcast = el('button', 'button', '发送全网广播');
    btnBroadcast.type = 'button';
    s3.append(btnGrid2, bcLabel, btnBroadcast);

    const s4 = el('div', 'lab-control-section');
    s4.append(el('h3', '', '拓扑遍历与前置配置'));
    const pollPeriodLabel = el('label', 'lab-field', '拓扑轮询周期 (ms)');
    const pollPeriodInput = el('input');
    pollPeriodInput.id = 'netlib-poll-period';
    pollPeriodInput.type = 'number';
    pollPeriodInput.min = '200';
    pollPeriodInput.max = '10000';
    pollPeriodInput.step = '100';
    pollPeriodInput.value = '1000';
    pollPeriodLabel.append(pollPeriodInput);

    const btnGrid3 = el('div', 'lab-btn-grid');
    const btnTopoOnce = el('button', 'button primary', '拓扑遍历 (JSON)');
    const btnTopoPoll = el('button', 'button', '开始连续轮询');
    const btnDisablePrintf = el('button', 'button', '关闭日志');
    const btnEnablePrintf = el('button', 'button', '开启日志');
    const btnSetZero = el('button', 'button', '测距归零');
    const btnInsZero = el('button', 'button', '惯导归零');
    [btnTopoOnce, btnTopoPoll, btnDisablePrintf, btnEnablePrintf, btnSetZero, btnInsZero].forEach(b => { b.type = 'button'; });
    btnGrid3.append(btnTopoOnce, btnTopoPoll, btnDisablePrintf, btnEnablePrintf, btnSetZero, btnInsZero);
    s4.append(pollPeriodLabel, btnGrid3);

    sidebar.append(s1, s2, s3, s4);

    const mainCol = el('div', '');
    const plots = el('section', 'lab-plots');

    const topoPanel = el('section', 'lab-plot-panel');
    const topoHead = el('div', 'lab-plot-header');
    topoHead.append(el('h2', '', 'NetLib 测距拓扑'));
    const pill = el('span', 'lab-status-pill neutral', '待机');
    topoHead.append(pill);
    const svgWrap = el('div', 'lab-svg-wrap');
    const svg = svgEl('svg', { class: 'lab-svg', viewBox: '0 0 600 290' });
    svgWrap.append(svg);
    const topoFoot = el('div', 'lab-plot-footer');
    topoFoot.append(el('span', '', '中心高亮为当前串口节点'), el('span', '', '支持点对点测距与广播'));
    topoPanel.append(topoHead, svgWrap, topoFoot);

    const matPanel = el('section', 'lab-plot-panel');
    const matHead = el('div', 'lab-plot-header');
    matHead.append(el('h2', '', 'NetLib 距离矩阵'));
    const matCount = el('span', 'section-note', '0 × 0');
    matHead.append(matCount);
    const matScroll = el('div', 'matrix-scroll');
    const matEmpty = el('div', 'empty-state matrix-empty', '等待 NetLib 测距结果');
    const matTable = el('table', 'distance-matrix');
    matTable.hidden = true;
    matScroll.append(matEmpty, matTable);
    matPanel.append(matHead, matScroll);

    plots.append(topoPanel, matPanel);

    const logPanel = el('section', 'panel overview-panel');
    const logHead = el('div', 'section-heading');
    logHead.append(el('h2', '', 'NetLib 实时测距与广播日志'));
    const logBox = el('div', 'netlib-log-box', '暂无 NetLib 记录');
    logPanel.append(logHead, logBox);

    mainCol.append(plots, logPanel);
    ws.append(sidebar, mainCol);
    page.append(sec, ws);

    const sendNetlib = async (command, lineEnding = 'crlf') => {
      if (!api) return;
      const p = portSelect.value;
      if (!p) return;
      await api.send({ paths: [p], command, lineEnding });
    };

    btnRange.addEventListener('click', async () => {
      const t = targetInput.value.trim();
      if (t) await sendNetlib(`range ${t}`);
    });
    btnRangeTest.addEventListener('click', async () => {
      const t = targetInput.value.trim();
      if (t) await sendNetlib(`rangetest ${t}`);
    });
    btnDstwr.addEventListener('click', async () => {
      const t = targetInput.value.trim();
      await sendNetlib(t ? `dstwr ${t}` : 'dstwr');
    });
    btnPing.addEventListener('click', async () => {
      const t = targetInput.value.trim();
      if (t) await sendNetlib(`ping ${t} 5`);
    });
    btnStatus.addEventListener('click', () => void sendNetlib('status'));
    btnDiscover.addEventListener('click', () => void sendNetlib('neighbordiscover'));
    btnNeighborList.addEventListener('click', () => void sendNetlib('neighborlist'));
    btnNeighborClear.addEventListener('click', () => void sendNetlib('neighborclear'));
    btnTopoList.addEventListener('click', () => void sendNetlib('networktopologylist'));
    btnRoutingList.addEventListener('click', () => void sendNetlib('routingtable'));
    btnLocate.addEventListener('click', () => void sendNetlib('locate'));
    btnBroadcast.addEventListener('click', async () => {
      const body = bcInput.value.trim();
      if (body) await sendNetlib(`broadcastsend ${body}`);
    });

    let pollActive = false;
    let pollPort = '';
    let pollWaiting = false;
    let pollSentAt = 0;
    let pollLastLineId = 0;
    let pollTimeoutTimer = null;
    let pollNextTimer = null;
    const maxLineId = port => Math.max(0, ...(port?.lines || []).map(l => Number(l.id) || 0));
    const isTopoReplyLine = line => line?.direction === 'rx' && String(line.text || '').trim().startsWith('{') && String(line.text || '').includes('"edges"');
    const stopPoll = () => {
      pollActive = false;
      pollPort = '';
      pollWaiting = false;
      if (pollTimeoutTimer) { clearTimeout(pollTimeoutTimer); pollTimeoutTimer = null; }
      if (pollNextTimer) { clearTimeout(pollNextTimer); pollNextTimer = null; }
      btnTopoPoll.textContent = '开始连续轮询';
      btnTopoPoll.classList.remove('primary');
    };
    const triggerTopoJson = async () => {
      if (pollWaiting || !portSelect.value) return;
      const targetPort = portSelect.value;
      const p = (lastSnapshot?.ports || []).find(x => x.path === targetPort);
      pollLastLineId = maxLineId(p);
      pollWaiting = true;
      pollSentAt = Date.now();
      if (pollActive) {
        if (pollTimeoutTimer) clearTimeout(pollTimeoutTimer);
        pollTimeoutTimer = setTimeout(() => {
          if (!pollActive || pollPort !== targetPort) return;
          pollWaiting = false;
          void triggerTopoJson();
        }, 5000);
      }
      try {
        await sendNetlib('networktopologytraversalstart json');
      } finally {
        if (!pollActive) pollWaiting = false;
      }
    };

    btnTopoOnce.addEventListener('click', () => void triggerTopoJson());
    btnTopoPoll.addEventListener('click', () => {
      if (pollActive) {
        stopPoll();
        return;
      }
      if (!portSelect.value) return;
      const ms = Math.max(200, Math.min(10000, Number(pollPeriodInput.value) || 1000));
      pollPeriodInput.value = String(ms);
      pollActive = true;
      pollPort = portSelect.value;
      btnTopoPoll.textContent = '停止连续轮询';
      btnTopoPoll.classList.add('primary');
      void triggerTopoJson();
    });
    portSelect.addEventListener('change', () => {
      if (!portSelect.value || portSelect.value !== pollPort) stopPoll();
    });
    btnDisablePrintf.addEventListener('click', () => void sendNetlib('disableprintf'));
    btnEnablePrintf.addEventListener('click', () => void sendNetlib('enableprintf'));
    btnSetZero.addEventListener('click', () => void sendNetlib('broadcastsend setZero'));
    btnInsZero.addEventListener('click', () => void sendNetlib('broadcastsend insZero'));

    netlibRefs = {
      refs, portSelect, pill, svg, matTable, matEmpty, matCount, logBox,
      isPolling: () => pollActive,
      stopPoll,
      onPortUpdate: port => {
        if (!pollActive || !pollWaiting || !port || port.path !== pollPort) return;
        const replied = (port.lines || []).some(l => (Number(l.id) || 0) > pollLastLineId && isTopoReplyLine(l));
        if (!replied) return;
        pollLastLineId = maxLineId(port);
        pollWaiting = false;
        if (pollTimeoutTimer) { clearTimeout(pollTimeoutTimer); pollTimeoutTimer = null; }
        const ms = Math.max(200, Math.min(10000, Number(pollPeriodInput.value) || 1000));
        const waitMs = Math.max(0, ms - (Date.now() - pollSentAt));
        if (pollNextTimer) clearTimeout(pollNextTimer);
        pollNextTimer = setTimeout(() => { if (pollActive) void triggerTopoJson(); }, waitMs);
      }
    };
  }

  function renderNetlibMatrix(port, positionsMap, now) {
    if (!netlibRefs) return;
    const { matTable, matEmpty, matCount } = netlibRefs;
    const axes = port ? distanceMatrix.axes(port) : [];
    const ids = axes.map(n => String(n.id ?? n.nodeId ?? ''));
    matCount.textContent = `${ids.length} × ${ids.length}`;
    if (!ids.length) {
      matTable.hidden = true;
      matEmpty.hidden = false;
      return;
    }
    matTable.hidden = false;
    matEmpty.hidden = true;

    const head = el('thead');
    const htr = el('tr');
    htr.append(el('th', '', '节点 A \\ B'));
    ids.forEach(id => htr.append(el('th', '', id)));
    head.append(htr);

    const edges = new Map((port?.matrixEdges || []).map(e => {
      const key = [String(e.source), String(e.peer)].sort((a, b) => Number(a) - Number(b)).join('>');
      return [key, e];
    }));
    const maxDist = Math.max(1, ...[...edges.values()].filter(e => e.valid && e.distance > 0).map(e => e.distance));

    const body = el('tbody');
    ids.forEach((a, i) => {
      const tr = el('tr');
      tr.append(el('th', '', a));
      ids.forEach((b, j) => {
        const td = el('td');
        if (i === j) {
          td.classList.add('diagonal-cell');
          positionCells?.render(td, positionsMap.get(a), now);
        } else if (j < i) {
          td.classList.add('masked-cell');
        } else {
          const key = [a, b].sort((x, y) => Number(x) - Number(y)).join('>');
          const edge = edges.get(key);
          const valid = edge && distanceMatrix.valid(edge, now);
          const val = el('div', 'cell-value', valid ? Number(edge.distance).toFixed(3) : '—');
          const unit = el('div', 'cell-unit', 'm');
          td.append(val, unit);
          td.classList.toggle('valid', Boolean(valid));
          td.classList.toggle('unknown', !valid);
          if (valid) {
            const ratio = Math.max(0.06, Math.min(0.24, (edge.distance / maxDist) * 0.22));
            td.style.background = `color-mix(in srgb, var(--accent) ${Math.round(ratio * 100)}%, var(--surface))`;
          }
        }
        tr.append(td);
      });
      body.append(tr);
    });
    matTable.replaceChildren(head, body);
  }

  let lastSnapshot = null;

  function render(snapshot) {
    if (!snapshot) return;
    lastSnapshot = snapshot;
    const ports = snapshot.ports || [];
    const connectedPorts = ports.filter(p => p.connected);
    const nodes = snapshot.nodes || [];
    const now = snapshot.now || Date.now();
    const positionsMap = positionCells ? positionCells.index(snapshot.latestPositions) : new Map();

    if (overviewRefs) {
      const { refs, grid } = overviewRefs;
      const wifiCount = window.UwbDiscovery?.getWifiDevices?.().length || 0;
      const validEdges = (snapshot.edges || []).filter(e => distanceMatrix.valid(e, now));
      const activeMode = connectedPorts.some(p => p.mode === 'broadcast')
        ? 'Swarm 广播'
        : connectedPorts.some(p => p.mode === 'monitor')
          ? '纯监听'
          : connectedPorts.length ? 'NetLib / 待机' : '待机';
      refs.ports.textContent = String(connectedPorts.length);
      refs.wifi.textContent = String(wifiCount);
      refs.nodes.textContent = String(nodes.length);
      refs.edges.textContent = String(validEdges.length);
      refs.mode.textContent = activeMode;
      refs.recording.textContent = snapshot.recording?.error ? '异常' : (connectedPorts.length ? '采集中' : '就绪');

      grid.replaceChildren();
      if (!nodes.length) {
        grid.append(el('div', 'empty-state', '暂无已发现的 UWB 节点，请先扫描并连接串口'));
      } else {
        for (const n of nodes) {
          const id = String(n.id ?? n.nodeId ?? '');
          const card = el('article', 'overview-node-card');
          const head = el('div', 'overview-node-head');
          head.append(el('span', 'overview-node-id', `节点 ${id}`));
          const modeMap = { broadcast: 'Swarm 广播', monitor: '纯监听', stopped: 'NetLib/停止', fault: '故障' };
          const pill = el('span', `lab-status-pill${n.mode === 'fault' ? ' warn' : !n.active ? ' neutral' : ''}`,
            modeMap[n.mode] || '在线');
          head.append(pill);

          const meta = el('div', 'overview-node-meta');
          meta.append(
            el('span', '', `串口：${n.port || '无线节点'}`),
            el('span', '', `周期：${n.periodMs ? n.periodMs + ' ms' : '—'}`),
            el('span', '', `状态：${n.active ? '测距中' : '空闲'}`),
            el('span', '', `流控：${n.stream ? '开启' : '关闭'}`)
          );
          card.append(head, meta);
          grid.append(card);
        }
      }
    }

    if (swarmRefs) {
      const { refs, pill, svg, compText } = swarmRefs;
      const obsPort = connectedPorts.find(p => p.mode === 'broadcast' || p.mode === 'monitor') || connectedPorts[0];
      const edges = (obsPort?.matrixEdges || snapshot.edges || []).map(e => ({
        ...e,
        valid: distanceMatrix.valid(e, now)
      }));
      const validEdges = edges.filter(e => e.valid);
      const topoNodes = obsPort?.matrixNodes?.length ? obsPort.matrixNodes : nodes;
      const ownNode = obsPort?.model?.nodes?.get?.(obsPort.nodeId) || nodes.find(n => Number(n.id) === Number(obsPort?.nodeId));

      refs.nodes.textContent = String(topoNodes.length);
      refs.edges.textContent = String(validEdges.length);
      refs.period.textContent = ownNode?.periodMs ? `${ownNode.periodMs} ms` : '—';
      refs.format.textContent = obsPort?.telemetry === 'binary' ? 'Binary' : obsPort?.telemetry === 'text' ? 'Text' : '—';
      refs.scope.textContent = $('control-scope')?.value === 'connected' ? 'USB 已连接' : '无线全网';
      refs.updated.textContent = obsPort?.matrixUpdatedAt ? `${Math.max(0, Math.round((now - obsPort.matrixUpdatedAt) / 1000))} s 前` : '尚未更新';

      pill.className = `lab-status-pill${validEdges.length ? '' : ' neutral'}`;
      pill.textContent = validEdges.length ? `活跃 · ${validEdges.length} 条测距` : '等待广播测距';
      compText.textContent = `${topoNodes.length} 个节点 · ${validEdges.length} 条有效边`;
      renderTopologySvg(svg, topoNodes, edges, obsPort?.nodeId);
    }

    if (netlibRefs) {
      const { refs, portSelect, pill, svg, logBox } = netlibRefs;
      const nextKey = connectedPorts.map(p => `${p.path}:${p.nodeId || ''}`).join('|');
      if (nextKey !== netlibPortKey) {
        netlibPortKey = nextKey;
        const prevVal = portSelect.value;
        portSelect.replaceChildren(new Option('选择已连接串口', ''));
        for (const p of connectedPorts) {
          portSelect.add(new Option(`${p.path}${p.nodeId ? ` · ${p.nodeId}` : ''}`, p.path));
        }
        if (prevVal && [...portSelect.options].some(o => o.value === prevVal)) portSelect.value = prevVal;
        else if (connectedPorts[0]) portSelect.value = connectedPorts[0].path;
        window.UwbDropdowns?.refreshAll();
      }

      const activePort = connectedPorts.find(p => p.path === portSelect.value) || connectedPorts[0] || null;
      if (!activePort && netlibRefs.isPolling?.()) netlibRefs.stopPoll();
      else if (activePort) netlibRefs.onPortUpdate?.(activePort);
      const edges = (activePort?.matrixEdges || []).map(e => ({ ...e, valid: distanceMatrix.valid(e, now) }));
      const validEdges = edges.filter(e => e.valid);
      const topoNodes = activePort?.matrixNodes || [];

      refs.port.textContent = activePort ? activePort.path : '未选择';
      refs.selfId.textContent = activePort?.nodeId ? String(activePort.nodeId) : '—';
      refs.edges.textContent = String(validEdges.length);
      refs.rf.textContent = activePort?.mode === 'broadcast' ? 'Swarm 占用' : activePort ? 'NetLib 就绪' : '未连接';
      const newest = validEdges[validEdges.length - 1];
      refs.lastDist.textContent = newest ? `${Number(newest.distance).toFixed(3)} m` : '—';

      pill.className = `lab-status-pill${activePort?.mode === 'broadcast' ? ' warn' : validEdges.length ? '' : ' neutral'}`;
      pill.textContent = activePort?.mode === 'broadcast' ? '射频被 Swarm 占用' : validEdges.length ? '测距活跃' : '待机';

      renderTopologySvg(svg, topoNodes, edges, activePort?.nodeId);
      renderNetlibMatrix(activePort, positionsMap, now);

      const lines = (activePort?.lines || []).filter(l =>
        /^(?:目标|距离|\[测距\]|\[邻居\]|\[广播|\[拓扑\]|\[路由|路由表|拓扑|网络拓扑|已启用|已禁用|@SRV2_ERROR|未知指令|\{"self_addr":)/.test(String(l.text || '').trim()) ||
        l.direction === 'tx'
      ).slice(-40);
      refs.logs.textContent = `${lines.length} 条`;
      logBox.textContent = lines.length
        ? lines.map(l => `${l.direction === 'tx' ? '>' : '<'} ${l.text}`).join('\n')
        : '暂无 NetLib 测距或广播日志';
      logBox.scrollTop = logBox.scrollHeight;
    }
  }

  async function ensureSwarmStopped(snapshot) {
    if (!api) return;
    const activePaths = (snapshot?.ports || [])
      .filter(p => p.connected && (p.mode === 'broadcast' || p.mode === 'monitor'))
      .map(p => p.path);
    if (!activePaths.length) return;
    try {
      await api.control({ action: 'stop', scope: 'radio' });
    } catch {}
    for (const p of activePaths) {
      try { await api.send({ paths: [p], command: 'swarm stop', lineEnding: 'crlf' }); } catch {}
    }
  }

  window.UwbModesView = { mountOverview, mountSwarm, mountNetlib, render, ensureSwarmStopped };
})();
