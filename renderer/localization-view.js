"use strict";
(() => {
  const $=id=>document.getElementById(id),api=window.uwb,positionCells=window.UwbPositionCells,distanceMatrix=window.UwbDistanceMatrix;
  const make=(tag,cls,txt)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(txt!==undefined)e.textContent=txt;return e;};
  const main=$('main-content'),overview=$('overview-section'),aggregate=$('aggregate-view'),history=document.querySelector('.history-panel'),terminal=$('terminal-section');
  const pageContainer=make('div','workspace-pages');main.append(pageContainer);
  const pages={};for(const key of ['overview','swarm','netlib','terminal','localization','file-replay','replay']){const e=make('div','workspace-page');e.dataset.page=key;e.hidden=key!=='overview';pages[key]=e;pageContainer.append(e);}
  aggregate.remove();
  const nodes=make('section','panel summary-panel');
  const heading=make('div','workspace-toolbar');heading.append(make('div','','节点汇总与详情'));
  nodes.append(heading);while(aggregate.children.length>1)nodes.append(aggregate.children[1]);nodes.id='aggregate-view';
  window.UwbModesView.mountOverview(pages.overview,{aggregatePanel:nodes});
  window.UwbModesView.mountSwarm(pages.swarm,{overviewSection:overview,historyPanel:history});
  window.UwbModesView.mountNetlib(pages.netlib);
  pages.terminal.append(terminal);
  window.UwbReplayView.mount(pages.replay);
  window.UwbFileReplayView?.mount(pages['file-replay'],()=>selectPage('localization'));
  const host=pages.localization;
  host.innerHTML=`<section class="panel loc-unified-card"><div class="localization-header"><div class="workspace-toolbar"><div><h2>协同定位</h2><span class="section-note" id="location-clock-status" role="status" hidden>跳过时钟检查</span></div><div class="phase-track" id="location-phases"><div data-phase="0"><span>等待开始</span></div><div data-phase="1"><b>01</b><span>静止采集</span></div><div data-phase="2"><b>02</b><span>初始位置</span></div><div data-phase="3"><b>03</b><span>位置修正</span></div></div><div class="section-actions"><div class="loc-mode-group" role="group" aria-label="定位数据源模式"><button type="button" class="loc-mode-btn active" id="loc-mode-netlib">NetLib</button><button type="button" class="loc-mode-btn" id="loc-mode-swarm">Swarm</button></div><select id="location-source" aria-label="定位数据来源"><option value="">选择一个观察串口</option></select><button type="button" class="button" id="location-settings">设置</button><button type="button" class="button" id="location-discard" disabled>丢弃并重置</button><button class="button" id="location-reset" disabled>重置</button><button class="button primary" id="location-start" disabled>开始</button><label class="compact-label loc-auto-toggle" title="按论文判据自动进入下一阶段"><input type="checkbox" id="loc-auto-mode">自动模式</label><button class="button primary" id="location-advance">进入移动初始化</button></div></div><p class="location-status" id="location-status" role="alert" hidden></p></div>
  <div class="lab-metrics" id="loc-metrics"><div class="lab-metric-item"><span class="lab-metric-label">阶段</span><strong class="lab-metric-value" id="loc-kpi-stage">等待开始</strong></div><div class="lab-metric-item accent"><span class="lab-metric-label">定位模式</span><strong class="lab-metric-value" id="loc-kpi-mode">NetLib</strong></div><div class="lab-metric-item"><span class="lab-metric-label">节点数</span><strong class="lab-metric-value" id="loc-kpi-nodes">0</strong></div><div class="lab-metric-item"><span class="lab-metric-label">有效边</span><strong class="lab-metric-value" id="loc-kpi-valid">0</strong></div><div class="lab-metric-item"><span class="lab-metric-label">过期/缺边</span><strong class="lab-metric-value" id="loc-kpi-missing">0</strong></div><div class="lab-metric-item"><span class="lab-metric-label">观察串口</span><strong class="lab-metric-value" id="loc-kpi-port">未选择</strong></div></div>
  <div class="location-workspace"><div class="location-plot-panel"><div class="section-heading"><div class="heading-inline"><h2>动态拓扑与轨迹</h2><span class="section-note">m · 相对坐标系</span></div><div class="section-actions"><label class="compact-label"><input type="checkbox" id="show-edges" checked>测距连线</label><label class="compact-label"><input type="checkbox" id="show-trail" checked>协同ESKF轨迹</label><label class="compact-label"><input type="checkbox" id="show-raw" checked>原始INS轨迹</label><button class="button small" id="location-fit">适应画面</button></div></div><div class="location-chart-wrap"><canvas id="location-chart" aria-label="节点相对位置及原始和修正轨迹" role="img"></canvas><div class="location-chart-empty" id="location-empty">等待完整距离拓扑</div></div><div class="location-legend" id="location-legend"></div></div><div class="location-matrix-panel"><div class="section-heading"><div><h2 id="location-matrix-title">实时距离矩阵</h2></div><div class="section-actions"><span id="location-matrix-updated" class="section-note">上次更新 —</span><span id="location-node-count" class="section-note"></span><div class="loc-view-tabs"><button type="button" class="loc-view-tab" id="loc-view-list">列表</button><button type="button" class="loc-view-tab active" id="loc-view-matrix">矩阵</button></div></div></div><div class="loc-edge-table-wrap" id="loc-edge-list-wrap" hidden><table class="loc-edge-table"><thead><tr><th>节点对</th><th>距离 (m)</th><th>状态</th></tr></thead><tbody id="loc-edge-tbody"></tbody></table></div><div class="location-matrix-scroll" id="loc-matrix-wrap"><table class="distance-matrix location-matrix" id="location-matrix" aria-label="定位使用的距离矩阵"></table></div></div></div>
  <div class="loc-bottom-grid"><div class="loc-coord-panel"><div class="section-heading"><h2>节点坐标估计</h2><span class="section-note" id="loc-coord-note">等待定位结果</span></div><div class="loc-coord-wrap"><table class="loc-edge-table"><thead><tr><th>节点</th><th>X (m)</th><th>Y (m)</th><th>Z (m)</th><th>状态</th></tr></thead><tbody id="loc-coord-tbody"></tbody></table></div></div><div class="loc-terminal-panel"><div class="section-heading"><div class="heading-inline"><h2>终端显示</h2><span class="section-note" id="loc-term-port">未选择串口</span></div><div class="section-actions"><select id="loc-term-dir" aria-label="过滤终端方向"><option value="all">全部</option><option value="rx">RX</option><option value="tx">TX</option></select><button type="button" class="button small" id="loc-term-pause">暂停</button><button type="button" class="button small" id="loc-term-clear">清空</button></div></div><div class="loc-terminal-lines terminal-lines" id="loc-terminal-lines" role="log" aria-label="定位页紧凑串口终端" aria-live="off"><div class="terminal-empty">等待串口输出</div></div><form class="command-form loc-command-form" id="loc-command-form"><span class="command-prompt">›</span><input id="loc-command-input" placeholder="输入串口指令…" autocomplete="off" spellcheck="false" aria-label="串口指令"><button class="button primary small" type="submit">发送</button></form></div></div></section>
  <dialog id="loc-settings-dialog" class="modal settings-modal" aria-labelledby="loc-settings-title"><div class="modal-heading"><div><h2 id="loc-settings-title">协同定位参数设置</h2></div><button type="button" class="icon-button button" id="loc-settings-close-x" aria-label="关闭"><svg><use href="#i-close"/></svg></button></div><div class="settings-content"><section><h3>轮询与时间对齐</h3><div class="loc-settings-grid"><label class="compact-label">NetLib 轮询间隔 (ms)<input type="number" id="loc-netlib-period" min="200" max="10000" step="50" value="1000"></label><label class="compact-label">时间对齐容差 (ms)<input type="number" id="loc-opt-alignment-ms" min="20" max="2000" step="10" value="250"></label></div></section><section><h3>ESKF 与鲁棒初始化参数</h3><div class="loc-settings-grid"><label class="compact-label">UWB 测距标准差 sigmaRange (m)<input type="number" id="loc-opt-sigma-range" min="0.01" max="10" step="0.01" value="0.30"></label><label class="compact-label">惯导增量标准差 sigmaInc (m)<input type="number" id="loc-opt-sigma-inc" min="0.0001" max="5" step="0.001" value="0.01"></label><label class="compact-label">Huber 鲁棒核阈值 huberK<input type="number" id="loc-opt-huber-k" min="0.3" max="10" step="0.1" value="1.5"></label><label class="compact-label">ESKF 卡方门限 nisGate<input type="number" id="loc-opt-nis-gate" min="1" max="100" step="0.1" value="6.63"></label><label class="compact-label">航向可观门限 sigmaGateDeg (°)<input type="number" id="loc-opt-sigma-gate" min="5" max="180" step="1" value="60"></label><label class="compact-label"><input type="checkbox" id="loc-opt-lock-static" checked>锁定未移动节点</label></div></section></div><div class="modal-footer"><button type="button" class="button" id="loc-settings-defaults">恢复默认</button><div class="section-actions"><button type="button" class="button" id="loc-settings-cancel">取消</button><button type="button" class="button primary" id="loc-settings-save">保存</button></div></div></dialog>`;
  let current='overview',snapshot={},manualView=false,view=null,drag=null,sourceKey='',matrixKey='',locMode='netlib',edgeViewMode='matrix',termPaused=false,termKey='',idlePreviewStamp=0;
  const termCleared=new Set();
  const termTime=ms=>{const d=new Date(ms||Date.now());return `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}.${String(d.getMilliseconds()).padStart(3,'0')}`;};
  function renderCompactTerminal(data,preferredPath){
    const ports=data.ports||[];
    const port=ports.find(p=>p.path===preferredPath)||ports.find(p=>p.connected)||ports[0]||null;
    const dir=$('loc-term-dir')?.value||'all';
    $('loc-term-port').textContent=port?`${port.path}${port.connected?'':' · 已断开'}`:'未连接串口';
    const input=$('loc-command-input'),submit=$('loc-command-form')?.querySelector('button');
    const canSend=!!(api&&port?.connected);
    if(input)input.disabled=!canSend;
    if(submit)submit.disabled=!canSend;
    $('loc-term-pause').disabled=!port;
    $('loc-term-clear').disabled=!port;
    const host=$('loc-terminal-lines');
    if(!host||termPaused)return;
    const lines=port?(port.lines||[]).filter(l=>!termCleared.has(`${port.path}:${l.id}`)&&(dir==='all'||l.direction===dir)).slice(-120):[];
    const key=`${port?.path||''}|${dir}|${lines.map(l=>l.id).join(',')}`;
    if(key===termKey)return;
    termKey=key;
    if(!lines.length){host.replaceChildren(make('div','terminal-empty',port?'暂无匹配输出':'等待串口输出'));return;}
    const frag=document.createDocumentFragment();
    for(const l of lines){
      const d=l.direction==='tx'?'tx':l.direction==='rx'?'rx':'system';
      const row=make('div',`terminal-line ${d}`);
      row.append(make('span','line-time',termTime(l.time)),make('span','line-direction',d==='tx'?'TX':d==='rx'?'RX':'·'),make('span','line-text',l.text||''));
      frag.append(row);
    }
    host.replaceChildren(frag);
    host.scrollTop=host.scrollHeight;
    requestAnimationFrame(()=>{host.scrollTop=host.scrollHeight;});
  }
  $('loc-term-dir')?.addEventListener('change',()=>{termKey='';renderCompactTerminal(snapshot,snapshot.localization?.source||$('location-source').value);});
  $('loc-term-pause')?.addEventListener('click',()=>{termPaused=!termPaused;$('loc-term-pause').textContent=termPaused?'继续':'暂停';if(!termPaused){termKey='';renderCompactTerminal(snapshot,snapshot.localization?.source||$('location-source').value);}});
  $('loc-term-clear')?.addEventListener('click',()=>{const ports=snapshot.ports||[],p=ports.find(x=>x.path===(snapshot.localization?.source||$('location-source').value))||ports.find(x=>x.connected)||ports[0];if(p)for(const l of p.lines||[])termCleared.add(`${p.path}:${l.id}`);termKey='';renderCompactTerminal(snapshot,p?.path);});
  $('loc-command-form')?.addEventListener('submit',async e=>{e.preventDefault();const val=$('loc-command-input').value.trim();const ports=snapshot.ports||[],p=ports.find(x=>x.path===(snapshot.localization?.source||$('location-source').value))||ports.find(x=>x.connected);if(!api||!p?.connected||!val)return;$('loc-command-input').value='';await operation(async()=>{await api.send({paths:[p.path],command:val,lineEnding:'crlf'});});});
  const palette=['#6d5ef6','#e49660','#9985ce','#5599bd','#d37b94','#9aaa52','#50b7b2'];
  const point=v=>Array.isArray(v)?v:(v&&typeof v==='object'?[v.x,v.y,v.z]:null);
  const good=p=>p&&Number.isFinite(p[0])&&Number.isFinite(p[1]);
  const showError=e=>{$('location-status').textContent=e?.message||String(e);$('location-status').classList.add('error');$('location-status').hidden=false;};
  async function operation(fn){$('location-status').hidden=true;try{const r=await fn();if(r?.error)throw Error(r.error);return r;}catch(e){showError(e);}}
  let transitionId=0;
  const pageAnimations=new Set();
  /** 页面交叉淡化使用无超调曲线；快速切换时取消旧动画，避免回弹与动作排队。 */
  function selectPage(page){
    if(!pages[page]||page===current)return;
    const outgoing=pages[current],incoming=pages[page],id=++transitionId;
    for(const animation of pageAnimations)animation.cancel();pageAnimations.clear();
    pageContainer.classList.remove('is-transitioning');
    const oldHeight=outgoing.getBoundingClientRect().height;
    window.UwbDropdowns?.closeAll();current=page;main.classList.toggle('replay-active',page==='replay'||page==='file-replay');
    for(const [key,e]of Object.entries(pages)){e.hidden=key!==page;e.inert=key!==page;e.setAttribute('aria-hidden',String(key!==page));}
    for(const b of document.querySelectorAll('[data-nav]')){const active=b.dataset.nav===page;b.classList.toggle('active',active);if(active)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');}
    window.scrollTo({top:0});
    if(page==='netlib')void window.UwbModesView?.ensureSwarmStopped(snapshot);
    if(page==='localization'){draw();const h=$('loc-terminal-lines');if(h&&!termPaused)requestAnimationFrame(()=>{h.scrollTop=h.scrollHeight;});}
    if(page==='terminal'){const h=$('terminal-lines');if(h)requestAnimationFrame(()=>{h.scrollTop=h.scrollHeight;});}
    if(matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    const newHeight=incoming.getBoundingClientRect().height,easing='cubic-bezier(.16,1,.3,1)';
    outgoing.hidden=false;pageContainer.classList.add('is-transitioning');
    const exit=outgoing.animate([{opacity:1,transform:'translateY(0)'},{opacity:0,transform:'translateY(-3px)'}],{duration:140,easing,fill:'both'});
    const enter=incoming.animate([{opacity:0,transform:'translateY(6px)'},{opacity:1,transform:'translateY(0)'}],{duration:220,easing});
    const height=pageContainer.animate([{height:oldHeight+'px'},{height:newHeight+'px'}],{duration:220,easing});
    for(const animation of [exit,enter,height])pageAnimations.add(animation);
    exit.onfinish=()=>{if(id===transitionId)outgoing.hidden=true;};
    enter.onfinish=()=>{if(id!==transitionId)return;outgoing.hidden=true;pageContainer.classList.remove('is-transitioning');for(const animation of pageAnimations)animation.cancel();pageAnimations.clear();};
  }
  $('loc-mode-netlib').addEventListener('click',()=>{locMode='netlib';$('loc-mode-netlib').classList.add('active');$('loc-mode-swarm').classList.remove('active');$('loc-kpi-mode').textContent='NetLib';});
  $('loc-mode-swarm').addEventListener('click',()=>{locMode='swarm';$('loc-mode-swarm').classList.add('active');$('loc-mode-netlib').classList.remove('active');$('loc-kpi-mode').textContent='Swarm';});
  $('loc-view-list').addEventListener('click',()=>{edgeViewMode='list';$('loc-view-list').classList.add('active');$('loc-view-matrix').classList.remove('active');$('loc-edge-list-wrap').hidden=false;$('loc-matrix-wrap').hidden=true;});
  $('loc-view-matrix').addEventListener('click',()=>{edgeViewMode='matrix';$('loc-view-matrix').classList.add('active');$('loc-view-list').classList.remove('active');$('loc-edge-list-wrap').hidden=true;$('loc-matrix-wrap').hidden=false;});
  $('location-source').addEventListener('change',()=>operation(async()=>{await api.localizationAction({action:'source',path:$('location-source').value});view=null;matrixKey='';}));
  let actionBusy=false,netlibPollMs=1000,netlibPollActive=false,netlibPollConfirmedActive=false,netlibPollStartedAt=0,netlibPollPort=null,netlibWaitingReply=false,netlibSentAt=0,netlibLastLineId=0,netlibTimeoutTimer=null,netlibNextTimer=null,autoAdvanceInFlight=false,autoAdvanceStage=0,lastMatrixUpdatedAt=null;
  const maxLineId=port=>Math.max(0,...(port?.lines||[]).map(l=>Number(l.id)||0));
  const isTopoReplyLine=line=>line?.direction==='rx'&&String(line.text||'').trim().startsWith('{')&&String(line.text||'').includes('"edges"');
  function updateMatrixTimestamp(){const el=$('location-matrix-updated');if(!el)return;if(!lastMatrixUpdatedAt){el.textContent='上次更新 —';return;}const d=new Date(lastMatrixUpdatedAt),t=`${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}`,age=Math.max(0,(Date.now()-lastMatrixUpdatedAt)/1000);el.textContent=`上次更新 ${t} · ${age.toFixed(1)}s前`;}
  setInterval(()=>{if(current==='localization'&&lastMatrixUpdatedAt)updateMatrixTimestamp();},200);
  function stopNetlibPolling(){netlibPollActive=false;netlibPollConfirmedActive=false;netlibPollStartedAt=0;netlibPollPort=null;netlibWaitingReply=false;if(netlibTimeoutTimer){clearTimeout(netlibTimeoutTimer);netlibTimeoutTimer=null;}if(netlibNextTimer){clearTimeout(netlibNextTimer);netlibNextTimer=null;}}
  async function sendNetlibPoll(portPath,wakeFirst=false){
    if(!api||!netlibPollActive||!portPath||netlibWaitingReply)return;
    const p=(snapshot.ports||[]).find(x=>x.path===portPath);
    if(!p?.connected)return;
    netlibLastLineId=maxLineId(p);
    netlibWaitingReply=true;netlibSentAt=Date.now();
    if(netlibTimeoutTimer)clearTimeout(netlibTimeoutTimer);
    netlibTimeoutTimer=setTimeout(()=>{if(!netlibPollActive||netlibPollPort!==portPath)return;netlibWaitingReply=false;void sendNetlibPoll(portPath,false);},5000);
    try{
      if(wakeFirst)await api.send({paths:[portPath],command:'wake always',lineEnding:'crlf'});
      await api.send({paths:[portPath],command:'networktopologytraversalstart json',lineEnding:'crlf'});
    }catch{}
  }
  function startNetlibPolling(portPath){stopNetlibPolling();if(!api||!portPath)return;netlibPollMs=Math.max(200,Math.min(10000,Number(netlibPollMs)||1000));netlibPollActive=true;netlibPollConfirmedActive=false;netlibPollStartedAt=Date.now();netlibPollPort=portPath;void sendNetlibPoll(portPath,true);}
  const settingsDialog=$('loc-settings-dialog');
  function fillSettingsDialog(opts,lockStaticDisabled=false){
    $('loc-netlib-period').value=String(netlibPollMs);
    $('loc-opt-alignment-ms').value=String(opts?.alignmentMs??250);
    $('loc-opt-sigma-range').value=String(opts?.sigmaRange??0.30);
    $('loc-opt-sigma-inc').value=String(opts?.sigmaInc??0.01);
    $('loc-opt-huber-k').value=String(opts?.huberK??1.5);
    $('loc-opt-nis-gate').value=String(Number((opts?.nisGate??6.6349).toFixed(2)));
    $('loc-opt-sigma-gate').value=String(opts?.sigmaGateDeg??60);
    $('loc-opt-lock-static').checked=opts?.lockStaticNodes!==false;
    $('loc-opt-lock-static').disabled=Boolean(lockStaticDisabled);
  }
  $('location-settings').addEventListener('click',()=>{
    const fileActive=snapshot.fileReplay?.active===true;
    const currentLoc=fileActive?snapshot.fileReplay.localization:snapshot.localization;
    const locked=fileActive?['playing','paused'].includes(snapshot.fileReplay?.state):Boolean(currentLoc?.experimentActive);
    fillSettingsDialog(currentLoc?.options,locked);
    settingsDialog.showModal();
  });
  $('loc-settings-close-x').addEventListener('click',()=>settingsDialog.close());
  $('loc-settings-cancel').addEventListener('click',()=>settingsDialog.close());
  $('loc-settings-defaults').addEventListener('click',()=>{
    const locked=$('loc-opt-lock-static').disabled;
    netlibPollMs=1000;
    fillSettingsDialog({alignmentMs:250,sigmaRange:0.30,sigmaInc:0.01,huberK:1.5,nisGate:6.6349,sigmaGateDeg:60,lockStaticNodes:locked?$('loc-opt-lock-static').checked:true},locked);
  });
  $('loc-settings-save').addEventListener('click',async()=>{
    netlibPollMs=Math.max(200,Math.min(10000,Number($('loc-netlib-period').value)||1000));
    const options={
      alignmentMs:Number($('loc-opt-alignment-ms').value),
      sigmaRange:Number($('loc-opt-sigma-range').value),
      sigmaInc:Number($('loc-opt-sigma-inc').value),
      huberK:Number($('loc-opt-huber-k').value),
      nisGate:Number($('loc-opt-nis-gate').value),
      sigmaGateDeg:Number($('loc-opt-sigma-gate').value)
    };
    if(!$('loc-opt-lock-static').disabled)options.lockStaticNodes=$('loc-opt-lock-static').checked;
    settingsDialog.close();
    if(api)await operation(async()=>{await api.localizationAction({action:'setOptions',options});render(await api.getSnapshot());});
  });
  for(const [id,action]of [['location-start','start'],['location-discard','discard'],['location-reset','reset'],['location-advance','advance']])$(id).addEventListener('click',async()=>{if(actionBusy)return;actionBusy=true;render(snapshot);try{await operation(async()=>{if(action==='reset'||action==='discard'){stopNetlibPolling();autoAdvanceStage=0;}if(action==='start'){autoAdvanceStage=0;if(locMode==='netlib')await window.UwbModesView?.ensureSwarmStopped(snapshot);else if(locMode==='swarm'&&!snapshot.fileReplay?.active){try{await api.control({action:'start',scope:'connected'});}catch{}}if(!snapshot.fileReplay?.active&&!snapshot.localization?.source)await api.localizationAction({action:'source',path:$('location-source').value});}const currentLoc=snapshot.fileReplay?.active?snapshot.fileReplay.localization:snapshot.localization;const payload=action==='advance'?(Number(currentLoc?.stage)===3?{action:'toggleCorrection'}:{action,force:true}):{action};const result=await api.localizationAction(payload);if(action==='start'&&locMode==='netlib'&&!snapshot.fileReplay?.active){const pollPath=result?.source||snapshot.localization?.source||$('location-source').value;startNetlibPolling(pollPath);}view=null;matrixKey='';if(action==='discard'){$('location-status').textContent='已丢弃本次记录并重置';$('location-status').classList.remove('error');$('location-status').hidden=false;}else if(result?.filePath){$('location-status').textContent='已保存：'+result.filePath;$('location-status').classList.remove('error');$('location-status').hidden=false;}});}finally{actionBusy=false;if(api)try{render(await api.getSnapshot());}catch(e){showError(e);}else render(snapshot);}});
  $('location-fit').addEventListener('click',()=>{manualView=false;view=null;draw();});$('show-raw').addEventListener('change',draw);$('show-edges').addEventListener('change',draw);$('show-trail').addEventListener('change',draw);
  const canvas=$('location-chart');canvas.addEventListener('wheel',e=>{if(!view)return;e.preventDefault();const factor=e.deltaY>0?1.15:1/1.15;manualView=true;view.span=Math.max(.1,Math.min(1e5,view.span*factor));draw();},{passive:false});
  canvas.addEventListener('pointerdown',e=>{drag={x:e.clientX,y:e.clientY,cx:view?.cx,cy:view?.cy};canvas.setPointerCapture(e.pointerId);});canvas.addEventListener('pointermove',e=>{if(!drag||!view)return;manualView=true;view.cx=drag.cx-(e.clientX-drag.x)*view.span/Math.max(1,canvas.clientWidth-70);view.cy=drag.cy+(e.clientY-drag.y)*view.span/Math.max(1,canvas.clientWidth-70);draw();});canvas.addEventListener('pointerup',()=>drag=null);
  new ResizeObserver(()=>{if(current==='localization')draw();}).observe(canvas);
  function render(data){window.UwbModesView?.render(data);window.UwbReplayView.render(data.replay,data.localization);window.UwbFileReplayView?.render(data.fileReplay);snapshot=data;
    const fileState=data.fileReplay||{},fileMode=fileState.active===true,loc=data.localization||fileState.localization||{},stage=Number(loc.stage)||0;
    $('location-clock-status').hidden=!fileMode||fileState.skipClockCheck!==true;
    const viewNow=fileMode&&Number.isFinite(fileState.now)?fileState.now:Date.now();
    const live=distanceMatrix.live(fileMode?{ports:fileState.port?[fileState.port]:[]}:data,fileMode?fileState.port?.path:loc.source);
    const ports=(data.ports||[]).filter(p=>p.connected||p.path===loc.source),key=fileMode?'file:'+String(live.source):ports.map(p=>p.path).join('|');
    if(key!==sourceKey){sourceKey=key;$('location-source').replaceChildren(...(fileMode?[new Option('文件回放',live.source||'FILE')]:[new Option('选择一个观察串口',''),...ports.map(p=>new Option(`${p.path}${p.nodeId?' · '+p.nodeId:''}`,p.path))]));}
    if($('location-source').value!==(live.source||''))$('location-source').value=live.source||'';
    for(const e of $('location-phases').children){e.classList.toggle('active',Number(e.dataset.phase)===stage);e.classList.toggle('completed',Number(e.dataset.phase)<stage);}
    const busy=actionBusy||loc.saving;
    $('location-source').disabled=fileMode||!!loc.experimentActive||busy;
    $('location-start').hidden=stage!==0;$('location-start').disabled=!api||busy||(fileMode?!fileState.file:!(data.ports||[]).some(p=>p.path===live.source&&p.connected));
    $('location-advance').hidden=stage===0;$('location-advance').disabled=!api||busy||(stage<2&&!loc.canAdvance)||(stage>=3&&!!loc.correctionPaused)||(fileMode&&fileState.automatic);$('location-discard').disabled=!api||busy||fileMode||!loc.experimentActive;$('location-reset').disabled=!api||busy||(!fileMode&&!loc.experimentActive);
    $('location-empty').textContent=fileMode?'等待回放数据':stage===0?'等待开始':'等待完整距离拓扑';
    $('location-advance').textContent=stage===1?'进入移动初始化':stage===2?'进入位置修正':(loc.correctionPaused?'已停止位置修正':'停止位置修正');
    /** @brief 所有阶段实时矩阵共用总览端口数据；实验均值只用于MDS，不替代实时展示。 */
    const nodes=loc.nodes||[],edges=live.edges;
    const stageNames=['等待开始','静止采集','初始位置','位置修正'];
    const validEdges=edges.filter(e=>fileMode?distanceMatrix.valid(e,viewNow,viewNow):distanceMatrix.valid(e,data.now));
    const missingEdges=Math.max(0,edges.length-validEdges.length);
    $('loc-kpi-stage').textContent=stageNames[stage]||'等待开始';
    $('loc-kpi-mode').textContent=locMode==='swarm'?'Swarm':'NetLib';
    $('loc-kpi-nodes').textContent=String(live.nodes.length||nodes.length);
    $('loc-kpi-valid').textContent=String(validEdges.length);
    $('loc-kpi-missing').textContent=String(missingEdges);
    $('loc-kpi-port').textContent=live.source||'未选择';
    $('loc-mode-netlib').disabled=!!loc.experimentActive;
    $('loc-mode-swarm').disabled=!!loc.experimentActive;
    if($('loc-auto-mode'))$('loc-auto-mode').disabled=fileMode;
    const pollPort=(data.ports||[]).find(p=>p.path===netlibPollPort);
    if(netlibPollActive&&loc.experimentActive)netlibPollConfirmedActive=true;
    const stalePreStart=netlibPollActive&&!loc.experimentActive&&!netlibPollConfirmedActive&&(Date.now()-netlibPollStartedAt)<3000;
    if(netlibPollActive&&((!loc.experimentActive&&!stalePreStart)||fileMode||locMode!=='netlib'||!pollPort?.connected))stopNetlibPolling();
    else if(netlibPollActive&&netlibWaitingReply&&pollPort){
      const replied=(pollPort.lines||[]).some(l=>(Number(l.id)||0)>netlibLastLineId&&isTopoReplyLine(l));
      if(replied){
        netlibLastLineId=maxLineId(pollPort);
        netlibWaitingReply=false;
        if(netlibTimeoutTimer){clearTimeout(netlibTimeoutTimer);netlibTimeoutTimer=null;}
        const waitMs=Math.max(0,netlibPollMs-(Date.now()-netlibSentAt));
        if(netlibNextTimer)clearTimeout(netlibNextTimer);
        netlibNextTimer=setTimeout(()=>{if(netlibPollActive)void sendNetlibPoll(netlibPollPort,false);},waitMs);
      }
    }
    const srcPort=fileMode?fileState.port:(data.ports||[]).find(p=>p.path===live.source);
    if(!netlibPollActive&&!actionBusy&&!fileMode&&locMode==='netlib'&&loc.experimentActive&&srcPort?.connected){
      startNetlibPolling(srcPort.path);
    }
    lastMatrixUpdatedAt=srcPort?.matrixUpdatedAt||null;
    updateMatrixTimestamp();
    if($('loc-auto-mode')?.checked&&!fileMode&&loc.experimentActive&&!busy&&loc.canAdvance&&(stage===1||stage===2)&&!autoAdvanceInFlight&&autoAdvanceStage!==stage){
      autoAdvanceInFlight=true;autoAdvanceStage=stage;
      void (async()=>{try{const r=await api.localizationAction({action:'advance'});if(r?.filePath){$('location-status').textContent='已保存：'+r.filePath;$('location-status').classList.remove('error');$('location-status').hidden=false;}view=null;matrixKey='';}catch(e){showError(e);}finally{autoAdvanceInFlight=false;if(api)try{render(await api.getSnapshot());}catch{}}})();
    }

    const edgeTbody=$('loc-edge-tbody');
    if(edgeTbody){
      edgeTbody.replaceChildren();
      if(!edges.length){
        const tr=make('tr');const td=make('td','','等待测距数据');td.colSpan=3;td.style.color='var(--muted)';tr.append(td);edgeTbody.append(tr);
      }else{
        for(const e of edges){
          const valid=fileMode?distanceMatrix.valid(e,viewNow,viewNow):distanceMatrix.valid(e,data.now);
          const tr=make('tr');
          tr.append(make('td','',`${e.a} ↔ ${e.b}`),make('td','',valid&&Number.isFinite(Number(e.distance))?Number(e.distance).toFixed(3):'—'));
          const st=make('td');
          const pill=make('span',`lab-status-pill${valid?'':' warn'}`,valid?'有效':'超时');
          st.append(pill);tr.append(st);edgeTbody.append(tr);
        }
      }
    }

    const coordTbody=$('loc-coord-tbody');
    if(coordTbody){
      coordTbody.replaceChildren();
      const coordList=nodes.length?nodes:live.nodes;
      const previewMeta=loc.idlePreview?loc.idlePreviewMeta:null;
      const previewTag=previewMeta?(previewMeta.missingEdges>0?` · 单次拓扑 · 缺 ${previewMeta.missingEdges} 边`:' · 单次拓扑'):'';
      $('loc-coord-note').textContent=`${coordList.length} 个节点${previewTag}`;
      if(!coordList.length){
        const tr=make('tr');const td=make('td','','等待节点坐标');td.colSpan=5;td.style.color='var(--muted)';tr.append(td);coordTbody.append(tr);
      }else{
        for(const n of coordList){
          const p=point(n.position);
          const tr=make('tr');
          tr.append(
            make('td','',String(n.id)),
            make('td','',p&&Number.isFinite(p[0])?p[0].toFixed(3):'—'),
            make('td','',p&&Number.isFinite(p[1])?p[1].toFixed(3):'—'),
            make('td','',p&&Number.isFinite(p[2])?p[2].toFixed(3):'—'),
            make('td','',p?(loc.idlePreview?'预览':'已定位'):'待估计')
          );
          coordTbody.append(tr);
        }
      }
    }
    if(stage===0&&loc.idlePreview){
      const stamp=Number(loc.idlePreviewMeta?.updatedAt)||0;
      if(stamp&&stamp!==idlePreviewStamp){idlePreviewStamp=stamp;if(!manualView)view=null;}
    }else if(stage!==0){
      idlePreviewStamp=0;
    }

    $('location-matrix-title').textContent=edgeViewMode==='list'?'逐边测距':'实时距离矩阵';
    const matrixNodes=live.nodes;
    const positions=positionCells.index(fileMode?fileState.latestPositions:data.latestPositions);
    $('location-node-count').textContent=`${matrixNodes.length} 节点 · ${edges.length} 条边`;
    // 距离或年龄变化仅更新内容，保留对角线元素及其坐标更新动画。
    const table=$('location-matrix'),next=JSON.stringify(matrixNodes.map(n=>n.id));
    if(next!==matrixKey){
      matrixKey=next;const head=make('thead'),hr=make('tr'),body=make('tbody');
      hr.append(make('th','','m'));for(const n of matrixNodes)hr.append(make('th','',n.id));head.append(hr);
      for(const [i,a]of matrixNodes.entries()){
        const tr=make('tr');tr.append(make('th','',a.id));
        for(const [j,b]of matrixNodes.entries()){
          const td=make('td');
          if(j<i)td.className='masked-cell';
          else if(i===j){td.className='diagonal-cell';td.dataset.positionNode=String(a.id);}
          else{td.dataset.edgeA=String(a.id);td.dataset.edgeB=String(b.id);td.append(make('div','cell-value'),make('div','cell-unit'));}
          tr.append(td);
        }
        body.append(tr);
      }
      table.replaceChildren(head,body);table.style.minWidth='';
    }
    for(const cell of table.querySelectorAll('[data-edge-a]')){
      const edge=edges.find(e=>String(e.a)===cell.dataset.edgeA&&String(e.b)===cell.dataset.edgeB||String(e.a)===cell.dataset.edgeB&&String(e.b)===cell.dataset.edgeA);
      const valid=fileMode?distanceMatrix.valid(edge,viewNow,viewNow):distanceMatrix.valid(edge,data.now);
      const d=valid?Number(edge.distance):null;
      cell.classList.toggle('stale-measurement',Boolean(edge&&!valid));
      cell.classList.toggle('valid',valid);cell.classList.toggle('unknown',!valid);
      cell.querySelector('.cell-value').textContent=Number.isFinite(d)?d.toFixed(3):'—';
      cell.querySelector('.cell-unit').textContent='m';
    }
    const locNodeMap=new Map(nodes.map(n=>[String(n.id),n]));
    for(const cell of table.querySelectorAll('[data-position-node]')){
      const nodeId=cell.dataset.positionNode;
      let sample=positions.get(nodeId);
      if(!sample&&stage===1){
        sample={node:nodeId,position:[0,0,0],receivedAt:viewNow,port:'静止默认 (0, 0)',status:'fresh'};
      }else if(!sample&&stage>=2){
        const locNode=locNodeMap.get(nodeId);
        if(locNode&&Array.isArray(locNode.raw)&&Number.isFinite(locNode.rawReceivedAt)){
          sample={node:nodeId,position:locNode.raw,receivedAt:locNode.rawReceivedAt,port:'带入默认 (0, 0)'};
        }
      }
      positionCells.render(cell,sample,viewNow);
    }
    const diagnostics=loc.diagnostics||{};$('location-advance').title=stage===2&&!loc.canAdvance?(diagnostics.lastError||'等待有效移动观测') : '';
    renderCompactTerminal(data,live.source);
    if(current==='localization')draw();
  }
  /** @brief 只使用共同坐标系中的可见图层；局部INS原始值不能回退成共同系位置。 */
  function visibleLayers(nodes){
    const stage=Number(snapshot.localization?.stage)||0;
    const raw=$('show-raw').checked,ukf=$('show-trail').checked,initial=stage===1||(stage===0&&snapshot.localization?.idlePreview===true);
    return nodes.map((node,index)=>({node,color:palette[index%palette.length],
      raw:raw?point(node.alignedRaw):null,ukf:initial||ukf?point(node.position):null,
      rawTrail:raw?(node.alignedRawTrail||node.rawTrail||[]).map(point).filter(good):[],
      ukfTrail:!initial&&ukf?(node.trail||[]).map(point).filter(good):[]}));
  }
  /** @brief 对照MATLAB独立原始INS图：只减局部原点，不借用尚未求出的旋转或共同坐标。 */
  function drawLocalDisplacements(loc){
    const wrap=$('location-local-wrap');wrap.hidden=loc.stage!==2||!$('show-raw').checked;if(wrap.hidden)return;
    const target=$('location-local-chart'),w=target.clientWidth,h=target.clientHeight,ratio=devicePixelRatio||1;if(!w||!h)return;
    target.width=Math.round(w*ratio);target.height=Math.round(h*ratio);
    const c=target.getContext('2d');c.setTransform(ratio,0,0,ratio,0,0);c.clearRect(0,0,w,h);
    const rows=(loc.nodes||[]).map((node,i)=>{const origin=point(node.localOrigin);return {color:palette[i%palette.length],points:good(origin)?(node.localRawTrail||[]).map(point).filter(good).map(p=>[p[0]-origin[0],p[1]-origin[1]]):[]};});
    const all=rows.flatMap(row=>row.points);if(!all.length)return;
    let xmin=0,xmax=0,ymin=0,ymax=0;for(const p of all){xmin=Math.min(xmin,p[0]);xmax=Math.max(xmax,p[0]);ymin=Math.min(ymin,p[1]);ymax=Math.max(ymax,p[1]);}
    const pad=24,scale=Math.min((w-2*pad)/Math.max(1,xmax-xmin),(h-2*pad)/Math.max(1,ymax-ymin))*.85,cx=(xmin+xmax)/2,cy=(ymin+ymax)/2,to=p=>[w/2+(p[0]-cx)*scale,h/2-(p[1]-cy)*scale];
    const style=getComputedStyle(document.documentElement),muted=style.getPropertyValue('--muted').trim();c.strokeStyle=style.getPropertyValue('--line').trim();c.lineWidth=1;
    const zero=to([0,0]);c.beginPath();c.moveTo(pad,zero[1]);c.lineTo(w-pad,zero[1]);c.moveTo(zero[0],pad);c.lineTo(zero[0],h-pad);c.stroke();
    c.fillStyle=muted;c.font='11px Segoe UI';c.fillText('X / m',w-40,h-7);c.fillText('Y / m',6,13);c.fillText('0',zero[0]+4,zero[1]+13);
    c.lineJoin='round';c.lineCap='round';
    for(const row of rows){if(!row.points.length)continue;c.strokeStyle=row.color;c.lineWidth=1.5;c.beginPath();row.points.forEach((p,i)=>i?c.lineTo(...to(p)):c.moveTo(...to(p)));c.stroke();c.fillStyle=row.color;c.beginPath();c.arc(...to(row.points.at(-1)),3,0,Math.PI*2);c.fill();}
  }
  function draw(){
    if(current!=='localization')return;
    const loc=snapshot.localization||{},nodes=loc.nodes||[],ratio=window.devicePixelRatio||1,w=canvas.clientWidth,h=canvas.clientHeight;
    if(!w||!h)return;
    if(canvas.width!==Math.round(w*ratio)||canvas.height!==Math.round(h*ratio)){canvas.width=Math.round(w*ratio);canvas.height=Math.round(h*ratio);}
    const c=canvas.getContext('2d');c.setTransform(ratio,0,0,ratio,0,0);c.clearRect(0,0,w,h);
    const style=getComputedStyle(document.documentElement),muted=style.getPropertyValue('--muted').trim(),line=style.getPropertyValue('--line').trim(),ink=style.getPropertyValue('--text').trim(),surface=style.getPropertyValue('--surface-soft').trim();
    const layers=visibleLayers(nodes),all=layers.flatMap(n=>[n.raw,n.ukf,...n.rawTrail,...n.ukfTrail]).filter(good);
    $('location-empty').hidden=all.length>0;
    if(!all.length){$('location-legend').replaceChildren();return;}
    const pad={left:46,right:24,top:24,bottom:38},pw=Math.max(1,w-pad.left-pad.right),ph=Math.max(1,h-pad.top-pad.bottom);
    if(!view||!manualView){
      let xmin=Infinity,xmax=-Infinity,ymin=Infinity,ymax=-Infinity;
      for(const p of all){xmin=Math.min(xmin,p[0]);xmax=Math.max(xmax,p[0]);ymin=Math.min(ymin,p[1]);ymax=Math.max(ymax,p[1]);}
      view={cx:(xmin+xmax)/2,cy:(ymin+ymax)/2,span:Math.max(4,(xmax-xmin)*1.42,(ymax-ymin)*pw/ph*1.42)};
    }
    const scale=pw/view.span,centerX=pad.left+pw/2,centerY=pad.top+ph/2,to=p=>[centerX+(p[0]-view.cx)*scale,centerY-(p[1]-view.cy)*scale];
    const desired=view.span/7,unit=10**Math.floor(Math.log10(desired)),norm=desired/unit,step=(norm>5?10:norm>2?5:norm>1?2:1)*unit;
    const decimals=Math.max(0,-Math.floor(Math.log10(step))),xmin=view.cx-pw/scale/2,xmax=view.cx+pw/scale/2,ymin=view.cy-ph/scale/2,ymax=view.cy+ph/scale/2;
    c.font='11px Segoe UI';c.fillStyle=muted;c.strokeStyle=line;c.lineWidth=1;
    for(let x=Math.ceil(xmin/step)*step;x<=xmax;x+=step){const px=to([x,0])[0];c.beginPath();c.moveTo(px,pad.top);c.lineTo(px,h-pad.bottom);c.stroke();c.fillText((Math.abs(x)<step*1e-8?0:x).toFixed(decimals),px+3,h-pad.bottom+15);}
    for(let y=Math.ceil(ymin/step)*step;y<=ymax;y+=step){const py=to([0,y])[1];c.beginPath();c.moveTo(pad.left,py);c.lineTo(w-pad.right,py);c.stroke();c.fillText((Math.abs(y)<step*1e-8?0:y).toFixed(decimals),4,py+3);}
    c.strokeStyle=muted;c.globalAlpha=.55;c.beginPath();c.moveTo(pad.left,pad.top);c.lineTo(pad.left,h-pad.bottom);c.lineTo(w-pad.right,h-pad.bottom);c.stroke();c.globalAlpha=1;
    c.fillStyle=muted;c.fillText('X / m',w-48,h-7);c.fillText('Y / m',6,13);
    c.save();c.beginPath();c.rect(pad.left,pad.top,pw,ph);c.clip();
    if($('show-edges').checked&&(loc.stage<=1||$('show-trail').checked)){
      c.setLineDash([3,5]);c.strokeStyle=muted;c.lineWidth=.8;c.globalAlpha=.22;
      for(const e of loc.edges||[]){
        const a=point(nodes.find(n=>String(n.id)===String(e.a))?.position),b=point(nodes.find(n=>String(n.id)===String(e.b))?.position);
        if(!good(a)||!good(b))continue;
        c.beginPath();c.moveTo(...to(a));c.lineTo(...to(b));c.stroke();
      }
      c.setLineDash([]);c.globalAlpha=1;
    }
    /** @brief 急转或近反向采样采用圆角拼接与圆头端点，避免尖角拼接产生突出尖刺。 */
    c.lineJoin='round';c.lineCap='round';
    /** @brief 同节点同颜色，原始INS细虚线、UKF粗实线；初始化预览不由绘图层连接成历史。 */
    for(const n of layers){
      c.strokeStyle=n.color;
      for(const [pts,raw] of [[n.rawTrail,true],[n.ukfTrail,false]]){
        if(!pts.length)continue;
        c.globalAlpha=raw?.65:.95;c.lineWidth=raw?1.25:2.6;c.setLineDash(raw?[5,4]:[]);
        c.beginPath();pts.forEach((p,j)=>j?c.lineTo(...to(p)):c.moveTo(...to(p)));c.stroke();
        c.setLineDash([]);c.globalAlpha=1;
        // 原始轨迹起点只标一次；UKF启用位置属于轨迹中途，不另画起点。
        if(raw){const [x,y]=to(pts[0]);c.beginPath();c.fillStyle=surface;c.lineWidth=1.5;c.moveTo(x,y-5);c.lineTo(x-4.3,y+3);c.lineTo(x+4.3,y+3);c.closePath();c.fill();c.stroke();}
      }
      if(good(n.ukf)){const [x,y]=to(n.ukf);c.beginPath();if(loc.stage===3){c.fillStyle=surface;c.strokeStyle=n.color;c.lineWidth=1.8;c.arc(x,y,6,0,Math.PI*2);c.fill();c.stroke();}else{c.fillStyle=n.color;c.arc(x,y,3.8,0,Math.PI*2);c.fill();}}
      if(good(n.raw)){const [x,y]=to(n.raw);c.fillStyle=n.color;c.beginPath();c.arc(x,y,3.8,0,Math.PI*2);c.fill();}
    }
    c.restore();
    /** @brief RAC与当前两类坐标共同标注；靠近边缘时向内放置，避免自动适配后文字被裁掉。 */
    for(const n of layers){
      const anchor=good(n.ukf)?n.ukf:n.raw;if(!good(anchor))continue;
      const [x,y]=to(anchor);if(x<pad.left||x>w-pad.right||y<pad.top||y>h-pad.bottom)continue;
      const labels=[{text:String(n.node.id),strong:true},
        {text:`(${anchor[0].toFixed(2)}, ${anchor[1].toFixed(2)})`}];
      c.font='11px Segoe UI';const width=Math.max(...labels.map(l=>c.measureText(l.text).width))+8;
      const tx=Math.max(pad.left+3,x+12+width>w-pad.right?x-width-11:x+12),ty=Math.max(pad.top+12,Math.min(h-pad.bottom-12*(labels.length-1),y-9));
      labels.forEach((label,i)=>{c.font=label.strong?'600 11px Segoe UI':'11px Segoe UI';c.fillStyle=label.strong?n.color:ink;c.fillText(label.text,tx,ty+12*i);});
    }
    const legend=[];
    for(const [cls,text] of (loc.stage===0?[['initial','单次拓扑 · 实心点']]:loc.stage===1?[['initial','初始位置 · 实心点']]:[['raw','原始 INS · 实心点'],[loc.stage===2?'initial':'ukf',loc.stage===2?'初始化 · 实心点':'ESKF · 空心点'],['start','起点 △']])){
      const item=make('span','location-series-key');item.append(make('i','location-series-'+cls),document.createTextNode(text));legend.push(item);
    }
    for(const n of layers){const item=make('span','location-node-key'),swatch=make('i');swatch.style.background=n.color;item.append(swatch,document.createTextNode(String(n.node.id)));legend.push(item);}
    $('location-legend').replaceChildren(...legend);
  }
  window.UwbLocalizationView={render,selectPage};
})();
