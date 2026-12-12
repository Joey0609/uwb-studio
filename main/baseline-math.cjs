'use strict';

/**
 * 本文论文基线算法核心引擎（纯 JS 零外部依赖实现）：
 * 1. 稀疏加权 SMACOF + Huber-IRLS 静态几何种子恢复（支持缺边与 NLOS 正偏）
 * 2. 手性保持逐边异步联合时空 MAP 初始化（规范固定 + 放开初始位置联合微调 + 参考三角形有向面积硬约束）
 * 3. 舒尔补边缘化航向可观性 + 严格因果前向预测评分 + 局部惯导变化点因果历史降权
 * 4. Huber-IRLS 精度矩阵逆与解析终点雅可比映射导出 3(N-1) 维边缘化交接协方差 P_T
 * 5. 统一 3(N-1) 维（5 节点为 12 维）二维集中式协同误差状态卡尔曼滤波器（ESKF）
 */

const DEFAULT_HUBER_K = 1.5;
const DEFAULT_SIGMA_RANGE = 0.30;
const DEFAULT_SIGMA_INC = 0.01;
const DEFAULT_STATIONARY_SIGMA_INC = 3e-4; // 静止节点过程噪声标准差（不乘 noiseScale）
const DEFAULT_STATIONARY_THRESH_M = 1e-3;  // 步进位移静止判定阈值（m）
const DEFAULT_CHIRALITY_AREA_RATIO = 0.12;
const DEFAULT_SIGMA_GATE_DEG = 60.0;
const DEFAULT_SCORE_GATE = 0.70;
const DEFAULT_MIN_SCORE_BLOCKS = 2;
const DEFAULT_MIN_SCORE_EDGES = 18;
const DEFAULT_NIS_GATE = 6.63489660102121; // chi2inv(0.99, 1)
const DEFAULT_DOWNWEIGHT = 0.25;
const DEFAULT_CP_WINDOW_US = 500000;       // 0.5 s 双滑窗
const DEFAULT_CP_MIN_DISP_M = 0.25;        // 最小位移 0.25 m
const DEFAULT_CP_ANGLE_DEG = 6.0;          // 转向变化点门限 6°

// ============================================================================
// 基础线性代数工具
// ============================================================================

function eye(n, scale = 1) {
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? scale : 0))
  );
}

function zeros(n, m) {
  return Array.from({ length: n }, () => Array(m).fill(0));
}

function transpose(a) {
  if (!a.length) return [];
  const rows = a.length, cols = a[0].length;
  const out = zeros(cols, rows);
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++) out[j][i] = a[i][j];
  }
  return out;
}

function mul(a, b) {
  const m = a.length, k = a[0].length, n = b[0].length;
  const out = zeros(m, n);
  for (let i = 0; i < m; i++) {
    const ai = a[i];
    const oi = out[i];
    for (let t = 0; t < k; t++) {
      const ait = ai[t];
      if (ait === 0) continue;
      const bt = b[t];
      for (let j = 0; j < n; j++) oi[j] += ait * bt[j];
    }
  }
  return out;
}

function sym(a) {
  const n = a.length;
  const out = zeros(n, n);
  for (let i = 0; i < n; i++) {
    out[i][i] = a[i][i];
    for (let j = i + 1; j < n; j++) {
      const v = 0.5 * (a[i][j] + a[j][i]);
      out[i][j] = v;
      out[j][i] = v;
    }
  }
  return out;
}

function rotate2D(p, angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [p[0] * c - p[1] * s, p[0] * s + p[1] * c];
}

function wrapAngle(a) {
  let x = (a + Math.PI) % (2 * Math.PI);
  if (x < 0) x += 2 * Math.PI;
  return x - Math.PI;
}

/** 对称特征分解（Jacobi），返回按特征值递减排列的特征值与列特征向量。 */
function symmetricEigen(a) {
  const n = a.length;
  const d = a.map(r => r.slice());
  const v = eye(n);
  const maxSweeps = Math.max(60, 80 * n * n);
  for (let k = 0; k < maxSweeps; k++) {
    let p = 0, q = 1, best = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const val = Math.abs(d[i][j]);
        if (val > best) { best = val; p = i; q = j; }
      }
    }
    if (best < 1e-12) break;
    const angle = 0.5 * Math.atan2(2 * d[p][q], d[q][q] - d[p][p]);
    const c = Math.cos(angle), s = Math.sin(angle);
    const app = d[p][p], aqq = d[q][q], apq = d[p][q];
    for (let i = 0; i < n; i++) {
      if (i !== p && i !== q) {
        const x = d[i][p], y = d[i][q];
        d[i][p] = d[p][i] = c * x - s * y;
        d[i][q] = d[q][i] = s * x + c * y;
      }
    }
    d[p][p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    d[q][q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    d[p][q] = d[q][p] = 0;
    for (let i = 0; i < n; i++) {
      const x = v[i][p], y = v[i][q];
      v[i][p] = c * x - s * y;
      v[i][q] = s * x + c * y;
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => d[j][j] - d[i][i]);
  return {
    values: order.map(i => d[i][i]),
    vectors: v.map(r => order.map(i => r[i]))
  };
}

/** Cholesky 分解 A = L L^T，非正定时返回 null。 */
function choleskySafe(a) {
  const n = a.length;
  const l = zeros(n, n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = a[i][j];
      for (let k = 0; k < j; k++) s -= l[i][k] * l[j][k];
      if (i === j) {
        if (!(s > 1e-15) || !Number.isFinite(s)) return null;
        l[i][j] = Math.sqrt(s);
      } else {
        l[i][j] = s / l[j][j];
      }
    }
  }
  return l;
}

/** 用 Cholesky 因子 L 求对称正定矩阵逆 A^{-1}。 */
function invertFromCholesky(L) {
  const n = L.length;
  const Linv = zeros(n, n);
  for (let i = 0; i < n; i++) {
    Linv[i][i] = 1 / L[i][i];
    for (let j = i + 1; j < n; j++) {
      let s = 0;
      for (let k = i; k < j; k++) s -= L[j][k] * Linv[k][i];
      Linv[j][i] = s / L[j][j];
    }
  }
  return sym(mul(transpose(Linv), Linv));
}

/** 高斯-约旦主元消去求解 A X = B。 */
function solveLinear(a, b) {
  const n = a.length;
  const isVec = !Array.isArray(b[0]);
  const m = isVec ? 1 : b[0].length;
  const aug = a.map((r, i) => r.concat(isVec ? [b[i]] : b[i]));
  for (let k = 0; k < n; k++) {
    let p = k;
    for (let i = k + 1; i < n; i++) {
      if (Math.abs(aug[i][k]) > Math.abs(aug[p][k])) p = i;
    }
    if (!Number.isFinite(aug[p][k]) || Math.abs(aug[p][k]) < 1e-15) return null;
    if (p !== k) [aug[k], aug[p]] = [aug[p], aug[k]];
    const pivot = aug[k][k];
    for (let j = k; j < n + m; j++) aug[k][j] /= pivot;
    for (let i = 0; i < n; i++) {
      if (i === k) continue;
      const f = aug[i][k];
      if (f === 0) continue;
      for (let j = k; j < n + m; j++) aug[i][j] -= f * aug[k][j];
    }
  }
  return isVec ? aug.map(r => r[n]) : aug.map(r => r.slice(n));
}

/** 改进 Gram-Schmidt 正交化（带列主元与秩截断），返回正交基矩阵 Q (m x r)。 */
function orthonormalBasis(mat, relativeTol = 1e-10) {
  if (!mat.length || !mat[0].length) return { Q: [], rank: 0 };
  const m = mat.length, k = mat[0].length;
  const cols = [];
  let maxNorm = 0;
  for (let j = 0; j < k; j++) {
    const col = new Array(m);
    let nrm2 = 0;
    for (let i = 0; i < m; i++) {
      col[i] = mat[i][j];
      nrm2 += col[i] * col[i];
    }
    const nrm = Math.sqrt(nrm2);
    if (nrm > maxNorm) maxNorm = nrm;
    if (nrm > 0) cols.push({ vec: col.map(v => v / nrm), norm: nrm });
  }
  if (!cols.length || maxNorm === 0) return { Q: [], rank: 0 };

  const basis = [];
  const used = new Array(cols.length).fill(false);
  let leadNorm = 0;
  for (let step = 0; step < Math.min(m, cols.length); step++) {
    let bestIdx = -1, bestNorm = 0;
    for (let c = 0; c < cols.length; c++) {
      if (used[c]) continue;
      let n2 = 0;
      const v = cols[c].vec;
      for (let i = 0; i < m; i++) n2 += v[i] * v[i];
      const nrm = Math.sqrt(n2);
      if (nrm > bestNorm) { bestNorm = nrm; bestIdx = c; }
    }
    if (bestIdx < 0) break;
    if (step === 0) leadNorm = bestNorm;
    if (bestNorm <= relativeTol * Math.max(1, leadNorm)) break;
    used[bestIdx] = true;
    const q = cols[bestIdx].vec.map(v => v / bestNorm);
    basis.push(q);
    // 两次正交化以保证数值稳定性
    for (let c = 0; c < cols.length; c++) {
      if (used[c]) continue;
      const v = cols[c].vec;
      for (let pass = 0; pass < 2; pass++) {
        let dot = 0;
        for (let i = 0; i < m; i++) dot += q[i] * v[i];
        for (let i = 0; i < m; i++) v[i] -= dot * q[i];
      }
    }
  }
  const r = basis.length;
  const Q = zeros(m, r);
  for (let j = 0; j < r; j++) {
    for (let i = 0; i < m; i++) Q[i][j] = basis[j][i];
  }
  return { Q, rank: r };
}

/** Huber 损失（标量）：|e| <= k 时 0.5 e^2，否则 k(|e| - 0.5 k)。 */
function huberLoss(e, k = DEFAULT_HUBER_K) {
  const a = Math.abs(e);
  return a <= k ? 0.5 * a * a : k * (a - 0.5 * k);
}

/** Huber IRLS 权重：min(1, k / max(|e|, eps))。 */
function huberWeight(e, k = DEFAULT_HUBER_K) {
  const a = Math.abs(e);
  return a <= k ? 1.0 : k / Math.max(a, 1e-12);
}

/** 有向倍增面积 A_triangle(a, b, c) = (x_b - x_a)(y_c - y_a) - (y_b - y_a)(x_c - x_a)。 */
function signedDoubleArea(positions, tri) {
  const a = positions[tri[0]], b = positions[tri[1]], c = positions[tri[2]];
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/** 选出面积最大的参考三角形 (a, b, c) 用于手性保持约束。 */
function selectReferenceTriangle(positions) {
  const n = positions.length;
  let bestTri = [0, 1, 2];
  let bestAbsArea = -1;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let k = j + 1; k < n; k++) {
        const area = Math.abs(signedDoubleArea(positions, [i, j, k]));
        if (area > bestAbsArea) {
          bestAbsArea = area;
          bestTri = [i, j, k];
        }
      }
    }
  }
  return { triangle: bestTri, signedArea: signedDoubleArea(positions, bestTri), absArea: bestAbsArea };
}

/** 规范固定 2D 构型：节点 0 置原点，节点 1 沿 +x 轴，首个非共线点 y > 0。 */
function canonicalizeSeed2D(rawPos) {
  const origin = rawPos[0].slice();
  const angle = -Math.atan2(rawPos[1][1] - origin[1], rawPos[1][0] - origin[0]);
  let p = rawPos.map(r => rotate2D([r[0] - origin[0], r[1] - origin[1]], angle));
  const third = p.find((r, i) => i > 1 && Math.abs(r[1]) > 1e-8);
  if (third && third[1] < 0) p = p.map(r => [r[0], -r[1]]);
  return p;
}

// ============================================================================
// 1. 静态稀疏几何恢复：Floyd-Warshall 补全 + cMDS + 稀疏加权 SMACOF + Huber-IRLS
// ============================================================================

/** 检查无向图是否连通。 */
function isGraphConnected(n, edges) {
  if (n < 3) return false;
  const adj = Array.from({ length: n }, () => []);
  for (const e of edges) {
    adj[e.i].push(e.j);
    adj[e.j].push(e.i);
  }
  const visited = new Array(n).fill(false);
  const stack = [0];
  visited[0] = true;
  let count = 1;
  while (stack.length) {
    const u = stack.pop();
    for (const v of adj[u]) {
      if (!visited[v]) { visited[v] = true; count++; stack.push(v); }
    }
  }
  return count === n;
}

/** 检查二维测距图刚性秩（雅可比秩是否 >= 2n - 3）。 */
function rigidityRank2D(n, edges, positions) {
  const q = edges.length;
  if (q < 2 * n - 3) return q;
  const J = zeros(q, 2 * n);
  for (let m = 0; m < q; m++) {
    const { i, j } = edges[m];
    const dx = positions[i][0] - positions[j][0];
    const dy = positions[i][1] - positions[j][1];
    const dist = Math.max(Math.hypot(dx, dy), 1e-9);
    const gx = dx / dist, gy = dy / dist;
    J[m][i] = gx;
    J[m][j] = -gx;
    J[m][n + i] = gy;
    J[m][n + j] = -gy;
  }
  return orthonormalBasis(J, 1e-7).rank;
}

/** 经典二维 MDS（内部用）。 */
function classicalMds2D(distances) {
  const n = distances.length;
  const sq = distances.map(r => r.map(v => v * v));
  const rowMean = sq.map(r => r.reduce((a, b) => a + b, 0) / n);
  const grandMean = rowMean.reduce((a, b) => a + b, 0) / n;
  const B = sq.map((r, i) => r.map((v, j) => -0.5 * (v - rowMean[i] - rowMean[j] + grandMean)));
  const e = symmetricEigen(B);
  if (!(e.values[1] > 1e-8)) return null;
  const pos = e.vectors.map(r => [
    r[0] * Math.sqrt(Math.max(0, e.values[0])),
    r[1] * Math.sqrt(Math.max(0, e.values[1]))
  ]);
  return {
    positions: canonicalizeSeed2D(pos),
    eigenvalues: e.values,
    thirdDimension: Math.sqrt(Math.max(0, e.values[2] || 0))
  };
}

/**
 * 稀疏加权 SMACOF + Huber-IRLS 静态种子恢复（严格对应 init_sparse_smacof_irls.m）。
 * @param {number} n 节点数 (>=3)
 * @param {Array<{i:number, j:number, d:number}>} edges 无向有效边列表（已去重，0<=i<j<n, d>=0）
 * @param {object} options { huberK, sigmaRange, iterations, tolerance, robust }
 */
function sparseSmacofHuber(n, edges, options = {}) {
  const huberK = options.huberK ?? DEFAULT_HUBER_K;
  const sigmaRange = options.sigmaRange ?? DEFAULT_SIGMA_RANGE;
  const iterations = options.iterations ?? 120;
  const tolerance = options.tolerance ?? 1e-6;
  const robust = options.robust !== false;
  const allowUnderdetermined = options.allowUnderdetermined === true;

  if (n < 3) throw new Error('初始定位需要至少三个节点');
  const q = edges.length;
  if (!allowUnderdetermined && q < 2 * n - 3) throw new Error(`稀疏图边数不足（${q}/${2 * n - 3}），二维构型欠定`);
  if (!isGraphConnected(n, edges)) throw new Error('测距拓扑未连通，无法恢复初始几何');

  // 构造对称距离矩阵并用 Floyd-Warshall 补全缺失最短路仅作谱初值
  const D = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 0 : Infinity))
  );
  let missingCount = 0;
  for (const e of edges) {
    D[e.i][e.j] = e.d;
    D[e.j][e.i] = e.d;
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (!Number.isFinite(D[i][j])) missingCount++;
    }
  }
  const complete = missingCount === 0;
  if (!complete) {
    const pathLen = D.map(r => r.slice());
    for (let k = 0; k < n; k++) {
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          const via = pathLen[i][k] + pathLen[k][j];
          if (via < pathLen[i][j]) pathLen[i][j] = via;
        }
      }
    }
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (!Number.isFinite(D[i][j])) D[i][j] = pathLen[i][j];
      }
    }
  }

  const spectral = classicalMds2D(D);
  if (!spectral) throw new Error('节点共线或几何退化，无法初始化二维拓扑');

  let X = spectral.positions.map(p => p.slice());
  const cutoff = huberK * Math.max(sigmaRange, 1e-4);

  const evalStress = (pts, useRobust) => {
    let val = 0;
    for (let m = 0; m < q; m++) {
      const { i, j, d } = edges[m];
      const dist = Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]);
      const r = dist - d;
      if (useRobust) {
        const a = Math.abs(r);
        val += a <= cutoff ? 0.5 * a * a : cutoff * (a - 0.5 * cutoff);
      } else {
        val += 0.5 * r * r;
      }
    }
    return val;
  };

  const maxResidual = (pts) => {
    let best = 0;
    for (let m = 0; m < q; m++) {
      const { i, j, d } = edges[m];
      const r = Math.abs(Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]) - d);
      if (r > best) best = r;
    }
    return best;
  };

  const runSmacof = (startX, useRobust, maxIters) => {
    let cur = startX.map(p => p.slice());
    let curObj = evalStress(cur, useRobust);
    let steps = 0;
    let conv = false;
    const invN = 1 / n;
    for (let k = 1; k <= maxIters; k++) {
      steps = k;
      const L = zeros(n, n);
      const B = zeros(n, n);
      for (let m = 0; m < q; m++) {
        const { i, j, d } = edges[m];
        const dist = Math.hypot(cur[i][0] - cur[j][0], cur[i][1] - cur[j][1]);
        const r = dist - d;
        const w = useRobust ? Math.min(1.0, cutoff / Math.max(Math.abs(r), 1e-12)) : 1.0;
        const b = w * d / Math.max(dist, 1e-12);
        L[i][i] += w; L[j][j] += w; L[i][j] -= w; L[j][i] -= w;
        B[i][i] += b; B[j][j] += b; B[i][j] -= b; B[j][i] -= b;
      }
      // 固定质心：L + (1/n) 1 1^T
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) L[i][j] += invN;
      }
      const rhs = mul(B, cur);
      const Y = solveLinear(L, rhs);
      if (!Y || Y.some(p => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) break;
      const val = evalStress(Y, useRobust);
      if (!Number.isFinite(val)) break;
      const relChange = Math.abs(curObj - val) / Math.max(1, curObj);
      cur = Y;
      curObj = val;
      if (relChange <= tolerance) {
        conv = true;
        break;
      }
    }
    return { X: cur, obj: curObj, iter: steps, converged: conv };
  };

  let prevObj = evalStress(X, robust);
  let iter = 0;
  let converged = false;

  // 第一步：缺边图或初值残差偏大时，先执行等权 L2 SMACOF + 单点镜像翻转检验，避免最短路初值导致节点翻到错误一侧
  if (!complete || maxResidual(X) > Math.max(0.5, cutoff)) {
    let bestL2 = runSmacof(X, false, iterations);
    X = bestL2.X;
    iter += bestL2.iter;
    converged = bestL2.converged;

    if (maxResidual(X) > Math.max(0.3, cutoff)) {
      const adj = Array.from({ length: n }, () => []);
      for (const e of edges) {
        adj[e.i].push({ v: e.j, d: e.d });
        adj[e.j].push({ v: e.i, d: e.d });
      }
      const flipIters = Math.min(iterations, 80);
      for (let pass = 0; pass < 2; pass++) {
        let improved = false;
        for (let u = 0; u < n; u++) {
          const nbrs = adj[u].slice().sort((a, b) => a.d - b.d).slice(0, 6);
          if (nbrs.length < 2) continue;
          let nodeImproved = false;
          for (let a = 0; a < nbrs.length && !nodeImproved; a++) {
            for (let b = a + 1; b < nbrs.length; b++) {
              const p1 = X[nbrs[a].v];
              const p2 = X[nbrs[b].v];
              const ax = p2[0] - p1[0], ay = p2[1] - p1[1];
              const norm2 = ax * ax + ay * ay;
              if (norm2 < 1e-9) continue;
              const t = ((X[u][0] - p1[0]) * ax + (X[u][1] - p1[1]) * ay) / norm2;
              const px = p1[0] + t * ax, py = p1[1] + t * ay;
              const candidate = X.map(p => p.slice());
              candidate[u] = [2 * px - X[u][0], 2 * py - X[u][1]];
              const trial = runSmacof(candidate, false, flipIters);
              if (trial.obj + 1e-6 < bestL2.obj) {
                bestL2 = trial;
                X = trial.X;
                iter += trial.iter;
                converged = trial.converged;
                improved = true;
                nodeImproved = true;
                break;
              }
            }
          }
        }
        if (!improved) break;
      }
    }
    prevObj = evalStress(X, robust);
  }

  // 第二步：全局构型对齐后再按需执行 Huber-IRLS 鲁棒精修（避免将初值翻转误判为异常边）
  if (robust) {
    const res = runSmacof(X, true, iterations);
    X = res.X;
    prevObj = res.obj;
    iter += res.iter;
    converged = res.converged;
  } else if (complete && iter === 0) {
    converged = true;
  }

  X = canonicalizeSeed2D(X);
  const rank = rigidityRank2D(n, edges, X);
  const underdetermined = q < 2 * n - 3 || rank < 2 * n - 3;
  if (!allowUnderdetermined && rank < 2 * n - 3) {
    throw new Error('稀疏 SMACOF 恢复构型秩不足，几何退化');
  }
  const refTri = selectReferenceTriangle(X);
  if (!allowUnderdetermined && !(refTri.absArea > 1e-6)) {
    throw new Error('参考三角形面积退化，节点近共线');
  }

  return {
    positions: X,
    distances: D,
    eigenvalues: spectral.eigenvalues,
    thirdDimension: Math.sqrt(Math.max(0, spectral.eigenvalues[2] || 0)),
    complete,
    missingEdges: missingCount,
    underdetermined,
    edgeCount: q,
    iterations: iter,
    converged,
    objective: prevObj,
    referenceTriangle: refTri.triangle,
    referenceArea: refTri.signedArea,
    method: complete && !robust ? 'cMDS' : 'SMACOF-Huber'
  };
}

// ============================================================================
// 2. 舒尔补边缘化航向可观性（对应 eval_heading_observability.m）
// ============================================================================

function evalHeadingObservability(Jeta, Jtheta, weights, relativeTol = 1e-10) {
  const q = Jtheta.length;
  const d = q ? Jtheta[0].length : 0;
  if (!q || !d) {
    return { lambdaMin: 0, rankHeading: 0, worstLocalStdDeg: Infinity, I: zeros(d, d) };
  }
  const sqrtW = weights.map(w => Math.sqrt(Math.max(0, w)));
  const A = Jeta.map((row, m) => row.map(v => v * sqrtW[m]));
  const B = Jtheta.map((row, m) => row.map(v => v * sqrtW[m]));

  const { Q, rank: rankNuisance } = orthonormalBasis(A, relativeTol);
  // J_proj = B - Q (Q^T B)
  let Jproj = B;
  if (rankNuisance > 0) {
    const QtB = mul(transpose(Q), B);
    const QQtB = mul(Q, QtB);
    Jproj = B.map((row, m) => row.map((v, j) => v - QQtB[m][j]));
  }
  const I = sym(mul(transpose(Jproj), Jproj));
  const eig = symmetricEigen(I);
  let froB2 = 0;
  for (let m = 0; m < q; m++) {
    for (let j = 0; j < d; j++) froB2 += B[m][j] * B[m][j];
  }
  const scale = Math.max(1, Math.sqrt(froB2));
  const thresh = (relativeTol * scale) ** 2;
  const vals = eig.values.map(v => (v <= thresh ? 0 : v));
  const lambdaMin = Math.min(...vals);
  const rankHeading = vals.filter(v => v > 0).length;
  const worstLocalStdDeg = lambdaMin > 0 ? (180 / Math.PI) / Math.sqrt(lambdaMin) : Infinity;

  return { lambdaMin, rankHeading, rankNuisance, worstLocalStdDeg, I, spectrum: vals };
}

// ============================================================================
// 3. 局部惯导双滑窗变化点检测（用于“先平行后转向”因果历史降权）
// ============================================================================

function detectInsTurnChangePoint(n, origins, samples, options = {}) {
  const winUs = options.cpWindowUs ?? DEFAULT_CP_WINDOW_US;
  const minDisp = options.cpMinDispM ?? DEFAULT_CP_MIN_DISP_M;
  const angleGateDeg = options.cpAngleDeg ?? DEFAULT_CP_ANGLE_DEG;

  // 按节点收集带时间戳的局部位移序列
  const perNode = Array.from({ length: n }, () => []);
  for (const s of samples) {
    perNode[s.i].push({ t: s.ta_us ?? s.t_us, x: s.pa[0] - origins[s.i][0], y: s.pa[1] - origins[s.i][1] });
    perNode[s.j].push({ t: s.tb_us ?? s.t_us, x: s.pb[0] - origins[s.j][0], y: s.pb[1] - origins[s.j][1] });
  }
  for (let i = 0; i < n; i++) {
    perNode[i].sort((a, b) => a.t - b.t);
  }
  // 候选检查时间戳（从 samples 中均匀抽样）
  const times = samples.map(s => s.t_us).sort((a, b) => a - b);
  if (times.length < 6) return { detected: false, changePointUs: null, maxMedianTurnDeg: 0 };
  const t0 = times[0], tEnd = times[times.length - 1];
  if (tEnd - t0 < 2 * winUs) return { detected: false, changePointUs: null, maxMedianTurnDeg: 0 };

  const interpPos = (arr, t) => {
    if (!arr.length) return null;
    if (t <= arr[0].t) return [arr[0].x, arr[0].y];
    if (t >= arr[arr.length - 1].t) return [arr[arr.length - 1].x, arr[arr.length - 1].y];
    let lo = 0, hi = arr.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].t <= t) lo = mid; else hi = mid;
    }
    const a = arr[lo], b = arr[hi];
    const alpha = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
    return [a.x + alpha * (b.x - a.x), a.y + alpha * (b.y - a.y)];
  };

  let maxMedianDeg = 0;
  const stepUs = 200000; // 0.2 s 步进扫描
  for (let t = t0 + winUs; t <= tEnd - winUs; t += stepUs) {
    const turns = [];
    for (let i = 0; i < n; i++) {
      const pPrev = interpPos(perNode[i], t - winUs);
      const pMid = interpPos(perNode[i], t);
      const pNext = interpPos(perNode[i], t + winUs);
      if (!pPrev || !pMid || !pNext) { turns.push(0); continue; }
      const d1 = [pMid[0] - pPrev[0], pMid[1] - pPrev[1]];
      const d2 = [pNext[0] - pMid[0], pNext[1] - pMid[1]];
      const n1 = Math.hypot(d1[0], d1[1]);
      const n2 = Math.hypot(d2[0], d2[1]);
      if (n1 < minDisp || n2 < minDisp) {
        turns.push(0);
      } else {
        const dot = Math.max(-1, Math.min(1, (d1[0] * d2[0] + d1[1] * d2[1]) / (n1 * n2)));
        turns.push(Math.acos(dot) * (180 / Math.PI));
      }
    }
    turns.sort((a, b) => a - b);
    const med = turns[Math.floor(turns.length / 2)];
    if (med > maxMedianDeg) maxMedianDeg = med;
    if (med >= angleGateDeg) {
      return { detected: true, changePointUs: t, maxMedianTurnDeg: med };
    }
  }
  return { detected: false, changePointUs: null, maxMedianTurnDeg: maxMedianDeg };
}

// ============================================================================
// 4. 手性保持异步联合时空 MAP 初始化（对应 make_joint_problem + run_joint_frontend）
// ============================================================================

/**
 * 在单个手性分支 h ∈ {1, 2}（flip ∈ {+1, -1}）上执行：
 * 规范固定（节点 0 固定于 (0,0)、θ_0 = 0），联合微调非参考节点初始坐标 X_{1:N-1}^{(0)} 与航向 θ_{1:N-1}，
 * 并通过参考三角形归一化有向面积硬约束防止跨共线边界翻面塌缩。
 */
function solveSingleBranchJointMap(seedPos, refTri, minSignedArea, flip, origins, samples, sampleWeights, options = {}) {
  const N = seedPos.length;
  const n = N - 1;
  const dim = 3 * n; // [x_1..x_n, y_1..y_n, theta_1..theta_n]
  const sigma = options.sigmaRange ?? DEFAULT_SIGMA_RANGE;
  const huberK = options.huberK ?? DEFAULT_HUBER_K;
  const maxIter = options.maxIter ?? 45;
  const deadline = options.deadline ?? Infinity;
  const motionEpsilon = options.motionEpsilon_m ?? 1e-3;
  const baseAreaSign = signedDoubleArea(seedPos, refTri) >= 0 ? 1 : -1;
  const sSign = (flip > 0 ? 1 : -1) * baseAreaSign;

  // 预先提取每条边的局部位移增量 u_i, u_j 及识别活动节点
  const q = samples.length;
  const uI = new Array(q);
  const uJ = new Array(q);
  const maxDisp = Array(N).fill(0);
  for (let m = 0; m < q; m++) {
    const s = samples[m];
    const ui = [s.pa[0] - origins[s.i][0], s.pa[1] - origins[s.i][1]];
    const uj = [s.pb[0] - origins[s.j][0], s.pb[1] - origins[s.j][1]];
    uI[m] = ui;
    uJ[m] = uj;
    maxDisp[s.i] = Math.max(maxDisp[s.i], Math.hypot(ui[0], ui[1]));
    maxDisp[s.j] = Math.max(maxDisp[s.j], Math.hypot(uj[0], uj[1]));
  }
  const moving = maxDisp.map(d => d > motionEpsilon);

  // 将参数向量 xi ∈ R^{3n} 解包为位置矩阵 P (N x 2) 与航向数组 theta (N)
  const unpack = (xi) => {
    const P = zeros(N, 2);
    const theta = new Array(N).fill(0);
    for (let k = 0; k < n; k++) {
      P[k + 1][0] = xi[k];
      P[k + 1][1] = xi[n + k];
      theta[k + 1] = xi[2 * n + k];
    }
    return { P, theta };
  };

  const chiralityMargin = (xi) => {
    const { P } = unpack(xi);
    return sSign * signedDoubleArea(P, refTri) - minSignedArea;
  };

  // 计算目标函数与解析残差/雅可比（对应 mirror_range_terms.m）
  const evaluate = (xi, needJac = false) => {
    const { P, theta } = unpack(xi);
    let cost = 0;
    const e = new Array(q);
    const wIrls = new Array(q);
    const Jeta = needJac ? zeros(q, 2 * n) : null;
    const Jtheta = needJac ? zeros(q, n) : null;

    for (let m = 0; m < q; m++) {
      const s = samples[m];
      const sw = sampleWeights[m];
      const ri = rotate2D(uI[m], theta[s.i]);
      const rj = rotate2D(uJ[m], theta[s.j]);
      const dx = (P[s.i][0] + ri[0]) - (P[s.j][0] + rj[0]);
      const dy = (P[s.i][1] + ri[1]) - (P[s.j][1] + rj[1]);
      const len = Math.sqrt(dx * dx + dy * dy + 1e-18);
      const em = (len - s.distance) / sigma;
      e[m] = em;
      cost += sw * huberLoss(em, huberK);
      const wm = sw * huberWeight(em, huberK);
      wIrls[m] = wm;

      if (needJac) {
        const gx = dx / (sigma * len);
        const gy = dy / (sigma * len);
        if (s.i > 0) {
          Jeta[m][s.i - 1] += gx;
          Jeta[m][n + s.i - 1] += gy;
          Jtheta[m][s.i - 1] += gx * (-ri[1]) + gy * ri[0];
        }
        if (s.j > 0) {
          Jeta[m][s.j - 1] -= gx;
          Jeta[m][n + s.j - 1] -= gy;
          Jtheta[m][s.j - 1] -= gx * (-rj[1]) + gy * rj[0];
        }
      }
    }
    return { cost, e, wIrls, Jeta, Jtheta, P, theta };
  };

  // 构造多起点初值（论文 III-B：均匀旋转角 + 上一次解热启动）
  const baseSeed = seedPos.map(p => [p[0], p[1] * flip]);
  // 平移使节点 0 位于原点
  const o0 = baseSeed[0].slice();
  const shiftedSeed = baseSeed.map(p => [p[0] - o0[0], p[1] - o0[1]]);

  const startConfigs = [];
  if (options.warmStart && options.warmStart.length === dim && chiralityMargin(options.warmStart) >= 0) {
    startConfigs.push(options.warmStart.slice());
  }
  const numRot = options.numRotStarts ?? 6;
  for (let rIdx = 0; rIdx < numRot; rIdx++) {
    const phi = (2 * Math.PI * rIdx) / numRot;
    const xi = new Array(dim).fill(0);
    for (let k = 0; k < n; k++) {
      const rp = rotate2D(shiftedSeed[k + 1], phi);
      xi[k] = rp[0];
      xi[n + k] = rp[1];
      xi[2 * n + k] = wrapAngle(phi);
    }
    if (chiralityMargin(xi) >= 0) startConfigs.push(xi);
  }

  let best = null;

  for (let sIdx = 0; sIdx < startConfigs.length; sIdx++) {
    if (best && Date.now() > deadline) break;
    let xi = startConfigs[sIdx].slice();
    let cur = evaluate(xi, false);
    let lambda = 1e-2;
    let converged = false;

    for (let iter = 0; iter < maxIter; iter++) {
      if (iter > 0 && Date.now() > deadline) break;
      const ev = evaluate(xi, true);
      // 组装加权法方程 (J^T W J + lambda I) dx = - J^T W e
      const H = zeros(dim, dim);
      const grad = new Array(dim).fill(0);
      for (let m = 0; m < q; m++) {
        const wm = ev.wIrls[m];
        if (wm <= 0) continue;
        const row = ev.Jeta[m].concat(ev.Jtheta[m]);
        const we = wm * ev.e[m];
        for (let a = 0; a < dim; a++) {
          const ra = row[a];
          if (ra === 0) continue;
          grad[a] -= ra * we;
          const wra = wm * ra;
          for (let b = a; b < dim; b++) {
            const rb = row[b];
            if (rb !== 0) H[a][b] += wra * rb;
          }
        }
      }
      for (let a = 0; a < dim; a++) {
        for (let b = 0; b < a; b++) H[a][b] = H[b][a];
        // 对未移动节点的航向加微弱阻尼以防奇异
        const extraReg = (a >= 2 * n && !moving[a - 2 * n + 1]) ? 1e-2 : 0;
        H[a][a] += lambda + extraReg + 1e-8;
      }

      const step = solveLinear(H, grad);
      if (!step) {
        lambda *= 10;
        if (lambda > 1e10) break;
        continue;
      }

      // 回溯线搜索 + 严格手性保持硬约束校验
      let accepted = false;
      let alpha = 1.0;
      for (let ls = 0; ls < 12; ls++) {
        const cand = xi.map((v, idx) => v + alpha * step[idx]);
        if (chiralityMargin(cand) >= 0) {
          const candEv = evaluate(cand, false);
          if (Number.isFinite(candEv.cost) && candEv.cost < cur.cost - 1e-12) {
            const stepNorm = Math.hypot(...step) * alpha;
            xi = cand;
            cur = candEv;
            lambda = Math.max(1e-8, lambda * 0.35);
            accepted = true;
            if (stepNorm < 1e-6) converged = true;
            break;
          }
        }
        alpha *= 0.5;
      }
      if (converged) break;
      if (!accepted) {
        lambda *= 6;
        if (lambda > 1e10) { converged = true; break; }
      }
    }

    // 归一化航向角到 [-pi, pi)
    for (let k = 0; k < n; k++) xi[2 * n + k] = wrapAngle(xi[2 * n + k]);
    const finalEv = evaluate(xi, true);
    if (!best || finalEv.cost < best.cost) {
      const obs = evalHeadingObservability(finalEv.Jeta, finalEv.Jtheta, finalEv.wIrls);
      const areaNow = signedDoubleArea(finalEv.P, refTri);
      best = {
        flip,
        xi,
        P: finalEv.P,
        theta: finalEv.theta,
        cost: finalEv.cost,
        e: finalEv.e,
        wIrls: finalEv.wIrls,
        Jeta: finalEv.Jeta,
        Jtheta: finalEv.Jtheta,
        observability: obs,
        signedArea: areaNow,
        chiralityOk: sSign * areaNow >= minSignedArea - 1e-9,
        converged,
        moving
      };
    }
  }
  return best;
}

/** 用上一检查点冻结的双分支解对未参与拟合的新观测计算严格因果前向预测 Huber 损失差。 */
function evalPrequentialScore(prevBranches, origins, newSamples, options = {}) {
  if (!prevBranches || !prevBranches[0] || !prevBranches[1] || !newSamples.length) {
    return { count: 0, meanGap: 0, sumGap: 0 };
  }
  const sigma = options.sigmaRange ?? DEFAULT_SIGMA_RANGE;
  const huberK = options.huberK ?? DEFAULT_HUBER_K;
  let sumGap = 0; // 正值支持分支 1 (flip=+1)，负值支持分支 2 (flip=-1)
  for (const s of newSamples) {
    const ui = [s.pa[0] - origins[s.i][0], s.pa[1] - origins[s.i][1]];
    const uj = [s.pb[0] - origins[s.j][0], s.pb[1] - origins[s.j][1]];
    const lossOf = (br) => {
      const ri = rotate2D(ui, br.theta[s.i]);
      const rj = rotate2D(uj, br.theta[s.j]);
      const dx = (br.P[s.i][0] + ri[0]) - (br.P[s.j][0] + rj[0]);
      const dy = (br.P[s.i][1] + ri[1]) - (br.P[s.j][1] + rj[1]);
      const len = Math.sqrt(dx * dx + dy * dy + 1e-18);
      return huberLoss((len - s.distance) / sigma, huberK);
    };
    // L(branch 2) - L(branch 1): > 0 表示 branch 1 损失更小、更优
    sumGap += lossOf(prevBranches[1]) - lossOf(prevBranches[0]);
  }
  return { count: newSamples.length, sumGap, meanGap: sumGap / newSamples.length };
}

/**
 * 完整前端双镜像手性保持异步初始化主入口（含变化点降权、可观性检验与因果前向评分）。
 */
function solveChiralityAsyncInit(seedPositions, origins, samples, options = {}) {
  const N = seedPositions.length;
  const refInfo = options.referenceTriangle
    ? { triangle: options.referenceTriangle, absArea: Math.abs(signedDoubleArea(seedPositions, options.referenceTriangle)) }
    : selectReferenceTriangle(seedPositions);
  const etaArea = options.chiralityAreaRatio ?? DEFAULT_CHIRALITY_AREA_RATIO;
  const minSignedArea = etaArea * Math.max(refInfo.absArea, 1e-6);

  // 检测是否存在“先平行后转向”的惯导变化点，触发因果历史降权
  const cp = detectInsTurnChangePoint(N, origins, samples, options);
  const downWeight = options.historyDownWeight ?? DEFAULT_DOWNWEIGHT;
  const sampleWeights = samples.map(s =>
    cp.detected && s.t_us < cp.changePointUs ? downWeight : 1.0
  );

  const prevBranches = options.previous?.branches || null;
  const numRotStarts = cp.detected ? 12 : (options.previous ? 4 : 6);
  const halfBudget = options.deadline ? (options.deadline - Date.now()) / 2 : Infinity;
  const now0 = Date.now();

  const b1 = solveSingleBranchJointMap(
    seedPositions, refInfo.triangle, minSignedArea, +1, origins, samples, sampleWeights,
    { ...options, warmStart: prevBranches?.[0]?.xi || null, numRotStarts, deadline: Number.isFinite(halfBudget) ? now0 + halfBudget : Infinity }
  );
  const b2 = solveSingleBranchJointMap(
    seedPositions, refInfo.triangle, minSignedArea, -1, origins, samples, sampleWeights,
    { ...options, warmStart: prevBranches?.[1]?.xi || null, numRotStarts, deadline: options.deadline ?? Infinity }
  );

  if (!b1 || !b2) {
    throw new Error('双镜像手性保持优化未收敛');
  }

  // 成本差（>0 支持 b1，<0 支持 b2）
  const costGap = b2.cost - b1.cost;
  const winnerIdx = costGap >= 0 ? 0 : 1;
  const winner = winnerIdx === 0 ? b1 : b2;
  const sigmaGateDeg = options.sigmaGateDeg ?? DEFAULT_SIGMA_GATE_DEG;
  const scoreGate = options.scoreGate ?? DEFAULT_SCORE_GATE;

  // 因果前向评分累积（由调用方传入上一检查点累计状态与本批新增样本）
  const preqState = options.prequentialState || { blocks: 0, edges: 0, sumGap: 0 };
  const newSamples = options.newSamples || [];
  let nextPreq = { ...preqState };
  if (prevBranches && newSamples.length > 0) {
    const stepScore = evalPrequentialScore(prevBranches, origins, newSamples, options);
    nextPreq = {
      blocks: preqState.blocks + 1,
      edges: preqState.edges + stepScore.count,
      sumGap: preqState.sumGap + stepScore.sumGap
    };
  }
  const preqMeanScore = nextPreq.edges > 0 ? nextPreq.sumGap / nextPreq.edges : 0;

  const sigmaOk = Number.isFinite(winner.observability.worstLocalStdDeg) &&
    winner.observability.worstLocalStdDeg <= sigmaGateDeg;
  const nonTie = Math.abs(costGap) > 1e-6;
  const preqReady = nextPreq.blocks >= (options.minScoreBlocks ?? DEFAULT_MIN_SCORE_BLOCKS) &&
    nextPreq.edges >= (options.minScoreEdges ?? DEFAULT_MIN_SCORE_EDGES);
  const preqPassed = preqReady && Math.abs(preqMeanScore) >= scoreGate &&
    Math.sign(preqMeanScore) === Math.sign(costGap);

  // 严格因果停判门控（论文 III-C）；在样本尚不足两轮前向块但单批已呈现强区分与低不确定度时标注为可观供人工决策
  const observable = sigmaOk && nonTie && (preqPassed || (!preqReady && Math.abs(costGap) >= 4.595));

  return {
    angles: winner.theta.slice(),
    flip: winner.flip,
    cost: winner.cost,
    initial: winner.P.map(p => p.slice()),
    branches: [b1, b2],
    winnerIndex: winnerIdx,
    costGap,
    sigmaThetaMaxDeg: winner.observability.worstLocalStdDeg,
    spectrum: winner.observability.spectrum,
    prequential: { ...nextPreq, meanScore: preqMeanScore, passed: preqPassed },
    changePoint: cp,
    chiralityAreaRatio: refInfo.absArea > 0 ? Math.abs(winner.signedArea) / refInfo.absArea : 0,
    referenceTriangle: refInfo.triangle,
    observable,
    activeParameters: winner.moving.map((m, i) => (m && i > 0 ? i : -1)).filter(i => i >= 0),
    orientationKnown: winner.moving.slice(),
    gaugeFixed: true,
    motionEpsilon_m: options.motionEpsilon_m ?? 1e-3
  };
}

// ============================================================================
// 5. 边缘化协方差一致性交接（对应 handoff_marginalized_cov.m + map_planar_terminal.m）
// ============================================================================

/**
 * 从前端获胜分支导出 3(N-1) 维终端名义状态 x_T 与完整边缘化协方差 P_T。
 * 状态排列：[p_{1,x}..p_{n,x}, p_{1,y}..p_{n,y}, theta_1..theta_n]^T ∈ R^{3n}（n = N - 1）。
 */
function computeHandoffCovariance(winnerBranch, latestLocalDisplacements, options = {}) {
  const N = winnerBranch.P.length;
  const n = N - 1;
  const dim = 3 * n;
  const minPrecisionRatio = options.minPrecisionRatio ?? 1e-10;

  // 1. 计算终端相对名义状态 x_T 与解析终点雅可比 A（map_planar_terminal.m）
  const d = latestLocalDisplacements.map((u, i) => rotate2D(u, winnerBranch.theta[i]));
  const pAbs = winnerBranch.P.map((p, i) => [p[0] + d[i][0], p[1] + d[i][1]]);
  const anchorPos = pAbs[0].slice(); // 节点 0 共模平移坐标
  const x = new Array(dim);
  for (let k = 0; k < n; k++) {
    x[k] = pAbs[k + 1][0] - pAbs[0][0];
    x[n + k] = pAbs[k + 1][1] - pAbs[0][1];
    x[2 * n + k] = wrapAngle(winnerBranch.theta[k + 1]);
  }

  // 解析终点雅可比 A = [I_{2n}, M; 0, I_n]
  const A = eye(dim);
  for (let k = 0; k < n; k++) {
    A[k][2 * n + k] = -d[k + 1][1];
    A[n + k][2 * n + k] = d[k + 1][0];
  }

  // 2. 构建前端 Huber-IRLS 局部精度矩阵 H = J^T W J
  const q = winnerBranch.Jeta.length;
  const H = zeros(dim, dim);
  for (let m = 0; m < q; m++) {
    const wm = winnerBranch.wIrls[m];
    if (wm <= 0) continue;
    const row = winnerBranch.Jeta[m].concat(winnerBranch.Jtheta[m]);
    for (let a = 0; a < dim; a++) {
      const ra = row[a];
      if (ra === 0) continue;
      const wra = wm * ra;
      for (let b = a; b < dim; b++) {
        const rb = row[b];
        if (rb !== 0) H[a][b] += wra * rb;
      }
    }
  }
  for (let a = 0; a < dim; a++) {
    for (let b = 0; b < a; b++) H[a][b] = H[b][a];
  }

  // Cholesky 正定性检验与求逆
  let L = choleskySafe(H);
  let status = 'ready';
  let Psource = null;
  if (L) {
    const eigH = symmetricEigen(H).values;
    const ratio = eigH[0] > 0 ? eigH[eigH.length - 1] / eigH[0] : 0;
    if (ratio >= minPrecisionRatio) {
      Psource = invertFromCholesky(L);
    }
  }
  if (!Psource) {
    // 病态或欠激励退化时的安全正则化回退，确保后端永远不崩
    status = 'regularized-fallback';
    const Hreg = H.map((r, i) => r.map((v, j) => {
      if (i !== j) return v;
      return v + (i < 2 * n ? 1 / (0.25 * 0.25) : 1 / ((12 * Math.PI / 180) ** 2));
    }));
    const Lreg = choleskySafe(Hreg);
    Psource = Lreg ? invertFromCholesky(Lreg) : eye(dim, 0.0625);
  }

  let Pt = sym(mul(mul(A, Psource), transpose(A)));
  if (!choleskySafe(Pt)) {
    status = 'diagonal-fallback';
    Pt = eye(dim, 1);
    for (let k = 0; k < 2 * n; k++) Pt[k][k] = 0.25 * 0.25;
    for (let k = 2 * n; k < dim; k++) Pt[k][k] = (12 * Math.PI / 180) ** 2;
  }

  return { status, x, P: Pt, anchorPos, sourceCov: Psource, mapJacobian: A };
}

// ============================================================================
// 6. 统一 3(N-1) 维（5 节点 12 维）二维协同 ESKF（严格移植 paper_locked_ccs_backend.m）
// ============================================================================

class CooperativeEskf2D {
  /**
   * @param {number[]} xInit 3(N-1) 维初始名义状态 [rel_x(1..n), rel_y(1..n), theta(1..n)]
   * @param {number[][]} P0 3(N-1)x3(N-1) 初始名义协方差 P_T
   * @param {number[]} anchorPos 参考节点 0 的初始全局平移坐标 [ax, ay]
   * @param {object} options { sigmaRange, sigmaInc, nisGate }
   */
  constructor(xInit, P0, anchorPos, options = {}) {
    this.m = xInit.length;
    this.n = this.m / 3;
    this.N = this.n + 1;
    this.x = xInit.slice();
    this.anchor = [anchorPos[0], anchorPos[1]];
    this.sigmaRange = options.sigmaRange ?? DEFAULT_SIGMA_RANGE;
    this.sigmaInc = options.sigmaInc ?? DEFAULT_SIGMA_INC;
    this.stationarySigmaInc = options.stationarySigmaInc ?? DEFAULT_STATIONARY_SIGMA_INC;
    this.stationaryThreshM = options.stationaryThreshM ?? DEFAULT_STATIONARY_THRESH_M;
    this.nisGate = options.nisGate ?? DEFAULT_NIS_GATE;
    this.lockStaticNodes = options.lockStaticNodes !== false;
    this.lockedMask = new Array(this.N).fill(false);
    this.V = this.sigmaRange * this.sigmaRange;

    this.T = this._chart(this.x);
    this.P = sym(mul(mul(transpose(this.T), P0), this.T));
    if (!choleskySafe(this.P)) {
      this.P = eye(this.m, 0.05);
    }

    // Qworld = blkdiag(sigmaInc^2 * kron(I_2, I_n + 1_n 1_n^T), 0_n)
    this.Qworld = zeros(this.m, this.m);
    const s2 = this.sigmaInc * this.sigmaInc;
    for (let axis = 0; axis < 2; axis++) {
      const off = axis * this.n;
      for (let i = 0; i < this.n; i++) {
        for (let j = 0; j < this.n; j++) {
          this.Qworld[off + i][off + j] = s2 * (i === j ? 2 : 1);
        }
      }
    }
    this.Q = sym(mul(mul(transpose(this.T), this.Qworld), this.T));

    this.stats = {
      predictSteps: 0,
      rangeTotal: 0,
      rangeAccepted: 0,
      rangeRejected: 0,
      lastNis: null,
      nisSumAccepted: 0
    };
  }

  _chart(x) {
    const n = this.n;
    const T = eye(this.m);
    for (let k = 0; k < n; k++) {
      const h = x[2 * n + k];
      const c = Math.cos(h), s = Math.sin(h);
      T[k][k] = c;
      T[k][n + k] = -s;
      T[n + k][k] = s;
      T[n + k][n + k] = c;
    }
    return T;
  }

  /**
   * 惯导增量预测步：u 为 N×2 局部伪导航系步进位移增量 [[du0x,du0y], ...]。
   * 按节点独立构造 Qworld：无惯导锚点（zeroFlags[i]）或本步位移小于静止阈值时使用极小底噪且不乘 noiseScale，
   * 运动节点保持 sigmaInc * sqrt(noiseScale)。
   *
   * @param {number[][]} u N×2 局部伪导航系步进位移增量
   * @param {number} [noiseScale=1.0] 运动节点过程方差时间缩放因子
   * @param {boolean[]|null} [zeroFlags=null] 节点是否属于无惯导静止锚点
   */
  predict(u, noiseScale = 1.0, zeroFlags = null, lockedMask = null) {
    const n = this.n;
    const m = this.m;
    if (this.lockStaticNodes && Array.isArray(lockedMask) && lockedMask.length === this.N) {
      this.lockedMask = lockedMask.map(Boolean);
    } else {
      this.lockedMask = new Array(this.N).fill(false);
    }
    this.anchor[0] += u[0][0];
    this.anchor[1] += u[0][1];

    const d = new Array(this.N);
    d[0] = [u[0][0], u[0][1]];
    for (let k = 0; k < n; k++) {
      d[k + 1] = rotate2D(u[k + 1], this.x[2 * n + k]);
      this.x[k] += d[k + 1][0] - d[0][0];
      this.x[n + k] += d[k + 1][1] - d[0][1];
    }

    // F = I; F(1:2n, 2n+1:3n) = [diag(-u_{2:N,y}); diag(u_{2:N,x})]
    const F = eye(m);
    for (let k = 0; k < n; k++) {
      F[k][2 * n + k] = -u[k + 1][1];
      F[n + k][2 * n + k] = u[k + 1][0];
    }
    const FPFT = mul(mul(F, this.P), transpose(F));
    const scale = Math.max(0, noiseScale);

    // 按节点独立计算本步增量方差（锁定未移动节点方差为 0，其余静止节点不乘 noiseScale）
    const v = new Array(this.N);
    const sMove2 = scale * this.sigmaInc * this.sigmaInc;
    const sStat2 = this.stationarySigmaInc * this.stationarySigmaInc;
    for (let idx = 0; idx < this.N; idx++) {
      if (this.lockStaticNodes && this.lockedMask[idx]) {
        v[idx] = 0;
        continue;
      }
      const isZero = Array.isArray(zeroFlags) ? Boolean(zeroFlags[idx]) : false;
      const stepNorm = Math.hypot(u[idx][0], u[idx][1]);
      v[idx] = (isZero || stepNorm < this.stationaryThreshM) ? sStat2 : sMove2;
    }

    const QworldStep = zeros(m, m);
    for (let axis = 0; axis < 2; axis++) {
      const off = axis * n;
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < n; j++) {
          QworldStep[off + i][off + j] = (i === j ? v[i + 1] : 0) + v[0];
        }
      }
    }
    const Qstep = sym(mul(mul(transpose(this.T), QworldStep), this.T));
    for (let i = 0; i < m; i++) {
      for (let j = 0; j < m; j++) {
        FPFT[i][j] += Qstep[i][j];
      }
    }
    this.P = sym(FPFT);
    this.stats.predictSteps++;
  }

  /**
   * 逐边异步 UWB 量测更新（带标量卡方门限、Joseph 更新与重置雅可比）。
   * offsetI / offsetJ 可选：若测距采样时刻略早于最新位置时刻，允许附加旋转后的局部偏移。
   */
  updateRange(i, j, measuredDist, offsetI = [0, 0], offsetJ = [0, 0]) {
    if (i === j || !Number.isFinite(measuredDist) || measuredDist <= 0) return { accepted: false, nis: NaN };
    if (this.lockStaticNodes && this.lockedMask[i] && this.lockedMask[j]) {
      return { accepted: false, nis: 0, skippedLocked: true };
    }
    const n = this.n;
    const m = this.m;

    const pRel = new Array(this.N);
    pRel[0] = [0, 0];
    for (let k = 0; k < n; k++) pRel[k + 1] = [this.x[k], this.x[n + k]];

    const dx = (pRel[i][0] + offsetI[0]) - (pRel[j][0] + offsetJ[0]);
    const dy = (pRel[i][1] + offsetI[1]) - (pRel[j][1] + offsetJ[1]);
    const z = Math.hypot(dx, dy);
    if (!(z >= 1e-7) || !Number.isFinite(z)) return { accepted: false, nis: NaN };

    const Hnom = new Array(m).fill(0);
    if (i > 0) { Hnom[i - 1] = dx / z; Hnom[n + i - 1] = dy / z; }
    if (j > 0) { Hnom[j - 1] = -dx / z; Hnom[n + j - 1] = -dy / z; }

    // H = Hnom * T
    const H = new Array(m).fill(0);
    for (let col = 0; col < m; col++) {
      let s = 0;
      for (let row = 0; row < m; row++) {
        if (Hnom[row] !== 0) s += Hnom[row] * this.T[row][col];
      }
      H[col] = s;
    }

    // PH = P * H^T, f = H * PH + V
    const PH = new Array(m).fill(0);
    for (let row = 0; row < m; row++) {
      let s = 0;
      const Pr = this.P[row];
      for (let col = 0; col < m; col++) s += Pr[col] * H[col];
      PH[row] = s;
    }
    let f = this.V;
    for (let col = 0; col < m; col++) f += H[col] * PH[col];
    if (!(f > 0) || !Number.isFinite(f)) return { accepted: false, nis: NaN };

    const v = measuredDist - z;
    const nis = (v * v) / f;
    this.stats.rangeTotal++;
    this.stats.lastNis = nis;

    if (nis > this.nisGate) {
      this.stats.rangeRejected++;
      return { accepted: false, nis, innovation: v };
    }

    // 卡尔曼增益 K = PH / f；开启锁定未移动节点时，严格置零锁定节点的位移与航向增益
    const K = PH.map(val => val / f);
    if (this.lockStaticNodes) {
      for (let k = 0; k < n; k++) {
        if (this.lockedMask[k + 1]) {
          K[k] = 0;
          K[n + k] = 0;
          K[2 * n + k] = 0;
        }
      }
    }
    // Joseph 稳定协方差更新：P = (I - K H) P (I - K H)^T + V K K^T
    const M = eye(m);
    for (let r = 0; r < m; r++) {
      for (let c = 0; c < m; c++) M[r][c] -= K[r] * H[c];
    }
    const Pnext = mul(mul(M, this.P), transpose(M));
    for (let r = 0; r < m; r++) {
      for (let c = 0; c < m; c++) Pnext[r][c] += this.V * K[r] * K[c];
    }

    // 误差注入：x = x + T * (K * v)
    const Kv = K.map(val => val * v);
    for (let r = 0; r < m; r++) {
      let delta = 0;
      for (let c = 0; c < m; c++) delta += this.T[r][c] * Kv[c];
      this.x[r] += delta;
    }
    for (let k = 0; k < n; k++) this.x[2 * n + k] = wrapAngle(this.x[2 * n + k]);

    // 重置雅可比：G = T_new^T * T, P = G * Pnext * G^T
    const Tnew = this._chart(this.x);
    const G = mul(transpose(Tnew), this.T);
    this.P = sym(mul(mul(G, sym(Pnext)), transpose(G)));
    this.T = Tnew;
    this.Q = sym(mul(mul(transpose(this.T), this.Qworld), this.T));

    this.stats.rangeAccepted++;
    this.stats.nisSumAccepted += nis;
    return { accepted: true, nis, innovation: v };
  }

  /** 返回所有 N 个节点在共同内部参考系下的当前二维位置及在线修正航向。 */
  getPositionsAndHeadings() {
    const positions = new Array(this.N);
    const headings = new Array(this.N);
    positions[0] = [this.anchor[0], this.anchor[1]];
    headings[0] = 0;
    for (let k = 0; k < this.n; k++) {
      positions[k + 1] = [this.anchor[0] + this.x[k], this.anchor[1] + this.x[this.n + k]];
      headings[k + 1] = this.x[2 * this.n + k];
    }
    return { positions, headings };
  }
}

module.exports = {
  DEFAULT_HUBER_K,
  DEFAULT_SIGMA_RANGE,
  DEFAULT_SIGMA_INC,
  DEFAULT_STATIONARY_SIGMA_INC,
  DEFAULT_STATIONARY_THRESH_M,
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
  wrapAngle,
  symmetricEigen,
  choleskySafe,
  solveLinear,
  signedDoubleArea,
  selectReferenceTriangle,
  sparseSmacofHuber,
  evalHeadingObservability,
  detectInsTurnChangePoint,
  solveChiralityAsyncInit,
  computeHandoffCovariance,
  CooperativeEskf2D
};
