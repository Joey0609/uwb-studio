'use strict';

/**
 * 二维协同定位引擎（融合论文基线算法）：
 * - Stage 1：稀疏加权 SMACOF + Huber-IRLS 静态几何种子恢复（支持缺边与 NLOS 抑制）
 * - Stage 2：手性保持逐边异步联合时空 MAP + 舒尔补边缘化航向可观性 + 严格因果前向预测评分 + 变化点历史降权
 * - Stage 2->3：Huber-IRLS 精度矩阵逆与解析终点雅可比映射导出 3(N-1) 维边缘化协方差 P_T（严格时间分区）
 * - Stage 3：统一 3(N-1) 维（5 节点为 12 维）二维集中式协同 ESKF（局部误差状态、NIS 卡方门限、Joseph 更新与重置雅可比）
 */
const {
  DEFAULT_HUBER_K,
  DEFAULT_SIGMA_RANGE,
  DEFAULT_SIGMA_INC,
  DEFAULT_CHIRALITY_AREA_RATIO,
  DEFAULT_SIGMA_GATE_DEG,
  DEFAULT_SCORE_GATE,
  DEFAULT_NIS_GATE,
  eye,
  zeros,
  transpose,
  mul,
  sym,
  rotate2D,
  symmetricEigen,
  choleskySafe,
  solveLinear,
  sparseSmacofHuber,
  evalHeadingObservability,
  detectInsTurnChangePoint,
  solveChiralityAsyncInit,
  computeHandoffCovariance,
  CooperativeEskf2D
} = require('./baseline-math.cjs');
const { UkfWindow } = require('./ukf-window.cjs');

const finitePosition = p => Array.isArray(p) && p.length >= 3 && p.slice(0, 3).every(Number.isFinite);
const pairKey = (a, b) => (Number(a) < Number(b) ? `${a}:${b}` : `${b}:${a}`);

/** @brief 初始化方向估计的默认运动阈值，单位米；不滤除原始坐标或累计位移。 */
const DEFAULT_MOTION_EPSILON_M = 1e-3;
/** @brief 设置初始化原点时，最新真实位置允许的最长电脑接收年龄，单位毫秒。 */
const ORIGIN_POSITION_MAX_AGE_MS = 1000;

/** 兼容旧版 mds(distances) 入口，底层切换为稀疏 SMACOF + Huber-IRLS。 */
function mds(distances, options = {}) {
  const n = distances.length;
  if (n < 3 || distances.some(r => r.length !== n)) {
    throw new Error('初始定位需要至少三个节点的有效距离矩阵');
  }
  const edges = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const v = distances[i][j];
      if (Number.isFinite(v) && v >= 0) edges.push({ i, j, d: v });
    }
  }
  return sparseSmacofHuber(n, edges, options);
}

/** 兼容旧版同步帧初始化入口：转为异步边列表并调用手性保持联合 MAP。 */
function initializeMoving(base, frames, options = {}) {
  const n = base.length;
  if (frames.length < 2) throw new Error('尚无移动时间组');
  const origins = frames[0].raw.map(p => p.slice());
  const samples = [];
  for (let f = 1; f < frames.length; f++) {
    const tUs = f * 500000;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const d = frames[f].distances[i][j];
        if (Number.isFinite(d) && d > 0) {
          samples.push({ i, j, distance: d, pa: frames[f].raw[i], pb: frames[f].raw[j], t_us: tUs, ta_us: tUs, tb_us: tUs });
        }
      }
    }
  }
  const res = solveChiralityAsyncInit(base, origins, samples, options);
  const history = frames.map(fr =>
    res.initial.map((r, i) => {
      const delta = rotate2D([fr.raw[i][0] - origins[i][0], fr.raw[i][1] - origins[i][1]], i === 0 ? 0 : res.angles[i]);
      return [r[0] + delta[0], r[1] + delta[1]];
    })
  );
  return { ...res, history };
}

/** 兼容旧版 initializeAsync 导出：内部执行手性保持逐边异步联合 MAP。 */
function initializeAsync(base, origins, samples, options = {}) {
  return solveChiralityAsyncInit(base, origins, samples, options);
}

/** 兼容旧版 ukf 导出（供外部独立单步调用兼容），主流程 Stage 3 已全面切换为 CooperativeEskf2D。 */
function ukf(previous, covariance, displacement, edges, e1 = 0.10, e2 = 0.20) {
  const N = previous.length;
  const n = N - 1;
  const xInit = [];
  for (let k = 0; k < n; k++) xInit.push(previous[k + 1][0] - previous[0][0]);
  for (let k = 0; k < n; k++) xInit.push(previous[k + 1][1] - previous[0][1]);
  for (let k = 0; k < n; k++) xInit.push(0);
  const P0 = covariance && covariance.length === 3 * n ? covariance : eye(3 * n, e1 * e1);
  const filter = new CooperativeEskf2D(xInit, P0, previous[0], { sigmaRange: e2, sigmaInc: e1 });
  filter.predict(displacement, 1.0);
  for (const [a, b, d, oa = [0, 0], ob = [0, 0]] of edges) {
    filter.updateRange(a, b, d, oa, ob);
  }
  const { positions } = filter.getPositionsAndHeadings();
  return { positions, covariance: filter.P };
}

class Localization {
  constructor(options = {}) {
    this.options = {
      alignment_us: 250000,
      maxAlignmentError_us: 1000,
      fitInterval_us: 250000,
      fitBudget_ms: 80,
      maxSamples: 1500,
      maxTrail: 2000,
      maxNodes: 21,
      motionEpsilon_m: DEFAULT_MOTION_EPSILON_M,
      sigmaRange: DEFAULT_SIGMA_RANGE,
      sigmaInc: DEFAULT_SIGMA_INC,
      huberK: DEFAULT_HUBER_K,
      chiralityAreaRatio: DEFAULT_CHIRALITY_AREA_RATIO,
      sigmaGateDeg: DEFAULT_SIGMA_GATE_DEG,
      scoreGate: DEFAULT_SCORE_GATE,
      nisGate: DEFAULT_NIS_GATE,
      lockStaticNodes: true,
      strictAlignment: false,
      allowUnmappedReceiveTime: false,
      lightIngest: false,
      ...options
    };
    this.source = null;
    this.reset();
  }

  setOptions(opts = {}) {
    if (!opts || typeof opts !== 'object') return this.snapshot();
    const clamp = (v, min, max, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, n)) : fallback;
    };
    this.options.sigmaRange = clamp(opts.sigmaRange, 0.01, 10, this.options.sigmaRange);
    this.options.sigmaInc = clamp(opts.sigmaInc, 0.0001, 5, this.options.sigmaInc);
    this.options.huberK = clamp(opts.huberK, 0.3, 10, this.options.huberK);
    this.options.nisGate = clamp(opts.nisGate, 1, 100, this.options.nisGate);
    this.options.sigmaGateDeg = clamp(opts.sigmaGateDeg, 5, 180, this.options.sigmaGateDeg);
    if (typeof opts.lockStaticNodes === 'boolean') {
      this.options.lockStaticNodes = opts.lockStaticNodes;
    }
    if (opts.alignmentMs !== undefined) {
      this.options.alignment_us = Math.round(clamp(opts.alignmentMs, 20, 2000, this.options.alignment_us / 1000) * 1000);
    }
    if (this.eskf) {
      this.eskf.sigmaRange = this.options.sigmaRange;
      this.eskf.V = this.options.sigmaRange * this.options.sigmaRange;
      this.eskf.sigmaInc = this.options.sigmaInc;
      this.eskf.nisGate = this.options.nisGate;
      this.eskf.lockStaticNodes = this.options.lockStaticNodes;
      const s2 = this.options.sigmaInc * this.options.sigmaInc;
      for (let axis = 0; axis < 2; axis++) {
        const off = axis * this.eskf.n;
        for (let i = 0; i < this.eskf.n; i++) {
          for (let j = 0; j < this.eskf.n; j++) {
            this.eskf.Qworld[off + i][off + j] = s2 * (i === j ? 2 : 1);
          }
        }
      }
      this.eskf.Q = sym(mul(mul(transpose(this.eskf.T), this.eskf.Qworld), this.eskf.T));
    }
    return this.snapshot();
  }

  reset() {
    this.stage = 1;
    this.nodeMap = new Map();
    /** 静止阶段未收到真实位置、带入阶段2后仍使用默认(0,0,0)的节点；收到真实位置后移除。 */
    this.defaultZeroNodes = new Set();
    /** 本次实验自初始化以来出现过有效非零惯导位移的节点集合。 */
    this.movedNodes = new Set();
    this.edgeMap = new Map();
    this.last = new Map();
    this.endpointBoots = new Map();
    this.endpointEpochs = new Map();
    this.observerBoot = null;
    this.blocked = false;
    this.correctionPaused = false;
    this.samples = [];
    this.lastPreqIndex = 0;
    this.prequentialState = { blocks: 0, edges: 0, sumGap: 0 };
    this.preview = null;
    this.baseline = null;
    this.fit = null;
    this.lastFitTime = -Infinity;
    this.handoff = null;
    this.handoffTime_us = -Infinity;
    this.eskf = null;
    this.P = null;
    this.previousRaw = null;
    this.previousRawTimes = null;
    this.clock = null;
    this.pendingStage3Ranges = [];
    this.ukfWindow = new UkfWindow();
    this.diagnostics = {
      algorithm: 'Chirality-Preserving Async Init + 3(N-1)D Cooperative ESKF',
      ukfUpdates: 0,
      eskfUpdates: 0,
      eskfPredictSteps: 0,
      eskfRangeAccepted: 0,
      eskfRangeRejected: 0,
      eskfAcceptRate: null,
      eskfMeanAcceptedNis: null,
      eskfNisGate: this.options.nisGate,
      skippedUkfWindows: 0,
      ukfPendingEdges: 0,
      ukfPendingSamples: 0,
      lastUkfEdges: [],
      accepted: 0,
      stale: 0,
      invalid: 0,
      unaligned: 0,
      initialPositionReady: false,
      previewUpdates: 0,
      approximateUpdates: 0,
      legacyFrameUpdates: 0,
      positionUpdates: 0,
      alignment: '尚未定位',
      strictAlignment: this.options.strictAlignment,
      initializationSamples: 0,
      retainedSamples: 0,
      discardedSamples: 0,
      observable: false,
      seedMethod: null,
      missingEdges: 0,
      sigmaThetaMaxDeg: null,
      costGap: null,
      chiralityAreaRatio: null,
      prequentialBlocks: 0,
      prequentialEdges: 0,
      prequentialScore: 0,
      changePointDetected: false,
      handoffStatus: null,
      model: '等待有效位置输入',
      alignment_us: this.options.alignment_us,
      lastError: null
    };
    return this.snapshot();
  }

  selectSource(path) {
    const source = path == null ? null : String(path);
    if (source !== this.source) {
      this.source = source;
      this.reset();
    }
    return this.snapshot();
  }

  _node(id) {
    id = Number(id) >>> 0;
    if (!this.nodeMap.has(id)) {
      this.nodeMap.set(id, { id, raw: [0, 0, 0], rawTime: null, rawReceivedAt: null, position: null, rawTrail: [], trail: [] });
    }
    return this.nodeMap.get(id);
  }

  _ids() {
    return [...this.nodeMap.keys()].sort((a, b) => a - b);
  }

  /** 收集当前有效无向边（支持稀疏缺边，不再要求完整距离矩阵）。 */
  _sparseEdges(ids, means = true, map = this.edgeMap) {
    const edges = [];
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const e = map.get(pairKey(ids[i], ids[j]));
        const v = e && (means ? e.sum / e.count : e.distance);
        if (e && Number.isFinite(v) && v >= 0) {
          edges.push({ i, j, d: v });
        }
      }
    }
    return edges;
  }

  _push(node, key, p) {
    node[key].push(p.slice());
    if (node[key].length > this.options.maxTrail) node[key].shift();
  }

  _result() {
    return this.options.lightIngest
      ? { stage: this.stage, canAdvance: !this.blocked && (this.stage === 1 ? !!this.preview : this.stage === 2 && !!this.fit?.observable) }
      : this.snapshot();
  }

  _clearStaticPreview() {
    this.preview = null;
    this.diagnostics.initialPositionReady = false;
    for (const node of this.nodeMap.values()) node.position = null;
  }

  /** Stage 1：每条有效新距离累计均值后执行稀疏 SMACOF + Huber-IRLS 恢复初始几何种子。 */
  _refreshStaticPreview() {
    if (this.stage !== 1) return;
    this._clearStaticPreview();
    const ids = this._ids();
    if (ids.length < 3) {
      this.diagnostics.model = '等待至少 3 个节点接入';
      this.diagnostics.lastError = null;
      return;
    }
    const edges = this._sparseEdges(ids, true);
    if (edges.length < 2 * ids.length - 3) {
      this.diagnostics.model = `等待连通刚性拓扑（${edges.length}/${2 * ids.length - 3} 边）`;
      this.diagnostics.lastError = null;
      return;
    }
    try {
      const base = sparseSmacofHuber(ids.length, edges, {
        huberK: this.options.huberK,
        sigmaRange: this.options.sigmaRange,
        robust: true
      });
      this.preview = { ids, ...base };
      ids.forEach((id, i) => {
        this.nodeMap.get(id).position = [...base.positions[i], 0];
      });
      this.diagnostics.initialPositionReady = true;
      this.diagnostics.previewUpdates++;
      this.diagnostics.seedMethod = base.method;
      this.diagnostics.missingEdges = base.missingEdges;
      this.diagnostics.model = base.complete
        ? '稀疏加权 SMACOF + Huber-IRLS（完整拓扑）'
        : `稀疏加权 SMACOF + Huber-IRLS（缺 ${base.missingEdges} 边）`;
      this.diagnostics.lastError = null;
    } catch (error) {
      this.diagnostics.lastError = error.message;
      this.diagnostics.model = '等待有效距离几何';
    }
  }

  _markApproximation(legacy, packetMs = false) {
    this.diagnostics.approximateUpdates++;
    if (legacy) this.diagnostics.legacyFrameUpdates++;
    this.diagnostics.alignment = packetMs
      ? '广播包毫秒级近似对齐'
      : this.options.allowUnmappedReceiveTime === true
        ? '接收时刻近似（跳过时钟检查）'
        : this.diagnostics.legacyFrameUpdates
          ? '旧记录同帧近似'
          : '接收时刻近似对齐';
  }

  _receiveClockUsable(event) {
    if (event.protocolVersion === 2) {
      return event.time_basis === 'packet_ms' && event.quality === 'receive' && event.compat_usable === true;
    }
    if (event.protocolVersion !== undefined && event.protocolVersion !== 1) return false;
    return (event.clock_ready === true && event.compat_usable === true) || this.options.allowUnmappedReceiveTime === true;
  }

  /**
   * 将从静止阶段默认带入(0,0,0)且尚未收到真实位置的节点端点补成(0,0,0)与同步时刻；
   * 若该节点后续发来真实位置，则保留其真实坐标。
   */
  _withDefaultEndpoints(event) {
    if (this.stage < 2 || !this.defaultZeroNodes.size) return event;
    const fa = this.defaultZeroNodes.has(event.a) && !finitePosition(event.pa);
    const fb = this.defaultZeroNodes.has(event.b) && !finitePosition(event.pb);
    if (!fa && !fb) return event;
    return {
      ...event,
      pa: fa ? [0, 0, 0] : event.pa,
      pb: fb ? [0, 0, 0] : event.pb,
      ta_us: fa ? event.t_us : event.ta_us,
      tb_us: fb ? event.t_us : event.tb_us,
      compat_usable: event.compat_usable === true || ((fa || finitePosition(event.pa)) && (fb || finitePosition(event.pb)))
    };
  }

  _alignment(event) {
    const timesValid = Number.isFinite(event.ta_us) && Number.isFinite(event.tb_us) &&
      event.ta_us >= 0 && event.tb_us >= 0 &&
      Math.abs(event.ta_us - event.t_us) <= this.options.alignment_us &&
      Math.abs(event.tb_us - event.t_us) <= this.options.alignment_us;
    if (event.protocolVersion === 2) {
      const approximate = !this.options.strictAlignment && timesValid && this._receiveClockUsable(event) &&
        finitePosition(event.pa) && finitePosition(event.pb);
      if (approximate) this._markApproximation(false, true);
      return approximate;
    }
    if (event.protocolVersion !== undefined && event.protocolVersion !== 1) return false;
    const aligned = event.quality === 'aligned' && timesValid &&
      Number.isFinite(event.error_us) && event.error_us >= 0 && event.error_us <= this.options.maxAlignmentError_us;
    const approximate = !this.options.strictAlignment && timesValid && this._receiveClockUsable(event) &&
      ['receive', 'mapped'].includes(event.quality);
    const legacy = !this.options.strictAlignment && timesValid && event.legacy_frame === true && event.quality === 'receive';
    if (approximate || legacy) this._markApproximation(legacy);
    else if (aligned && this.diagnostics.approximateUpdates === 0) this.diagnostics.alignment = '测距采样时刻对齐';
    return aligned || approximate || legacy;
  }

  _bootCheck(event, pairs, epochs = []) {
    if (this.source && event.observer !== this.source) return false;
    if (!this.source) this.source = event.observer || null;
    if (this.blocked) return false;
    if (this.observerBoot === null) this.observerBoot = event.boot || 0;
    else if (this.observerBoot !== (event.boot || 0)) {
      this.blocked = true;
      this.diagnostics.lastError = '观察节点已重启，请重置定位';
      return false;
    }
    for (const [id, boot] of pairs) {
      if (Number.isFinite(boot)) {
        if (this.endpointBoots.has(id) && this.endpointBoots.get(id) !== boot) {
          this.blocked = true;
          this.diagnostics.lastError = '端点节点已重启，位置零点变化，请重置定位';
          return false;
        }
        this.endpointBoots.set(id, boot);
      }
    }
    for (const [id, epoch] of epochs) {
      if (Number.isInteger(epoch) && epoch >= 0 && epoch <= 65535) {
        if (this.endpointEpochs.has(id) && this.endpointEpochs.get(id) !== epoch) {
          this.blocked = true;
          this.diagnostics.sourceEpochChanges = (this.diagnostics.sourceEpochChanges || 0) + 1;
          this.diagnostics.lastError = '外部位置来源代次已变化，坐标零点可能重置，请重置定位';
          return false;
        }
        this.endpointEpochs.set(id, epoch);
      }
    }
    return true;
  }

  ingestDistance(event, nowMs = Date.now(), replaceFallback = false) {
    if (this.stage !== 1 || this.blocked || !event || (this.source && event.observer !== this.source)) return this._result();
    const { a, b, distance } = event;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0 || a >= 0xffffffff || b >= 0xffffffff || a === b || !Number.isFinite(distance) || distance < 0) {
      this.diagnostics.invalid++;
      return this._result();
    }
    const extra = [a, b].filter(id => !this.nodeMap.has(id)).length;
    if (this.nodeMap.size + extra > this.options.maxNodes) {
      this.diagnostics.invalid++;
      return this._result();
    }
    if (!this.source) this.source = event.observer || null;
    this._node(a);
    this._node(b);
    const key = pairKey(a, b);
    let edge = this.edgeMap.get(key);
    if (!edge) {
      edge = { a: Math.min(a, b), b: Math.max(a, b), distance, sum: 0, count: 0, t_us: 0 };
      this.edgeMap.set(key, edge);
    }
    if (replaceFallback) { edge.sum = 0; edge.count = 0; }
    edge.distance = distance;
    edge.sum += distance;
    edge.count++;
    edge.receivedAt = nowMs;
    this.diagnostics.distanceUpdates = (this.diagnostics.distanceUpdates || 0) + 1;
    this._refreshStaticPreview();
    return this._result();
  }

  ingest(event, nowMs = Date.now(), { countDistance = true } = {}) {
    if (this.stage === 3 && this.correctionPaused) return this._result();
    if (!event || !Number.isInteger(event.a) || !Number.isInteger(event.b) || event.a < 0 || event.b < 0 || event.a > 0xffffffff || event.b > 0xffffffff || event.a === event.b || !(event.distance >= 0) || !Number.isFinite(event.distance) || !Number.isFinite(event.t_us) || event.t_us < 0) {
      this.diagnostics.invalid++;
      return this._result();
    }
    const extra = [event.a, event.b].filter(id => !this.nodeMap.has(id)).length;
    if (this.nodeMap.size + extra > this.options.maxNodes) {
      this.diagnostics.invalid++;
      this.diagnostics.lastError = `超过节点容量 ${this.options.maxNodes}`;
      return this._result();
    }
    if (!this._bootCheck(event, [[event.a, event.a_boot], [event.b, event.b_boot]], [[event.a, event.a_epoch], [event.b, event.b_epoch]])) {
      return this._result();
    }
    if (this.stage === 3) this.tick(nowMs);
    const key = pairKey(event.a, event.b);
    const clock = `${event.observer || ''}:${event.boot || 0}:${key}`;
    const last = this.last.get(clock);
    if (last !== undefined && event.t_us <= last) {
      this.diagnostics.stale++;
      return this._result();
    }
    this.last.set(clock, event.t_us);
    if (this.last.size > 4096) this.last.delete(this.last.keys().next().value);
    this.diagnostics.accepted++;

    const a = this._node(event.a);
    const b = this._node(event.b);
    const realA = finitePosition(event.pa);
    const realB = finitePosition(event.pb);
    event = this._withDefaultEndpoints(event);
    let edge = this.edgeMap.get(key);
    if (!edge) {
      edge = { a: Math.min(event.a, event.b), b: Math.max(event.a, event.b), distance: event.distance, sum: 0, count: 0, t_us: event.t_us };
      this.edgeMap.set(key, edge);
    }
    edge.distance = event.distance;
    edge.t_us = event.t_us;
    if (this.stage === 1 && countDistance) { edge.sum += event.distance; edge.count++; }

    const afterOrigin = !this.baseline || [event.t_us, event.ta_us, event.tb_us].every(t => t > this.baseline.startTime_us);
    const aligned = this._alignment(event);
    if (!aligned) this.diagnostics.unaligned++;

    for (const [node, p, t, isReal] of [[a, event.pa, event.ta_us, realA], [b, event.pb, event.tb_us, realB]]) {
      if (isReal && afterOrigin && finitePosition(p) && Number.isFinite(t) && (node.rawTime === null || t > node.rawTime)) {
        this.defaultZeroNodes.delete(node.id);
        node.raw = p.slice(0, 3);
        node.rawTime = t;
        node.rawReceivedAt = nowMs;
        this._push(node, 'rawTrail', node.raw);
      }
    }

    if (this.stage === 1) this._refreshStaticPreview();
    if (this.stage === 2) {
      if (!afterOrigin) this.diagnostics.preOriginSamples = (this.diagnostics.preOriginSamples || 0) + 1;
      else if (aligned && finitePosition(event.pa) && finitePosition(event.pb)) this._collect(event);
      else this.diagnostics.lastError = aligned ? '缺少有效双端位置' : '位置与测距时刻未满足当前对齐条件';
      this._updateMovingPreview();
    }
    if (this.stage === 3 && afterOrigin && aligned && finitePosition(event.pa) && finitePosition(event.pb)) {
      // 严格时间分区：后端 ESKF 仅消费 t > t_ho 的测距观测
      if (event.t_us > this.handoffTime_us) {
        this._queueCorrection(event);
      }
    }
    return this._result();
  }

  ingestPosition(event, nowMs = Date.now()) {
    if (this.stage === 3 && this.correctionPaused) return this._result();
    const p = event?.position || event?.p || (event && [event.x, event.y, event.z]);
    const id = event?.node;
    const t = event?.t_us;
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff || !finitePosition(p) || !Number.isFinite(t) || t < 0) {
      this.diagnostics.invalid++;
      return this._result();
    }
    if (!this.nodeMap.has(id) && this.nodeMap.size >= this.options.maxNodes) {
      this.diagnostics.invalid++;
      return this._result();
    }
    if (!this._bootCheck(event, [[id, event.node_boot]], [[id, event.source_epoch]])) return this._result();
    if (this.stage === 3) this.tick(nowMs);
    const key = `pos:${event.observer || ''}:${event.boot || 0}:${id}`;
    const last = this.last.get(key);
    if (last && last.node_boot !== (event.node_boot || 0)) {
      this.diagnostics.lastError = '节点位置输入已重新启动，请重置定位';
      return this._result();
    }
    if (last && t <= last.t) {
      this.diagnostics.stale++;
      return this._result();
    }
    this.last.set(key, { t, node_boot: event.node_boot || 0 });
    if (this.last.size > 4096) this.last.delete(this.last.keys().next().value);
    this.diagnostics.positionUpdates++;

    if (this.baseline && t <= this.baseline.startTime_us) {
      this.diagnostics.preOriginSamples = (this.diagnostics.preOriginSamples || 0) + 1;
      return this._result();
    }
    const node = this._node(id);
    if (node.rawTime === null || t > node.rawTime) {
      this.defaultZeroNodes.delete(id);
      node.raw = p.slice();
      node.rawTime = t;
      node.rawReceivedAt = nowMs;
      this._push(node, 'rawTrail', p);
    }
    if (this.stage === 1 && this.preview && !this.preview.ids.includes(id)) this._refreshStaticPreview();
    if (this.stage === 2) this._updateMovingPreview();
    if (this.stage !== 3) return this._result();

    const packetMs = event.protocolVersion === 2;
    const oldProtocol = event.protocolVersion === undefined || event.protocolVersion === 1;
    const approximate = !this.options.strictAlignment && this._receiveClockUsable(event) && ['receive', 'mapped'].includes(event.quality);
    const strict = oldProtocol && event.quality === 'aligned';
    const legacy = oldProtocol && !this.options.strictAlignment && event.legacy_frame === true && event.quality === 'receive';
    if (!strict && !approximate && !legacy) {
      this.diagnostics.unaligned++;
      return this._result();
    }
    if (approximate || legacy) this._markApproximation(legacy, packetMs);
    const ids = this.baseline.ids;
    const index = ids.indexOf(id);
    const clock = `${event.observer || ''}:${event.boot || 0}`;
    if (index < 0 || clock !== this.clock) {
      this.diagnostics.lastError = '位置源或节点集合已变化，请重置定位';
      return this._result();
    }
    this.ukfWindow.position(index, p, t);
    return this._result();
  }

  _collect(event) {
    const clock = `${event.observer || ''}:${event.boot || 0}`;
    if (this.clock && this.clock !== clock) return;
    this.clock = clock;
    const ids = this.baseline.ids;
    const i = ids.indexOf(event.a);
    const j = ids.indexOf(event.b);
    if (i < 0 || j < 0) {
      this.diagnostics.lastError = '发现新节点，需重置后重新建立拓扑';
      return;
    }
    if (this.baseline.origins.some(p => !p)) {
      this.diagnostics.lastError = '缺少有效节点位置基准';
      return;
    }
    if (event.ta_us < this.baseline.originTimes[i] || event.tb_us < this.baseline.originTimes[j]) {
      this.diagnostics.preOriginSamples = (this.diagnostics.preOriginSamples || 0) + 1;
      return;
    }
    this.samples.push({
      i, j,
      distance: event.distance,
      pa: event.pa.slice(),
      pb: event.pb.slice(),
      t_us: event.t_us,
      ta_us: event.ta_us,
      tb_us: event.tb_us
    });
    this.diagnostics.initializationSamples++;
    if (this.samples.length > this.options.maxSamples) {
      this.samples.shift();
      this.lastPreqIndex = Math.max(0, this.lastPreqIndex - 1);
      this.diagnostics.discardedSamples++;
    }
    this.diagnostics.retainedSamples = this.samples.length;
    if (this.samples.length < Math.max(ids.length, 3 * (ids.length - 1))) return;
    if (event.t_us - this.lastFitTime < this.options.fitInterval_us) return;
    this.lastFitTime = event.t_us;
    this._fit();
  }

  _updateMovingPreview() {
    if (this.stage !== 2 || !this.fit || !this.baseline) return;
    this.baseline.ids.forEach((id, k) => {
      const node = this.nodeMap.get(id);
      const origin = this.baseline.origins[k];
      if (!node?.raw || !origin) return;
      const d = rotate2D([node.raw[0] - origin[0], node.raw[1] - origin[1]], k === 0 ? 0 : this.fit.angles[k]);
      node.position = [this.fit.initial[k][0] + d[0], this.fit.initial[k][1] + d[1], 0];
    });
  }

  /** Stage 2：手性保持逐边异步联合 MAP + 舒尔补可观性 + 因果前向评分 + 惯导变化点降权。 */
  _fit() {
    const ids = this.baseline.ids;
    if (this.samples.length < ids.length) return;
    try {
      const started = Date.now();
      const newSamples = this.samples.slice(this.lastPreqIndex);
      this.fit = solveChiralityAsyncInit(
        this.baseline.positions,
        this.baseline.origins,
        this.samples,
        {
          previous: this.fit,
          referenceTriangle: this.baseline.referenceTriangle,
          prequentialState: this.prequentialState,
          newSamples,
          sigmaRange: this.options.sigmaRange,
          huberK: this.options.huberK,
          chiralityAreaRatio: this.options.chiralityAreaRatio,
          sigmaGateDeg: this.options.sigmaGateDeg,
          scoreGate: this.options.scoreGate,
          deadline: started + this.options.fitBudget_ms,
          motionEpsilon_m: this.options.motionEpsilon_m
        }
      );
      this.prequentialState = {
        blocks: this.fit.prequential.blocks,
        edges: this.fit.prequential.edges,
        sumGap: this.fit.prequential.sumGap
      };
      this.lastPreqIndex = this.samples.length;

      this.diagnostics.fitDuration_ms = Date.now() - started;
      this.diagnostics.fitCost = this.fit.cost;
      this.diagnostics.observable = this.fit.observable;
      this.diagnostics.spectrum = this.fit.spectrum;
      this.diagnostics.sigmaThetaMaxDeg = this.fit.sigmaThetaMaxDeg;
      this.diagnostics.costGap = this.fit.costGap;
      this.diagnostics.chiralityAreaRatio = this.fit.chiralityAreaRatio;
      this.diagnostics.prequentialBlocks = this.fit.prequential.blocks;
      this.diagnostics.prequentialEdges = this.fit.prequential.edges;
      this.diagnostics.prequentialScore = this.fit.prequential.meanScore;
      this.diagnostics.changePointDetected = this.fit.changePoint.detected;
      this.diagnostics.activeParameters = this.fit.activeParameters.length;
      this.diagnostics.orientationUnknown = ids.filter((_, i) => !this.fit.orientationKnown[i]);
      this.diagnostics.referenceGauge = '规范固定（节点1作原点与零航向基准）';
      this.diagnostics.model = '稀疏 SMACOF-Huber + 手性保持异步 MAP + 协同 ESKF';
      this.diagnostics.lastError = this.fit.observable
        ? null
        : `未决（σ_θ,max=${Number.isFinite(this.fit.sigmaThetaMaxDeg) ? this.fit.sigmaThetaMaxDeg.toFixed(1) + '°' : '∞'}，等待转向激励或前向证据）`;

      this.previousRaw = ids.map(id => this.nodeMap.get(id).raw.slice());
      this.previousRawTimes = ids.map(id => this.nodeMap.get(id).rawTime);
      this._updateMovingPreview();
    } catch (error) {
      this.diagnostics.lastError = error.message;
    }
  }

  /** Stage 3：记录异步测距边（保留原始逐边样本，供协同 ESKF 逐边卡方更新）。 */
  _queueCorrection(event) {
    if (this.correctionPaused) return;
    const ids = this.baseline.ids;
    const i = ids.indexOf(event.a);
    const j = ids.indexOf(event.b);
    if (i < 0 || j < 0) {
      this.diagnostics.lastError = '发现新节点，需重置后重新建立拓扑';
      return;
    }
    if (`${event.observer || ''}:${event.boot || 0}` !== this.clock) {
      this.diagnostics.lastError = '观察端时钟域已变化，需重置定位';
      return;
    }
    this.ukfWindow.position(i, event.pa, event.ta_us);
    this.ukfWindow.position(j, event.pb, event.tb_us);
    if (event.distance === 0) {
      this.diagnostics.zeroRangesNotFused = (this.diagnostics.zeroRangesNotFused || 0) + 1;
      return;
    }
    this.ukfWindow.add(i, j, event);
    this.pendingStage3Ranges.push({
      i, j,
      distance: event.distance,
      pa: event.pa.slice(),
      pb: event.pb.slice(),
      t_us: event.t_us,
      ta_us: event.ta_us,
      tb_us: event.tb_us
    });
    this.diagnostics.ukfPendingEdges = this.ukfWindow.edges.size;
    this.diagnostics.ukfPendingSamples = this.pendingStage3Ranges.length;
  }

  /** Stage 3 定时结算：用 3(N-1) 维协同 ESKF 执行惯导增量预测与逐边异步卡方门限更新。 */
  tick(nowMs = Date.now()) {
    if (this.stage !== 3 || this.blocked || this.correctionPaused || !this.eskf) return this._result();
    const batch = this.ukfWindow.take(nowMs);
    if (!batch) return this._result();
    const pendingRanges = this.pendingStage3Ranges.splice(0);
    this.diagnostics.ukfPendingEdges = 0;
    this.diagnostics.ukfPendingSamples = 0;
    this.diagnostics.skippedUkfWindows += batch.windows - (pendingRanges.length ? 1 : 0);
    if (!pendingRanges.length) return this._result();

    const ids = this.baseline.ids;
    const raw = this.previousRaw.map(p => p.slice());
    const times = this.previousRawTimes.slice();
    for (const [i, value] of batch.positions) {
      if (value.t_us > times[i]) {
        raw[i] = value.position.slice();
        times[i] = value.t_us;
      }
    }

    // 1. 局部伪导航系步进位移增量（供 ESKF 右局部误差状态预测）
    const uLocal = raw.map((p, i) => [p[0] - this.previousRaw[i][0], p[1] - this.previousRaw[i][1]]);
    const zeroFlags = ids.map(id => this.defaultZeroNodes.has(id));
    ids.forEach((id, i) => {
      if (zeroFlags[i]) return;
      const origin = this.baseline?.origins?.[i];
      const dispFromOrigin = origin ? Math.hypot(raw[i][0] - origin[0], raw[i][1] - origin[1]) : 0;
      const stepDisp = Math.hypot(uLocal[i][0], uLocal[i][1]);
      if (dispFromOrigin >= this.options.motionEpsilon_m || stepDisp >= this.options.motionEpsilon_m) {
        this.movedNodes.add(id);
      }
    });
    const lockedMask = ids.map(id => this.options.lockStaticNodes && !this.movedNodes.has(id));
    const dtSec = Math.max(0.01, (batch.endMs - batch.startMs) / 1000);
    const noiseScale = Math.max(1, Math.round(dtSec * 100)); // 对应 100 Hz 惯导增量累积方差

    try {
      this.eskf.predict(uLocal, noiseScale, zeroFlags, lockedMask);

      // 2. 按物理采样时间戳逐边执行标量卡方门限（NIS <= 6.635）与 Joseph 更新
      pendingRanges.sort((a, b) => a.t_us - b.t_us);
      for (const e of pendingRanges) {
        const headings = this.eskf.getPositionsAndHeadings().headings;
        const offI = rotate2D([e.pa[0] - raw[e.i][0], e.pa[1] - raw[e.i][1]], headings[e.i]);
        const offJ = rotate2D([e.pb[0] - raw[e.j][0], e.pb[1] - raw[e.j][1]], headings[e.j]);
        this.eskf.updateRange(e.i, e.j, e.distance, offI, offJ);
      }

      const { positions, headings } = this.eskf.getPositionsAndHeadings();
      this.P = this.eskf.P;
      this.previousRaw = raw;
      this.previousRawTimes = times;
      this.ukfWindow.positions.clear();

      // 同步更新在线修正后的航向与节点轨迹
      if (this.fit) this.fit.angles = headings.slice();
      ids.forEach((id, i) => {
        const node = this.nodeMap.get(id);
        node.position = [positions[i][0], positions[i][1], 0];
        this._push(node, 'trail', node.position);
      });

      this.diagnostics.ukfUpdates++;
      this.diagnostics.eskfUpdates++;
      this.diagnostics.eskfPredictSteps = this.eskf.stats.predictSteps;
      this.diagnostics.eskfRangeAccepted = this.eskf.stats.rangeAccepted;
      this.diagnostics.eskfRangeRejected = this.eskf.stats.rangeRejected;
      this.diagnostics.eskfAcceptRate = this.eskf.stats.rangeTotal > 0
        ? this.eskf.stats.rangeAccepted / this.eskf.stats.rangeTotal
        : null;
      this.diagnostics.eskfMeanAcceptedNis = this.eskf.stats.rangeAccepted > 0
        ? this.eskf.stats.nisSumAccepted / this.eskf.stats.rangeAccepted
        : null;
      this.diagnostics.lastError = null;
      this.diagnostics.lastUkfWindow_ms = [batch.startMs, batch.endMs];
      this.diagnostics.lastUkfEdges = batch.edges.map(e => ({
        a: ids[e.i], b: ids[e.j], distance: e.distance, count: e.count, t_us: e.t_us, ta_us: e.ta_us, tb_us: e.tb_us
      }));
      this.diagnostics.lateRangeUpdates = (this.diagnostics.lateRangeUpdates || 0) +
        pendingRanges.filter(e => e.ta_us < times[e.i] || e.tb_us < times[e.j]).length;
    } catch (error) {
      this.diagnostics.lastError = `协同 ESKF 未更新：${error.message}`;
    }
    return this._result();
  }

  advance(nowMs = Date.now(), options = {}) {
    if (this.blocked) return this.snapshot();
    if (this.stage === 1 && this.preview) {
      const base = this.preview;
      const ids = base.ids.slice();
      const nodes = ids.map(id => this.nodeMap.get(id));
      /** 静止阶段未收到真实位置（rawTime为空）的节点，将默认(0,0,0)带入初始位置阶段；收到过位置但无效的节点仍然报错。 */
      const carriedZero = nodes.filter(node => node.rawTime === null);
      const missing = nodes.filter(node => !carriedZero.includes(node) && (!finitePosition(node.raw) || !Number.isFinite(node.rawTime)));
      if (missing.length) {
        throw Error(`节点 ${missing.map(node => node.id).join('、')} 尚未收到有效位置，无法设置惯导原点`);
      }
      const expired = nodes.filter(node =>
        !carriedZero.includes(node) && (!Number.isFinite(nowMs) || !Number.isFinite(node.rawReceivedAt) ||
        nowMs < node.rawReceivedAt || nowMs - node.rawReceivedAt > ORIGIN_POSITION_MAX_AGE_MS)
      );
      if (expired.length) {
        throw Error(`节点 ${expired.map(node => node.id).join('、')} 位置已过期或接收时间无效，请等待新位置后设置惯导原点`);
      }
      const startTime_us = Math.max(0, ...nodes.filter(node => !carriedZero.includes(node)).map(node => node.rawTime),
        ...[...this.edgeMap.values()].map(edge => edge.t_us));
      for (const node of carriedZero) {
        node.raw = [0, 0, 0];
        node.rawTime = startTime_us;
        node.rawReceivedAt = nowMs;
        this.defaultZeroNodes.add(node.id);
      }
      this.diagnostics.assumedZeroNodes = carriedZero.map(node => node.id);
      this.baseline = {
        ids,
        distances: base.distances.map(row => row.slice()),
        positions: base.positions.map(p => p.slice()),
        eigenvalues: base.eigenvalues.slice(),
        thirdDimension: base.thirdDimension,
        referenceTriangle: base.referenceTriangle.slice(),
        referenceArea: base.referenceArea,
        origins: nodes.map(node => node.raw.slice()),
        originTimes: nodes.map(node => node.rawTime),
        startTime_us
      };
      this.samples = [];
      this.lastPreqIndex = 0;
      this.prequentialState = { blocks: 0, edges: 0, sumGap: 0 };
      this.fit = null;
      this.lastFitTime = -Infinity;
      this.handoff = null;
      this.handoffTime_us = -Infinity;
      this.eskf = null;
      this.previousRaw = null;
      this.previousRawTimes = null;
      this.P = null;
      this.pendingStage3Ranges = [];
      this.ukfWindow.reset(nowMs);
      for (const node of nodes) {
        node.rawTrail = [node.raw.slice()];
        node.trail = [];
      }
      this.stage = 2;
      this.preview = null;
      this.diagnostics.lastError = null;
      this.diagnostics.model = '手性保持异步冷启动：等待有效移动激励';
    } else if (this.stage === 2) {
      this._fit();
      if (this.fit?.observable || options.force === true) {
        const ids = this.baseline.ids;
        const winner = this.fit
          ? this.fit.branches[this.fit.winnerIndex]
          : {
              P: this.baseline.positions.map(p => p.slice()),
              theta: new Array(ids.length).fill(0),
              Jeta: [],
              Jtheta: [],
              wIrls: []
            };
        const latestLocalDisp = ids.map((id, k) => {
          const node = this.nodeMap.get(id);
          const origin = this.baseline.origins[k];
          const disp = [node.raw[0] - origin[0], node.raw[1] - origin[1]];
          if (!this.defaultZeroNodes.has(id) && Math.hypot(disp[0], disp[1]) >= this.options.motionEpsilon_m) {
            this.movedNodes.add(id);
          }
          return disp;
        });

        // 边缘化协方差一致性交接（Huber-IRLS 精度矩阵逆 + 解析终点雅可比映射 P_T）
        this.handoff = computeHandoffCovariance(winner, latestLocalDisp);
        this.handoffTime_us = this.samples.length ? this.samples[this.samples.length - 1].t_us : this.baseline.startTime_us;
        this.eskf = new CooperativeEskf2D(this.handoff.x, this.handoff.P, this.handoff.anchorPos, {
          sigmaRange: this.options.sigmaRange,
          sigmaInc: this.options.sigmaInc,
          nisGate: this.options.nisGate,
          lockStaticNodes: this.options.lockStaticNodes
        });
        this.P = this.eskf.P;
        this.previousRaw = ids.map(id => this.nodeMap.get(id).raw.slice());
        this.previousRawTimes = ids.map(id => this.nodeMap.get(id).rawTime);
        this.pendingStage3Ranges = [];
        this.ukfWindow.reset(nowMs);

        const { positions } = this.eskf.getPositionsAndHeadings();
        ids.forEach((id, i) => {
          const node = this.nodeMap.get(id);
          node.position = [positions[i][0], positions[i][1], 0];
          node.trail = [node.position.slice()];
        });

        this.stage = 3;
        this.correctionPaused = false;
        this.diagnostics.handoffStatus = this.handoff.status;
        this.diagnostics.model = `统一 ${3 * (ids.length - 1)} 维二维协同 ESKF（${this.handoff.status}）`;
        this.diagnostics.lastError = null;
      }
    }
    return this.snapshot();
  }

  setCorrectionPaused(paused, nowMs = Date.now()) {
    if (this.stage !== 3 || (this.correctionPaused && !paused)) return this.snapshot(nowMs);
    this.correctionPaused = Boolean(paused);
    this.pendingStage3Ranges = [];
    this.ukfWindow.reset(nowMs);
    if (!this.correctionPaused && this.baseline) {
      const ids = this.baseline.ids;
      this.previousRaw = ids.map((id, i) => this.nodeMap.get(id)?.raw?.slice() || this.previousRaw?.[i] || [0, 0, 0]);
      this.previousRawTimes = ids.map((id, i) => {
        const t = this.nodeMap.get(id)?.rawTime;
        return Number.isFinite(t) ? t : (this.previousRawTimes?.[i] ?? 0);
      });
      this.diagnostics.model = `统一 ${3 * (ids.length - 1)} 维二维协同 ESKF（${this.handoff?.status || 'ready'}）`;
    } else if (this.correctionPaused) {
      this.diagnostics.ukfPendingEdges = 0;
      this.diagnostics.ukfPendingSamples = 0;
      this.diagnostics.model = '位置修正已停止（请点击重置）';
    }
    return this.snapshot(nowMs);
  }

  _snapshotNode(id, nowMs = Date.now()) {
    const node = this.nodeMap.get(id);
    const index = this.baseline?.ids.indexOf(id);
    const valid = this.fit && index >= 0 && this.baseline.origins[index];
    const transform = p => {
      const origin = this.baseline.origins[index];
      const delta = rotate2D([p[0] - origin[0], p[1] - origin[1]], index === 0 ? 0 : this.fit.angles[index]);
      return [this.fit.initial[index][0] + delta[0], this.fit.initial[index][1] + delta[1], p[2]];
    };
    const alignedRaw = valid && node.raw ? transform(node.raw) : null;
    const rawTrail = valid ? node.rawTrail.map(transform) : [];
    const positionExpired = node.rawTime !== null && Number.isFinite(node.rawReceivedAt) &&
      Number.isFinite(nowMs) && nowMs - node.rawReceivedAt >= ORIGIN_POSITION_MAX_AGE_MS;
    return {
      id,
      assumedZero: node.rawTime === null || this.defaultZeroNodes.has(id),
      raw: node.raw?.slice() || null,
      rawReceivedAt: node.rawReceivedAt,
      positionExpired,
      position: node.position?.slice() || null,
      localOrigin: (index >= 0 ? this.baseline.origins[index] : null)?.slice() || node.rawTrail[0]?.slice() || null,
      localRawTrail: node.rawTrail.map(p => p.slice()),
      rawTrail,
      trail: node.trail.map(p => p.slice()),
      alignedRaw,
      displayRaw: alignedRaw,
      alignedRawTrail: rawTrail
    };
  }

  snapshot(nowMs = Date.now()) {
    const canAdvance = !this.blocked && (this.stage === 1 ? !!this.preview : this.stage === 2 && !!this.fit?.observable);
    const stageText = this.stage === 1
      ? '静止采集：稀疏加权 SMACOF + Huber-IRLS 几何种子恢复'
      : this.stage === 2
        ? (this.fit?.observable
          ? '手性保持初始化已收敛，可一致交接至协同 ESKF'
          : `移动初始化：${this.samples.length} 条异步测距，等待可观性及因果证据`)
        : this.correctionPaused
          ? '位置修正已停止（请点击重置）'
          : '协同 ESKF 位置与航向在线修正';
    const status = (this.diagnostics.lastError || stageText) +
      (this.diagnostics.approximateUpdates ? ' · ' + this.diagnostics.alignment : '');
    const assumedZeroNodes = this.stage === 1
      ? this._ids().filter(id => this.nodeMap.get(id)?.rawTime === null)
      : [...this.defaultZeroNodes];
    return {
      stage: this.stage,
      status,
      canAdvance,
      correctionPaused: this.correctionPaused,
      source: this.source,
      options: {
        sigmaRange: this.options.sigmaRange,
        sigmaInc: this.options.sigmaInc,
        huberK: this.options.huberK,
        nisGate: this.options.nisGate,
        sigmaGateDeg: this.options.sigmaGateDeg,
        lockStaticNodes: this.options.lockStaticNodes,
        alignmentMs: Math.round(this.options.alignment_us / 1000)
      },
      nodes: this._ids().map(id => this._snapshotNode(id, nowMs)),
      edges: [...this.edgeMap.values()].map(e => ({
        a: e.a, b: e.b, distance: e.distance, mean: e.count ? e.sum / e.count : null, count: e.count, t_us: e.t_us
      })),
      diagnostics: {
        ...this.diagnostics,
        assumedZeroNodes,
        blocked: this.blocked,
        angles: this.fit?.angles?.slice() || null,
        flip: this.fit?.flip || null
      }
    };
  }
}

module.exports = {
  Localization,
  mds,
  initializeMoving,
  initializeAsync,
  ukf,
  sparseSmacofHuber,
  evalHeadingObservability,
  detectInsTurnChangePoint,
  solveChiralityAsyncInit,
  computeHandoffCovariance,
  CooperativeEskf2D
};
