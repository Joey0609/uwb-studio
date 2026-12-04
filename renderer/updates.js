'use strict';
/** @file updates.js @brief 更新状态、HTML 更新说明安全渲染与下载速度/大小进度展示。 */
(()=>{
  const api=window.uwb;if(!api?.updateAction)return;
  const $=id=>document.getElementById(id),dialog=$('update-dialog');
  let current={},busy=false,prompted='',renderedNotes='';
  const labels={idle:'尚未检查',checking:'正在检查更新',available:'发现新版本',downloading:'正在下载更新',downloaded:'更新已下载',installing:'正在准备安装',latest:'当前已是最新版本',error:'更新失败',development:'开发模式',portable:'便携版',unsupported:'当前平台不支持自动更新'};
  const SAFE_TAGS=new Set(['P','UL','OL','LI','H1','H2','H3','H4','STRONG','B','EM','I','CODE','PRE','BR','HR','BLOCKQUOTE','A','DIV','SPAN']);
  function sanitizeNode(node){
    if(node.nodeType===Node.TEXT_NODE)return document.createTextNode(node.textContent||'');
    if(node.nodeType!==Node.ELEMENT_NODE)return null;
    const tag=node.tagName.toUpperCase();
    if(['SCRIPT','STYLE','IFRAME','OBJECT','EMBED'].includes(tag))return null;
    const out=SAFE_TAGS.has(tag)?document.createElement(tag.toLowerCase()):document.createDocumentFragment();
    if(tag==='A'&&out.tagName==='A'){
      const href=node.getAttribute('href')||'';
      if(/^https?:\/\//i.test(href)){out.setAttribute('href',href);out.setAttribute('target','_blank');out.setAttribute('rel','noopener noreferrer');}
    }
    for(const child of node.childNodes){const clean=sanitizeNode(child);if(clean)out.appendChild(clean);}
    return out;
  }
  function renderNotes(host,raw){
    const text=String(raw||'').trim();
    if(text===renderedNotes)return;
    renderedNotes=text;
    host.replaceChildren();
    if(!text)return;
    if(/<[a-z][\s\S]*>/i.test(text)){
      const doc=new DOMParser().parseFromString(text,'text/html');
      for(const child of doc.body.childNodes){const clean=sanitizeNode(child);if(clean)host.appendChild(clean);}
      return;
    }
    for(const line of text.split(/\r?\n/)){
      const p=document.createElement('p');p.textContent=line||'\u00A0';host.appendChild(p);
    }
  }
  const mbText=bytes=>(Math.max(0,Number(bytes)||0)/(1024*1024)).toFixed(2)+' MB';
  const speedText=bps=>{const v=Math.max(0,Number(bps)||0);return v>=1024*1024?(v/(1024*1024)).toFixed(2)+' MB/s':(v/1024).toFixed(1)+' KB/s';};
  function render(s){
    current=s;for(const e of document.querySelectorAll('[data-app-version]'))e.textContent=s.currentVersion;
    $('update-current').textContent=s.currentVersion||'';
    $('update-status').textContent=s.message||labels[s.state]||'';
    $('update-check').disabled=busy||!s.enabled||['checking','downloading','installing'].includes(s.state);
    $('update-version').textContent=s.version?'v'+s.version:'';
    $('update-title').textContent=labels[s.state]||'软件更新';
    renderNotes($('update-notes'),s.notes||'');
    $('update-error').textContent=s.message||'';
    const downloading=s.state==='downloading';
    $('update-progress').hidden=!downloading;$('update-progress').value=s.percent||0;
    if(downloading){
      const pct=(Number(s.percent)||0).toFixed(1);
      const sizePart=s.total>0?` · ${mbText(s.transferred)} / ${mbText(s.total)}`:'';
      const spdPart=s.bytesPerSecond>0?` · ${speedText(s.bytesPerSecond)}`:'';
      $('update-percent').textContent=`${pct}%${sizePart}${spdPart}`;
    }else $('update-percent').textContent='';
    $('update-download').hidden=s.state!=='available';$('update-install').hidden=s.state!=='downloaded';
    $('update-download').disabled=busy;$('update-install').disabled=busy;
    const key=s.version+':'+s.state;if(['available','downloaded'].includes(s.state)&&key!==prompted){prompted=key;if(!dialog.open)dialog.showModal();}
  }
  async function act(args){if(busy)return;busy=true;render(current);try{render(await api.updateAction(args));}catch(error){$('update-status').textContent=error.message;$('update-error').textContent=error.message;}finally{busy=false;render({...current,message:$('update-error').textContent||current.message});}}
  $('update-check').addEventListener('click',()=>{prompted='';void act({action:'check'});});
  $('update-download').addEventListener('click',()=>act({action:'download'}));
  $('update-install').addEventListener('click',()=>act({action:'install'}));
  $('update-release').addEventListener('click',()=>act({action:'openRelease'}));
  $('update-close').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('click',event=>{if(event.target!==dialog)return;const r=dialog.getBoundingClientRect();if(event.clientX<r.left||event.clientX>r.right||event.clientY<r.top||event.clientY>r.bottom)dialog.close();});
  api.onUpdateStatus(render);void api.updateAction({action:'snapshot'}).then(render).catch(()=>{});
})();
