'use strict';

const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

function ipToInt(ip) {
  const parts = String(ip).split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return 0;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function intToIp(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function netmaskToCidr(mask) {
  const m = ipToInt(mask);
  let bits = 0;
  for (let i = 31; i >= 0; i--) {
    if ((m >>> i) & 1) bits++;
    else break;
  }
  return bits;
}

function pingHost(ip, timeoutMs) {
  return new Promise(resolve => {
    const waitMs = Math.max(200, Math.round(timeoutMs));
    const args = process.platform === 'win32'
      ? ['-n', '1', '-w', String(waitMs), ip]
      : ['-c', '1', '-W', String(Math.max(1, Math.ceil(waitMs / 1000))), ip];
    execFile('ping', args, { timeout: waitMs + 1000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(/TTL=/i.test(stdout || '') || process.platform !== 'win32');
    });
  });
}

function httpGetJson(ip, reqPath, timeoutMs = 1200) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: ip, port: 80, path: reqPath, timeout: timeoutMs }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error('JSON 解析失败'));
        }
      });
    });
    req.on('timeout', () => {
      req.destroy(new Error('HTTP 超时'));
    });
    req.on('error', reject);
  });
}

function inspectFirmwareFile(filePath) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size < 256) {
    throw new Error('固件文件无效或过小');
  }
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  let version = null;
  const textSample = buf.toString('latin1');
  const markerMatch = textSample.match(/FWVER:([0-9]+\.[0-9]+\.[0-9]+);/);
  if (markerMatch) {
    version = markerMatch[1];
  } else if (buf.length >= 80) {
    // esp_app_desc_t starts at offset 0x20 in ESP32-C6 image; magic = 0xabcd5432 (LE)
    const magic = buf.readUInt32LE(0x20);
    if (magic === 0xabcd5432) {
      const verRaw = buf.subarray(0x30, 0x50).toString('utf8').replace(/\0.*$/, '').trim();
      if (verRaw) version = verRaw;
    }
  }

  return {
    filePath,
    fileName: require('node:path').basename(filePath),
    size: buf.length,
    sha256,
    version: version || '未知版本'
  };
}

function createNetworkOtaManager({ emitIpProgress, emitIpResult, emitOtaProgress, callWorker }) {
  let cancelScanFlag = false;
  let scanning = false;
  const wifiDevices = new Map();
  const activeWifiReqs = new Map();
  const abortedWifiIps = new Set();

  function getLocalSubnets() {
    const interfaces = os.networkInterfaces();
    const list = [];
    const seen = new Set();
    for (const [ifname, addrs] of Object.entries(interfaces)) {
      for (const addr of addrs || []) {
        if (addr.family !== 'IPv4' || addr.internal) continue;
        const cidr = netmaskToCidr(addr.netmask);
        if (cidr < 16 || cidr > 30) continue;
        const ipInt = ipToInt(addr.address);
        const maskInt = cidr === 0 ? 0 : (0xffffffff << (32 - cidr)) >>> 0;
        const base = intToIp((ipInt & maskInt) >>> 0);
        const key = `${base}/${cidr}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({ base, cidr, ifname, localIp: addr.address, subnet: key });
      }
    }
    return list;
  }

  function cancelScan() {
    cancelScanFlag = true;
    return { ok: true };
  }

  async function scanIPs({ ips = [], timeout = 800, concurrency = 64 } = {}) {
    if (!Array.isArray(ips) || ips.length === 0) return { ok: true, total: 0, found: 0 };
    if (scanning) {
      cancelScanFlag = true;
      await new Promise(r => setTimeout(r, 120));
    }
    cancelScanFlag = false;
    scanning = true;

    let done = 0;
    let found = 0;
    const total = ips.length;
    let cursor = 0;

    async function worker() {
      while (!cancelScanFlag) {
        const idx = cursor++;
        if (idx >= total) return;
        const ip = ips[idx];
        let status = 'offline';
        let device = null;

        const alive = await pingHost(ip, timeout * 2);
        if (cancelScanFlag) return;

        if (alive) {
          status = 'ping';
          emitIpResult({ ip, status: 'ping' });
          try {
            const data = await httpGetJson(ip, '/api/device', timeout);
            if (data && data.system && data.uwb) {
              status = 'green';
              found++;
              device = {
                ip,
                rac_addr: data.system.rac_addr ?? null,
                fw_version: data.system.fw_version || null,
                ssid: data.system.ssid || '',
                ap_running: Boolean(data.system.ap_running),
                uwb_state: data.uwb.state ?? null,
                battery_mv: data.battery?.millivolts ?? null,
                lastSeen: Date.now()
              };
              wifiDevices.set(ip, device);
            }
          } catch {
            // Keep 'ping' status if HTTP /api/device is not available
          }
        }

        done++;
        emitIpResult({ ip, status, device });
        emitIpProgress({ done, total, ip, status });
      }
    }

    const poolSize = Math.min(Math.max(1, concurrency), total);
    await Promise.all(Array.from({ length: poolSize }, () => worker()));
    scanning = false;
    return { ok: true, cancelled: cancelScanFlag, done, total, found };
  }

  function getWifiDevices() {
    return [...wifiDevices.values()].sort((a, b) => ipToInt(a.ip) - ipToInt(b.ip));
  }

  function removeWifiDevice(ip) {
    wifiDevices.delete(ip);
    return { ok: true, devices: getWifiDevices() };
  }

  function clearWifiDevices() {
    wifiDevices.clear();
    return { ok: true, devices: [] };
  }

  async function queryWifiDeviceVersion(ip) {
    try {
      const info = await httpGetJson(ip, '/api/ota/info', 2500);
      const existing = wifiDevices.get(ip) || { ip };
      existing.fw_version = info.version || existing.fw_version || null;
      existing.partition = info.partition || null;
      existing.lastSeen = Date.now();
      wifiDevices.set(ip, existing);
      return { ok: true, ip, info };
    } catch (error) {
      return { ok: false, ip, error: error.message };
    }
  }

  function postBinaryOta(ip, buf, sha256, targetVersion, onUploadProgress) {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: ip,
        port: 80,
        path: '/api/ota',
        method: 'POST',
        timeout: 30000,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(buf.length),
          'X-OTA-SHA256': sha256,
          'X-OTA-Version': targetVersion || ''
        }
      }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          activeWifiReqs.delete(ip);
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch {}
          if (res.statusCode === 200 && parsed?.ok) {
            resolve(parsed);
          } else {
            reject(new Error(parsed?.reason || `HTTP ${res.statusCode}`));
          }
        });
      });

      activeWifiReqs.set(ip, req);
      req.on('timeout', () => {
        req.destroy(new Error('HTTP OTA 上传超时'));
      });
      req.on('error', err => {
        activeWifiReqs.delete(ip);
        reject(err);
      });

      const CHUNK = 4096;
      let offset = 0;

      function pump() {
        while (offset < buf.length) {
          if (abortedWifiIps.has(ip)) {
            req.destroy(new Error('用户已取消升级'));
            return;
          }
          const end = Math.min(offset + CHUNK, buf.length);
          const slice = buf.subarray(offset, end);
          offset = end;
          const pct = Math.min(99, Math.round((offset * 100) / buf.length));
          onUploadProgress(pct, offset, buf.length);
          if (!req.write(slice)) {
            req.once('drain', pump);
            return;
          }
        }
        req.end();
      }
      pump();
    });
  }

  async function runSingleWifiOta(ip, fwInfo, buf) {
    const targetKey = `wifi:${ip}`;
    abortedWifiIps.delete(ip);
    const emit = (patch) => emitOtaProgress({ targetKey, type: 'wifi', id: ip, ...patch });

    try {
      emit({ state: 'running', stage: 'query', sendPercent: 0, ackPercent: 0, message: '查询设备版本...' });
      let oldVersion = wifiDevices.get(ip)?.fw_version || null;
      try {
        const info = await httpGetJson(ip, '/api/ota/info', 2500);
        if (info?.version) oldVersion = info.version;
      } catch {}

      emit({
        state: 'running',
        stage: 'transfer',
        oldVersion,
        sendPercent: 0,
        ackPercent: 0,
        message: '正在通过 Wi-Fi 上传固件...'
      });

      let lastEmit = 0;
      const res = await postBinaryOta(ip, buf, fwInfo.sha256, fwInfo.version, (pct, sent, total) => {
        const now = Date.now();
        if (now - lastEmit >= 120 || pct >= 99) {
          lastEmit = now;
          emit({
            state: 'running',
            stage: 'transfer',
            oldVersion,
            sendPercent: pct,
            ackPercent: pct,
            message: `上传中 ${pct}% (${(sent / 1024).toFixed(0)}/${(total / 1024).toFixed(0)} KB)`
          });
        }
      });

      emit({
        state: 'running',
        stage: 'reboot',
        oldVersion: res.old_version || oldVersion,
        sendPercent: 100,
        ackPercent: 100,
        message: '校验通过，等待设备重启...'
      });

      await new Promise(r => setTimeout(r, 2000));
      let newVersion = res.target_version || fwInfo.version;
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && !abortedWifiIps.has(ip)) {
        try {
          const postInfo = await httpGetJson(ip, '/api/ota/info', 1500);
          if (postInfo?.version) {
            newVersion = postInfo.version;
            const existing = wifiDevices.get(ip) || { ip };
            existing.fw_version = newVersion;
            existing.partition = postInfo.partition;
            existing.lastSeen = Date.now();
            wifiDevices.set(ip, existing);
            break;
          }
        } catch {}
        await new Promise(r => setTimeout(r, 1000));
      }

      emit({
        state: 'done',
        stage: 'done',
        oldVersion: res.old_version || oldVersion,
        newVersion,
        sendPercent: 100,
        ackPercent: 100,
        message: `升级完成 (${newVersion || '已重启'})`
      });
      return { ok: true, targetKey, newVersion };
    } catch (error) {
      const cancelled = abortedWifiIps.has(ip);
      emit({
        state: cancelled ? 'cancelled' : 'error',
        stage: 'error',
        message: cancelled ? '已取消' : `升级失败：${error.message}`
      });
      return { ok: false, targetKey, error: error.message };
    }
  }

  async function startBatchOta({ targets = [], filePath }) {
    if (!Array.isArray(targets) || targets.length === 0) {
      throw new Error('请至少选择一台目标设备');
    }
    const fwInfo = inspectFirmwareFile(filePath);
    const buf = fs.readFileSync(filePath);

    const tasks = targets.map(t => {
      if (t.type === 'wifi') {
        return runSingleWifiOta(t.id, fwInfo, buf);
      }
      if (t.type === 'serial') {
        return callWorker('runSerialOta', {
          path: t.id,
          filePath,
          sha256: fwInfo.sha256,
          targetVersion: fwInfo.version,
          totalSize: fwInfo.size
        });
      }
      return Promise.resolve({ ok: false, error: '未知目标类型' });
    });

    const settled = await Promise.allSettled(tasks);
    return { ok: true, results: settled.map(s => s.status === 'fulfilled' ? s.value : { ok: false, error: s.reason?.message }) };
  }

  async function interruptOta(targets = []) {
    for (const [ip, req] of activeWifiReqs.entries()) {
      abortedWifiIps.add(ip);
      try { req.destroy(new Error('用户已取消升级')); } catch {}
    }
    try {
      await callWorker('interruptSerialOta', { paths: targets.filter(t => t.type === 'serial').map(t => t.id) });
    } catch {}
    return { ok: true };
  }

  return {
    getLocalSubnets,
    scanIPs,
    cancelScan,
    getWifiDevices,
    removeWifiDevice,
    clearWifiDevices,
    queryWifiDeviceVersion,
    inspectFirmwareFile,
    startBatchOta,
    interruptOta
  };
}

module.exports = { createNetworkOtaManager };
