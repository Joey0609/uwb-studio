'use strict';
const {contextBridge, ipcRenderer} = require('electron');
const invoke=(name,args)=>ipcRenderer.invoke('uwb:'+name,args);
contextBridge.exposeInMainWorld('uwb',Object.freeze({
  listPorts:()=>invoke('listPorts'),probeSerialPort:args=>invoke('probeSerialPort',args),
  connect:args=>invoke('connect',args),
  disconnect:path=>invoke('disconnect',path),removePort:path=>invoke('removePort',path),send:args=>invoke('send',args),
  control:args=>invoke('control',args),
  setMode:args=>invoke('setMode',args),nodeControl:args=>invoke('nodeControl',args),export:args=>invoke('export',args),
  chooseExperimentDirectory:()=>invoke('chooseExperimentDirectory'),getSettings:()=>invoke('getSettings'),setSettings:patch=>invoke('setSettings',patch),
  getSnapshot:()=>invoke('getSnapshot'),
  localizationAction:args=>invoke('localizationAction',args),replayAction:args=>invoke('replayAction',args),fileReplayAction:args=>invoke('fileReplayAction',args),
  copyText:value=>invoke('copyText',value),
  updateAction:args=>invoke('updateAction',args),
  getSubnets:()=>invoke('getSubnets'),scanIPs:args=>invoke('scanIPs',args),cancelScan:()=>invoke('cancelScan'),
  getWifiDevices:()=>invoke('getWifiDevices'),
  removeWifiDevice:ip=>invoke('removeWifiDevice',ip),
  clearWifiDevices:()=>invoke('clearWifiDevices'),
  querySerialFirmwareInfo:args=>invoke('querySerialFirmwareInfo',args),
  queryWifiFirmwareInfo:ip=>invoke('queryWifiFirmwareInfo',ip),
  selectOtaBin:()=>invoke('selectOtaBin'),inspectOtaBin:filePath=>invoke('inspectOtaBin',filePath),
  startOta:args=>invoke('startOta',args),interruptOta:targets=>invoke('interruptOta',targets),
  onIpScanProgress:cb=>{const l=(_e,d)=>cb(d);ipcRenderer.on('uwb:ipScanProgress',l);return()=>ipcRenderer.removeListener('uwb:ipScanProgress',l);},
  onIpScanResult:cb=>{const l=(_e,d)=>cb(d);ipcRenderer.on('uwb:ipScanResult',l);return()=>ipcRenderer.removeListener('uwb:ipScanResult',l);},
  onOtaProgress:cb=>{const l=(_e,d)=>cb(d);ipcRenderer.on('uwb:otaProgress',l);return()=>ipcRenderer.removeListener('uwb:otaProgress',l);},
  onUpdateStatus:callback=>{const listener=(_event,data)=>callback(data);ipcRenderer.on('uwb:updateStatus',listener);return()=>ipcRenderer.removeListener('uwb:updateStatus',listener);},
  onSnapshot:callback=>{const listener=(_event,data)=>callback(data);ipcRenderer.on('uwb:snapshot',listener);return()=>ipcRenderer.removeListener('uwb:snapshot',listener);}
}));
