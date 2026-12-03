'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { SerialPort } = require('serialport');

class NodeWebSerialPort {
  constructor(portPath, { vendorId = 0x303a, productId = 0x1001 } = {}) {
    this.portPath = portPath;
    this.vendorId = vendorId;
    this.productId = productId;
    this.port = null;
    this.signals = { dtr: false, rts: false };
    this.readable = null;
    this.writable = null;
    this._readController = null;
  }

  getInfo() {
    return {
      usbVendorId: this.vendorId,
      usbProductId: this.productId
    };
  }

  async open({ baudRate = 115200 } = {}) {
    if (this.port?.isOpen) return;
    const sp = new SerialPort({ path: this.portPath, baudRate, autoOpen: false, highWaterMark: 65536 });
    this.port = sp;

    await new Promise((resolve, reject) => sp.open(err => (err ? reject(err) : resolve())));

    this.readable = new ReadableStream({
      start: controller => {
        this._readController = controller;
        sp.on('data', chunk => {
          if (this._readController) {
            try { this._readController.enqueue(new Uint8Array(chunk)); } catch {}
          }
        });
        sp.on('close', () => {
          if (this._readController) {
            try { this._readController.close(); } catch {}
            this._readController = null;
          }
        });
        sp.on('error', err => {
          if (this._readController) {
            try { this._readController.error(err); } catch {}
            this._readController = null;
          }
        });
      },
      cancel: () => {
        this._readController = null;
      }
    });

    this.writable = new WritableStream({
      write: chunk => new Promise((resolve, reject) => {
        if (!sp.isOpen) return reject(new Error('串口未打开'));
        sp.write(Buffer.from(chunk), err => (err ? reject(err) : resolve()));
      })
    });
  }

  async setBaudRate(baudRate) {
    if (!this.port?.isOpen) return;
    await new Promise((resolve, reject) => {
      this.port.update({ baudRate }, err => (err ? reject(err) : resolve()));
    });
  }

  async setSignals({ dataTerminalReady, requestToSend } = {}) {
    if (typeof dataTerminalReady === 'boolean') this.signals.dtr = dataTerminalReady;
    if (typeof requestToSend === 'boolean') this.signals.rts = requestToSend;
    if (!this.port?.isOpen) return;
    await new Promise((resolve, reject) => {
      this.port.set({ dtr: this.signals.dtr, rts: this.signals.rts }, err => (err ? reject(err) : resolve()));
    });
  }

  async close() {
    const sp = this.port;
    this.port = null;
    if (this._readController) {
      try { this._readController.close(); } catch {}
      this._readController = null;
    }
    if (sp?.isOpen) {
      await new Promise(resolve => sp.close(() => resolve()));
    }
  }
}

async function flashSerialWithEsptool({
  path: portPath,
  filePath,
  vendorId = 0x303a,
  productId = 0x1001,
  onProgress,
  isAborted
}) {
  const { ESPLoader, Transport } = await import('esptool-js');
  const buf = fs.readFileSync(filePath);
  const appData = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  // Reset otadata (0xf000, 8KB) to 0xFF so dual-OTA bootloader always boots ota_0 (0x20000).
  const otaDataErase = new Uint8Array(8192).fill(0xff);

  const webPort = new NodeWebSerialPort(portPath, { vendorId, productId });
  const transport = new Transport(webPort, false);

  const terminal = {
    clean() {},
    writeLine() {},
    write() {}
  };

  let loader = null;
  try {
    onProgress?.({ stage: 'connect', percent: 0, message: '正在连接芯片 Bootloader...' });
    loader = new ESPLoader({
      transport,
      baudrate: 460800,
      romBaudrate: 115200,
      terminal
    });

    const chip = await loader.main();
    if (isAborted?.()) throw new Error('用户已取消升级');

    onProgress?.({ stage: 'flash', percent: 2, message: `已识别 ${chip}，开始烧录...` });

    const dir = path.dirname(filePath);
    const blPath = path.join(dir, 'bootloader', 'bootloader.bin');
    const ptPath = path.join(dir, 'partition_table', 'partition-table.bin');
    const otaInitPath = path.join(dir, 'ota_data_initial.bin');
    const hasFullBuild = fs.existsSync(blPath) && fs.existsSync(ptPath) && fs.existsSync(otaInitPath);

    const fileArray = hasFullBuild
      ? [
          { data: new Uint8Array(fs.readFileSync(blPath)), address: 0x0 },
          { data: new Uint8Array(fs.readFileSync(ptPath)), address: 0x8000 },
          { data: new Uint8Array(fs.readFileSync(otaInitPath)), address: 0xf000 },
          { data: appData, address: 0x20000 }
        ]
      : [
          { data: otaDataErase, address: 0xf000 },
          { data: appData, address: 0x20000 }
        ];
    const appIndex = fileArray.length - 1;

    await loader.writeFlash({
      fileArray,
      flashSize: '4MB',
      flashMode: 'dio',
      flashFreq: '80m',
      eraseAll: false,
      compress: true,
      reportProgress: (fileIndex, written, total) => {
        if (isAborted?.()) return;
        if (fileIndex !== appIndex) return;
        const pct = total > 0 ? Math.min(99, Math.round((written * 100) / total)) : 0;
        onProgress?.({
          stage: 'flash',
          percent: pct,
          message: `esptool 烧录中 ${pct}% (${(written / 1024).toFixed(0)}/${(total / 1024).toFixed(0)} KB)`
        });
      },
      calculateMD5Hash: image => crypto.createHash('md5').update(image).digest('hex')
    });

    onProgress?.({ stage: 'reset', percent: 100, message: '烧录校验完成，正在重启设备...' });
    await loader.after('hard_reset');
    return { ok: true, chip };
  } finally {
    try { await transport.disconnect(); } catch {}
    try { await webPort.close(); } catch {}
  }
}

module.exports = { flashSerialWithEsptool };
