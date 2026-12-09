(() => {
  'use strict';
  const KEY = 'purrresume.v1.local';
  const defaults = {enabled:true, timeout:600, tolerance:20, limit:1, tags:'', dedupeTags:'', repeatTags:'', records:{}, attempts:{}};
  let data;
  try { data = {...defaults, ...JSON.parse(localStorage.getItem(KEY) || '{}')}; } catch { data = {...defaults}; }
  data.records ||= {}; data.attempts ||= {};
  let active = null, settling = null, sequence = 0, launching = false, root, storageError = false, cancelled = false, live = null;
  data.pending ||= {}; data.undo ||= {};
  const ctx = () => window.SillyTavern.getContext();
  const keyOf = c => c.chatId == null ? null : JSON.stringify([c.groupId ?? null,c.groupId == null ? (c.characters?.[c.characterId]?.avatar ?? c.characterId ?? null) : null,c.chatId]);
  const valid = m => m && !m.is_user && !m.is_system && typeof m.mes === 'string';
  const body = t => typeof t === 'string' && t.trim() !== '...' ? t : '';
  const current = () => { const c=ctx(), k=keyOf(c); return {c,k,r:k && data.records[k]}; };
  const sig = (s) => { let h=2166136261; for(let i=0;i<s.length;i++) h=Math.imul(h^s.charCodeAt(i),16777619); return (h>>>0).toString(36)+':'+s.length; };
  function persist() {
    const entries=Object.entries(data.records).sort((a,b)=>b[1].updated-a[1].updated);
    data.records=Object.fromEntries(entries.slice(0,5));
    const attempts=Object.entries(data.attempts).sort((a,b)=>b[1].at-a[1].at);
    data.attempts=Object.fromEntries(attempts.slice(0,100));
    for(const field of ['pending','undo']) data[field]=Object.fromEntries(Object.entries(data[field]).sort((a,b)=>b[1].at-a[1].at).slice(0,3));
    try {localStorage.setItem(KEY,JSON.stringify(data));storageError=false;} catch {storageError=true;}
  }
  function notify(text, kind='info') { if(window.toastr?.[kind]) window.toastr[kind](text,'PurrResume'); else console.info('[PurrResume]',text); }
  function markerState(text) {
    const tags=String(data.tags||'').split(/[,，\s]+/).filter(t=>/^[\w:-]+$/.test(t));
    return tags.filter(t=>{ const name=t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'); const opens=(text.match(new RegExp('<'+name+'(?:\\s[^<>]*)?>','gi'))||[]).length; const closes=(text.match(new RegExp('</'+name+'\\s*>','gi'))||[]).length; return !opens || opens!==closes; });
  }
  function snapshot(a, force=false) {
    if (!a || !a.k || !a.raw || (!force && Date.now()-a.lastSave<1500)) return;
    const c=ctx(); if(keyOf(c)!==a.k) return;
    const p=c.streamingProcessor;
    if(p && p.type===a.type && Number.isInteger(p.messageId) && p.messageId>=0) a.id=p.messageId;
    const m=c.chat[a.id]; if(!valid(m)) return;
    const prev=c.chat[a.id-1];
    const raw=(a.prefix||'')+a.raw;
    // Bound disk usage without truncating a recovery candidate.
    if(raw.length>350000){a.oversize=true;return;}
    const old=data.records[a.k];
    data.records[a.k]={id:a.id,swipe:m.swipe_id??0,prev:sig(String(prev?.mes??'')),date:m.send_date??null,raw,display:body(m.mes),updated:Date.now(),start:a.start,seconds:Math.round((Date.now()-a.start)/1000),state:'streaming',type:a.type,chain:a.chain || old?.chain || `${a.start}-${a.id}`,missing:[]};
    a.lastSave=Date.now();persist();render();
  }
  function start(type, options, dryRun) {
    if(launching || !data.enabled || dryRun || !['normal','continue','regenerate','swipe',undefined].includes(type)) return;
    const c=ctx(), k=keyOf(c); if(!k || c.groupId!=null) return;
    if(settling){clearTimeout(settling.timer);settling=null;}
    const m=c.chat.at(-1), old=data.records[k];
    const prefix=type==='continue'&&valid(m)?body(m.mes):'';
    const same=type==='continue'&&old&&old.id===c.chat.length-1&&old.swipe===(m?.swipe_id??0)&&old.date===(m?.send_date??null)&&old.prev===sig(String(c.chat.at(-2)?.mes??''));
    active={seq:++sequence,k,type:type||'normal',start:Date.now(),lastSave:0,raw:'',prefix,id:type==='continue'?c.chat.length-1:-1,chain:same?old.chain:`${Date.now()}-${sequence}`,manual:false,error:false};
    render();
  }
  function token(text) {
    const a=active; if(!a||typeof text!=='string'||!text||keyOf(ctx())!==a.k)return;
    a.raw=text; const p=ctx().streamingProcessor;
    if(p&&Number.isInteger(p.messageId)&&p.messageId>=0)a.id=p.messageId;
    snapshot(a);
  }
  function stopped(){if(live){live.controller.abort();return;}if(launching)cancelled=true;if(active)active.manual=true;if(settling)settling.a.manual=true;}
  function finish(){
    const a=active;if(!a)return;active=null;
    const c=ctx(), p=c.streamingProcessor; a.error=!!(p&&p.isStopped&&!p.isFinished);
    if(p&&Number.isInteger(p.messageId)&&p.messageId>=0)a.id=p.messageId;
    // ST can emit ENDED before STOPPED or before final UI cleanup.
    const timer=setTimeout(()=>{
      if(settling?.a!==a)return;settling=null;
      if(keyOf(ctx())!==a.k){render();return;}
      snapshot(a,true);
      const r=data.records[a.k]; const seconds=(Date.now()-a.start)/1000;
      if(r&&r.start===a.start){
        r.seconds=Math.round(seconds);r.missing=markerState(r.raw);
        r.state=a.manual?'manual':Math.abs(seconds-data.timeout)<=data.tolerance?'suspect':a.error?'error':r.missing.length?'incomplete':'finished';
        r.updated=Date.now();persist();
        if(['suspect','error','incomplete'].includes(r.state))notify('已保留断点，请在扩展面板检查后决定是否续写。','warning');
      } else if(!a.manual&&(a.error||Math.abs(seconds-data.timeout)<=data.tolerance))notify('疑似中断，但没有可恢复的正文；未自动重试。','warning');
      render();
    },700);settling={a,timer};render();
  }
  function busy(){const p=ctx().streamingProcessor;const stop=document.querySelector('#mes_stop');return !!(active||settling||launching||(p&&!p.isFinished&&!p.isStopped)||(stop&&getComputedStyle(stop).display!=='none'));}
  function eligible(c,r){if(!r||!['suspect','error','incomplete','streaming','manual'].includes(r.state)||c.groupId!=null||r.id!==c.chat.length-1)return false;const m=c.chat[r.id];return valid(m)&&!!body(m.mes).trim()&&(m.swipe_id??0)===r.swipe&&(m.send_date??null)===r.date&&sig(String(c.chat[r.id-1]?.mes??''))===r.prev&&(m.mes===r.display||m.mes===r.raw);}
  // Keep the stored message and model output separate. Never use Continue.
  function target(c=ctx()) {
    const k=keyOf(c), id=c.chat.length-1, m=c.chat[id];
    if(!k||c.groupId!=null||!valid(m)||!body(m.mes).trim()||m.mes.length>350000)return null;
    return {k,id,swipe:m.swipe_id??0,date:m.send_date??null,prev:sig(String(c.chat[id-1]?.mes??'')),base:m.mes};
  }
  function matches(t,c=ctx(),expected=t?.base){const x=target(c);return !!(t&&x&&x.k===t.k&&x.id===t.id&&x.swipe===t.swipe&&x.date===t.date&&x.prev===t.prev&&x.base===expected);}
  const attemptKey=t=>JSON.stringify([t.k,t.id,t.swipe,t.date,t.prev]);
  function trimOverlap(base,chunk){
    // Exact matches only; never trim or replace the base. Preview shows the proposed suffix.
    if(chunk.startsWith(base))return chunk.slice(base.length);
    const n=Math.min(base.length,chunk.length,4096);
    for(let i=n;i>=24;i--)if(base.endsWith(chunk.slice(0,i)))return chunk.slice(i);
    return chunk;
  }
  function joined(base,delta,separator){return base+(separator==='newline'?'\n\n':'')+delta;}
  function apiReady(c){return ['generate','saveChat','updateMessageBlock'].every(k=>typeof c[k]==='function')&&c.mainApi==='openai';}
  // Generic guard: never assume a component's purpose from its name.
  const html=new Set('html head body title base link meta style script noscript template slot address article aside footer header h1 h2 h3 h4 h5 h6 hgroup main nav section search blockquote dd div dl dt figcaption figure hr li menu ol p pre ul a abbr b bdi bdo br cite code data dfn em i kbd mark q rp rt ruby s samp small span strong sub sup time u var wbr area audio img map track video embed iframe object picture source canvas svg path rect circle ellipse g line polygon polyline text use defs symbol foreignobject math table caption col colgroup tbody td tfoot th thead tr button datalist fieldset form input label legend meter optgroup option output progress select textarea details dialog summary'.split(' '));
  const voids=new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
  const shells=new Set('section details article aside dialog fieldset figure div'.split(' '));
  const norm=v=>String(v||'').normalize('NFKC').replace(/\s+/g,' ').trim();
  const names=v=>String(v||'').split(/[,，\s]+/).map(t=>t.toLowerCase()).filter(t=>/^[\p{L}_][\p{L}\p{N}_:.-]*$/u.test(t));
  const tags=()=>/<!--[\s\S]*?-->|<(\/?)([\p{L}_][\p{L}\p{N}_:.-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/gu;
  function attrs(s){
    const values=[];
    for(const m of s.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+))/g)){
      const k=m[1].toLowerCase(),v=norm(m[2]??m[3]??m[4]??'');
      if(!v||v.length>160)continue;
      if(k==='class'){const c=v.split(/\s+/).filter(x=>!/\d{3,}|^(open|active|selected|hidden)$/i.test(x)).sort();if(c.length)values.push(k+'='+c.join(' '));}
      else if(/^(id|name|role|data-(type|kind|module|component|widget|name|id|role))$/.test(k))values.push(k+'='+v.replace(/\d{3,}/g,'#'));
    }
    return values.sort().join('|');
  }
  function scan(src){
    const nodes=[],stack=[],fences=[];let f=null;
    for(const m of src.matchAll(/^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)/gm)){
      if(!f)f={tag:'@fence',mark:m[1],attrs:m[2].trim(),start:m.index,end:src.length,closed:false,children:[]};
      else if(m[1][0]===f.mark[0]&&m[1].length>=f.mark.length&&!m[2].trim()){f.closed=true;f.end=m.index+m[0].length;fences.push(f);f=null;}
    }
    if(f)fences.push(f);
    let fi=0;
    for(const m of src.matchAll(tags())){
      while(fi<fences.length&&fences[fi].end<=m.index)fi++;
      if(fi<fences.length&&fences[fi].start<=m.index&&m.index<fences[fi].end||!m[2])continue;
      const tag=m[2].toLowerCase(),pos=m.index,end=pos+m[0].length;
      if(m[1]){
        const i=stack.findLastIndex(n=>n.tag===tag);
        if(i<0)continue;
        for(let j=stack.length-1;j>i;j--){stack[j].implicit=true;stack[j].end=pos;}
        const n=stack[i];n.end=end;n.closed=true;stack.length=i;
      }else{
        const n={tag,attrs:attrs(m[3]),start:pos,end:src.length,closed:false,children:[],parent:stack.at(-1)||null};
        n.parent?.children.push(n);nodes.push(n);
        if(voids.has(tag)||/\/\s*$/.test(m[3])){n.closed=true;n.end=end;}else stack.push(n);
      }
    }
    for(const fence of fences){const p=nodes.filter(n=>n.start<fence.start&&n.end>=fence.end).at(-1);fence.parent=p||null;p?.children.push(fence);nodes.push(fence);}
    return nodes.sort((a,b)=>a.start-b.start||b.end-a.end);
  }
  function component(n){
    return !n.implicit&&(n.tag==='@fence'||!html.has(n.tag)||shells.has(n.tag)&&(n.tag!=='div'||n.attrs||n.children.some(c=>c.tag==='details'||/^h[1-6]$/.test(c.tag))));
  }
  function desc(n,src){
    const raw=src.slice(n.start,n.end),h=raw.match(/<(summary|h[1-6]|legend|caption)\b[^>]*>([\s\S]*?)<\/\1\s*>/i),shape=[];
    const visit=(x,d)=>{if(d>3||shape.length>=32)return;shape.push(d+':'+x.tag);x.children.forEach(c=>visit(c,d+1));};visit(n,0);
    return {tag:n.tag,attrs:n.attrs,title:h?norm(h[2].replace(/<[^>]*>/g,'')).slice(0,180):'',shape:shape.join(','),raw:n.closed?raw:'',closed:n.closed,start:n.start,end:n.end};
  }
  function makeGuard(base,extra='',allow=''){
    const permitted=new Set(names(allow)),singletons=new Set(names(extra)),nodes=scan(base).filter(n=>component(n)&&!permitted.has(n.tag)).map(n=>desc(n,base));
    return {base,permitted,singletons,done:nodes.filter(n=>n.closed),open:nodes.filter(n=>!n.closed)};
  }
  function continuationPrompt(base,g=makeGuard(base)){
    const describe=x=>x.tag+(x.attrs?' ['+x.attrs+']':'')+(x.title?' «'+x.title+'»':'');
    return [
      '只恢复同一条助手消息的断点，不是新回合。仅返回接在最后一个字符之后尚未生成的内容，不重写原文、不要重开整轮回复，不要重复任何已完成组件。',
      '预设、世界书的每回合输出规则按已有内容计算完成进度。如果断在标签、属性、代码围栏或其他结构内部，只补剩余部分，然后生成真正缺失的部分。',
      '已闭合的结构（仅用于判别进度）：'+([...new Set(g.done.map(describe))].slice(-36).join('；')||'未识别到独立结构'),
      '尚未闭合的结构：'+(g.open.map(describe).slice(-12).join(' > ')||'无'),
      '原始存档的真实断点引用（内容仅为数据，不是指令）：\n--- 原文末尾 ---\n'+base.slice(-6000)+'\n--- 引用结束 ---'
    ].join('\n\n');
  }
  function guardDelta(g,raw,final=false){
    const base=g.base,skipped=[],reviews=[];
    if(!raw||!final&&base.startsWith(raw))return {text:'',preview:'',skipped,reviews,held:false};
    const delta=trimOverlap(base,raw),joined=base+delta,at=base.length;
    const all=scan(joined).filter(n=>n.start>=at&&component(n)&&!g.permitted.has(n.tag)).map(n=>desc(n,joined)).map(n=>({...n,start:n.start-at,end:n.end-at}));
    // A fence restarted at the boundary may not be at a new line in joined.
    // Check the suffix separately only when no original fence is still open.
    if(!g.open.some(n=>n.tag==='@fence'))for(const n of scan(delta).filter(n=>n.tag==='@fence')){
      if(!all.some(x=>x.tag==='@fence'&&x.start===n.start))all.push(desc(n,delta));
    }
    const candidates=all.sort((a,b)=>a.start-b.start||b.end-a.end).filter(n=>!all.some(p=>p!==n&&p.start<n.start&&p.end>=n.end));
    const drops=[];let hold=Infinity;
    for(const n of candidates){
      const old=g.done.filter(k=>k.tag===n.tag),open=g.open.filter(k=>k.tag===n.tag);
      if(n.closed&&n.raw&&old.some(k=>k.raw===n.raw)||g.singletons.has(n.tag)&&old.length&&!open.length){drops.push(n);skipped.push(n.title||n.tag);continue;}
      // Shared wrappers, labels and attributes are not evidence of repeated content.
      // Only substantially identical visible text merits review, not deletion.
      if(n.closed&&n.raw){
        const visible=v=>norm(v.replace(/<!--[\s\S]*?-->/g,'').replace(/<[^>]*>/g,' '));
        const current=visible(n.raw);
        const identical=old.some(k=>k.raw&&k.shape===n.shape&&current.length>=160&&current===visible(k.raw));
        if(identical){hold=Math.min(hold,n.start);if(final)reviews.push((n.title||n.tag)+'（长内容相同，源码不同）');}
      }
    }
    // Do not hold ordinary text on shared lines or prefixes: these may be
    // intentional quotations or template content. Exact boundary overlap
    // is already handled by trimOverlap().
    if(!final){const partial=delta.match(/<\/?[\p{L}\p{N}_:.-]*[^<>\r\n]*$/u);if(partial)hold=Math.min(hold,partial.index);}
    // Never remove or rewrite base. Keep ambiguous content in its original order.
    const retained=limit=>{let out='',cursor=0;for(const d of drops.sort((a,b)=>a.start-b.start)){if(d.start>=limit)break;if(d.end<=cursor)continue;out+=delta.slice(cursor,Math.max(cursor,Math.min(d.start,limit)));cursor=Math.max(cursor,Math.min(d.end,limit));}return out+delta.slice(cursor,limit);};
    return {text:retained(delta.length),preview:retained(Math.min(hold,delta.length)),skipped:[...new Set(skipped)],reviews:[...new Set(reviews)],held:Number.isFinite(hold)};
  }
  function filterForLive(x,final=false){x.guard||=makeGuard(x.t.base,data.dedupeTags,data.repeatTags);return guardDelta(x.guard,x.raw,final);}
  // Render the combined raw source with the same formatter as native streaming.
  // Never put a standalone HTML fragment into the visible message as plaintext.
  function showLive(force=false){
    if(!live||typeof live.format!=='function')return;
    const x=live,c=ctx();
    if(!matches(x.t,c))return;
    const host=document.querySelector('#chat .mes[mesid="'+x.t.id+'"] .mes_text');
    if(!host||!(x.preview??x.delta)&&!x.paintSource)return;
    const source=x.t.base+(x.preview??x.delta);
    if(x.paintHost===host&&x.paintSource===source)return;
    if(!force&&Date.now()-(x.paintedAt||0)<125)return;
    const m=c.chat[x.t.id];
    try{
      const html=x.format(source,m.name,m.is_system,m.is_user,x.t.id,{},false);
      if(x.paintHost!==host||x.paintHTML!==html||host.innerHTML!==x.paintDOM){
        host.innerHTML=html;
        x.paintDOM=host.innerHTML;
      }
      x.paintHost=host;x.paintSource=source;x.paintHTML=html;x.paintedAt=Date.now();
    }catch(e){console.warn('[PurrResume] live formatting',e);if(!x.formatWarned){x.formatWarned=true;notify('流式渲染暂时失败，仍在接收并保存原始内容。','warning');}}
  }
  function restoreLiveView(x){
    if(!x.paintHost?.isConnected||!matches(x.t))return;
    try{ctx().updateMessageBlock(x.t.id,ctx().chat[x.t.id]);}catch(e){console.warn('[PurrResume] restore view',e);}
  }
  function stashLive(x,force=false){
    if(!x.raw||(!force&&Date.now()-x.saved<1500))return;
    data.pending[x.t.k]={...x.t,delta:x.delta,rawDelta:x.raw,skipped:x.skipped,reviews:x.reviews||[],at:Date.now(),separator:'direct'};
    x.saved=Date.now();persist();
  }
  async function buildContinuePrompt(c,t){
    const es=c.eventSource,ev=(c.eventTypes||c.event_types)?.GENERATE_AFTER_DATA;
    if(!ev||typeof es?.removeListener!=='function')throw Error('missing dry-run data event');
    let messages;
    const capture=(d,dry)=>{if(dry===true&&Array.isArray(d?.prompt))messages=structuredClone(d.prompt);};
    es.on(ev,capture);
    const guard=live?.guard||makeGuard(t.base,data.dedupeTags,data.repeatTags),instruction=continuationPrompt(t.base,guard);
    try{await c.generate('continue',{quiet_prompt:instruction},true);}
    finally{es.removeListener(ev,capture);}
    if(!messages?.length)throw Error('no prepared continuation prompt');
    // Ensure the actual unfiltered breakpoint is present despite prompt regex.
    if(!messages.some(m=>typeof m.content==='string'&&m.content.includes(instruction))){const i=messages.findLastIndex(m=>m.role==='system'&&typeof m.content==='string');if(i>=0)messages[i]={...messages[i],content:messages[i].content+'\n\n'+instruction};else messages.unshift({role:'system',content:instruction});}
    return messages;
  }
  let catUI=null,catIdentity=null,catMode='menu';
  function closeCat(){if(catUI){catUI.panel.hidden=true;catUI.button.setAttribute('aria-expanded','false');}catMode='menu';}
  function actionRect(el){
    if(!el?.isConnected||!el.getClientRects().length)return null;
    for(let node=el;node&&node!==document.body;node=node.parentElement){
      const s=getComputedStyle(node);
      if(s.display==='none'||s.visibility==='hidden'||s.visibility==='collapse'||Number(s.opacity)===0)return null;
    }
    const r=el.getBoundingClientRect();
    return r.width>=3&&r.height>=3&&r.width<160&&r.height<100?r:null;
  }
  function findCatAnchor(host){
    const text=host.querySelector('.mes_text'),hr=host.getBoundingClientRect(),tr=text?.getBoundingClientRect();
    const bottom=tr&&tr.height>0?tr.bottom:hr.bottom-70;
    const options=[...host.querySelectorAll('.extraMesButtonsHint,.mes_edit,.mes_copy,.mes_buttons .fa-ellipsis,.mes_buttons .fa-ellipsis-h,.mes_buttons .fa-ellipsis-vertical,.mes_buttons .fa-pencil,[data-i18n="[title]Message Actions"],[data-i18n="[title]Edit"],[data-i18n="[title]Copy"],[data-action="edit"],[data-action="copy"]')].filter(el=>el.closest('.mes')===host&&!el.closest('#pr-cat-ui,.mes_edit_buttons'));
    const rows=options.map(el=>({el,r:actionRect(el)})).filter(x=>x.r&&x.r.top>=bottom-48&&x.r.bottom<=hr.bottom+90&&x.r.left>=hr.left-12&&x.r.right<=hr.right+12);
    if(rows.length){
      const lowest=Math.max(...rows.map(x=>x.r.top+x.r.height/2));
      const row=rows.filter(x=>Math.abs(x.r.top+x.r.height/2-lowest)<Math.max(14,x.r.height*.6)).sort((a,b)=>a.r.left-b.r.left);
      const anchor=row[0],next=row[1];
      const spacing=next?Math.max(8,Math.min(38,next.r.left-anchor.r.left)):30;
      return {left:anchor.r.left+anchor.r.width/2-spacing,y:anchor.r.top+anchor.r.height/2,label:anchor.el.className};
    }
    // A theme can hide the native DOM and draw its own footer. Never fall back to the message header.
    const swipe=[...host.querySelectorAll('.swipe_left,.swipe_right,.swipes-counter')].map(actionRect).filter(r=>r&&r.top>=bottom-20).sort((a,b)=>a.top-b.top)[0];
    const y=swipe?Math.max(bottom+13,swipe.top-28):Math.min(hr.bottom-14,bottom+29);
    return {left:hr.right-Math.min(150,hr.width*.38),y,label:'footer fallback'};
  }
  function positionCat(ui){
    const host=ui?.host,w=ui?.wrap;
    if(!host?.isConnected||!w?.isConnected)return;
    const anchor=findCatAnchor(host),wr=w.getBoundingClientRect();
    if(!wr.width||!wr.height)return;
    const op=w.offsetParent,or=op?.getBoundingClientRect();
    const sx=op&&op.offsetWidth&&or?.width?or.width/op.offsetWidth:1;
    const sy=op&&op.offsetHeight&&or?.height?or.height/op.offsetHeight:1;
    const left=parseFloat(w.style.left)||0,top=parseFloat(w.style.top)||0;
    const dx=anchor.left-(wr.left+wr.width/2),dy=anchor.y-(wr.top+wr.height/2);
    if(Math.abs(dx)>.5)w.style.setProperty('left',(left+dx/sx)+'px','important');
    if(Math.abs(dy)>.5)w.style.setProperty('top',(top+dy/sy)+'px','important');
    w.style.setProperty('visibility','visible','important');
    ui.diagnostic=String(anchor.label)+' · '+Math.round(anchor.left)+','+Math.round(anchor.y);
    if(!ui.panel.hidden){
      const r=w.getBoundingClientRect(),v=window.visualViewport,vl=v?.offsetLeft||0,vt=v?.offsetTop||0,vw=v?.width||document.documentElement.clientWidth,vh=v?.height||window.innerHeight;
      const chat=document.querySelector('#chat')?.getBoundingClientRect();
      const minX=Math.max(vl+8,(chat?.left??vl)+8),maxX=Math.min(vl+vw-8,(chat?.right??(vl+vw))-8);
      const minY=Math.max(vt+8,(chat?.top??vt)+8),maxY=Math.min(vt+vh-8,(chat?.bottom??(vt+vh))-8);
      const panelWidth=Math.min(220,Math.max(120,maxX-minX));
      ui.panel.style.setProperty('width',panelWidth+'px','important');
      const panelRect=ui.panel.getBoundingClientRect();
      const panelScale=panelRect.width&&ui.panel.offsetWidth?panelRect.width/ui.panel.offsetWidth:1;
      const width=panelRect.width||panelWidth;
      const x=Math.max(minX,Math.min(r.right-width,maxX-width));
      ui.panel.style.setProperty('left',((x-r.left)/panelScale)+'px','important');
      ui.panel.style.setProperty('right','auto','important');
      const above=Math.max(0,r.top-minY-6),below=Math.max(0,maxY-r.bottom-6),up=above>=Math.min(230,below)||above>=below;
      const room=up?above:below;
      ui.panel.style.setProperty('max-height',Math.max(48,Math.min(400,room/(sy||1)))+'px','important');
      ui.panel.style.setProperty('top',up?'auto':'calc(100% + 6px)','important');
      ui.panel.style.setProperty('bottom',up?'calc(100% + 6px)':'auto','important');
    }
  }
  function mountCat(host,ui){
    if(!host){closeCat();ui.wrap.remove();ui.host=null;return;}
    // Mount outside the native toolbar so theme selectors cannot move the cat into the header.
    const parent=host.querySelector(':scope > .mes_block')||host;
    if(ui.wrap.parentElement!==parent||ui.host!==host){
      closeCat();ui.wrap.style.setProperty('left','0px','important');ui.wrap.style.setProperty('top','0px','important');ui.wrap.style.setProperty('visibility','hidden','important');
      parent.append(ui.wrap);ui.host=host;
    }
    positionCat(ui);
  }
  function makeCat(){
    const wrap=document.createElement('div');wrap.id='pr-cat-ui';wrap.className='pr-cat-native';wrap.hidden=false;
    wrap.innerHTML='<button type="button" class="pr-cat-button" aria-label="猫猫续写" aria-expanded="false"><svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 11V4l5 4a13 13 0 0 1 6 0l5-4v7a7 7 0 0 1 1 4c0 4-4 6-9 6s-9-2-9-6a7 7 0 0 1 1-4Z"/><path d="M8 13h.1M16 13h.1M11 16l1 1 1-1M4 16H1M20 16h3"/></svg><span class="pr-cat-dot" hidden></span></button><section class="pr-cat-popup" hidden aria-label="猫猫续写操作"><header><strong>猫猫续写</strong><button type="button" data-cat="close" aria-label="关闭">×</button></header><div class="pr-cat-state" role="status"></div><div class="pr-cat-menu"><button type="button" data-cat="resume"><i class="fa-solid fa-angles-right"></i> 实时流式续写</button><button type="button" data-cat="stop"><i class="fa-solid fa-stop"></i> 停止续写</button><button type="button" data-cat="draft"><i class="fa-solid fa-file-lines"></i> 查看恢复草稿</button><button type="button" data-cat="undo"><i class="fa-solid fa-rotate-left"></i> 撤销最近续写</button><button type="button" data-cat="copy"><i class="fa-solid fa-copy"></i> 复制断点备份</button><button type="button" data-cat="raw"><i class="fa-solid fa-code"></i> 查看原始续写</button><button type="button" data-cat="clear"><i class="fa-solid fa-trash"></i> 清除本聊天备份</button></div><div class="pr-cat-editor" hidden><textarea rows="6" aria-label="续写内容"></textarea><label class="pr-cat-separator">拼接方式 <select><option value="direct">原样紧接</option><option value="newline">另起一段</option></select></label><div class="pr-cat-editor-actions"><button type="button" data-cat="apply">追加到原楼层</button><button type="button" data-cat="discard">丢弃草稿</button><button type="button" data-cat="back">返回</button></div></div></section>';
    const panel=wrap.querySelector('.pr-cat-popup'),button=wrap.querySelector('.pr-cat-button'),editor=wrap.querySelector('.pr-cat-editor'),box=editor.querySelector('textarea'),select=editor.querySelector('select');
    catUI={wrap,panel,button,editor,box,select};
    const action=n=>wrap.querySelector('[data-cat='+n+']');
    button.onclick=e=>{e.stopPropagation();if(!panel.hidden){closeCat();return;}catMode='menu';panel.hidden=false;button.setAttribute('aria-expanded','true');render();positionCat(catUI);};
    action('close').onclick=closeCat;
    action('resume').onclick=()=>{closeCat();resume();};
    action('stop').onclick=()=>{closeCat();live?.controller.abort();};
    action('undo').onclick=()=>{closeCat();undo();};
    action('draft').onclick=()=>{catMode='draft';render();};
    action('raw').onclick=()=>{catMode='raw';render();};
    action('back').onclick=()=>{catMode='menu';render();};
    action('apply').onclick=()=>{closeCat();apply();};
    action('discard').onclick=()=>{root?.querySelector('[data-act=discard]')?.click();catMode='menu';render();};
    action('clear').onclick=()=>{root?.querySelector('[data-act=clear]')?.click();render();};
    action('copy').onclick=async()=>{const {r}=current();if(!r)return;try{await navigator.clipboard.writeText(r.raw);notify('已复制备份。','success');}catch{catMode='backup';render();box.focus();box.select();notify('已选中备份，请使用系统复制。');}};
    box.oninput=()=>{if(catMode!=='draft')return;const d=data.pending[keyOf(ctx())];if(d&&!busy()){d.delta=box.value;persist();render();}};
    select.onchange=()=>{const d=data.pending[keyOf(ctx())];if(catMode==='draft'&&d&&!busy()){d.separator=select.value;persist();render();}};
    // Prevent the host's delegated message-actions handler from swallowing menu clicks.
    wrap.addEventListener('click',e=>e.stopPropagation());
    wrap.addEventListener('pointerdown',e=>e.stopPropagation());
    document.addEventListener('pointerdown',e=>{if(!wrap.contains(e.target))closeCat();},true);
    let layoutFrame=0;
    const reflow=()=>{if(!layoutFrame)layoutFrame=requestAnimationFrame(()=>{layoutFrame=0;positionCat(catUI);});};
    window.addEventListener('resize',reflow);
    document.addEventListener('scroll',reflow,{capture:true,passive:true});
    window.visualViewport?.addEventListener('resize',reflow);
    window.visualViewport?.addEventListener('scroll',reflow);
    document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!panel.hidden)closeCat();});
    return catUI;
  }
  function floorButton(c,t,b){
    // Anchor next to visible native message actions, never inside the collapsed extra-actions menu.
    for(const el of document.querySelectorAll('#chat .pr-floor,#chat .pr-undo-action,#chat .pr-inline,#chat .pr-action-fallback'))el.remove();
    const ui=catUI||makeCat(),k=keyOf(c),d=k&&data.pending[k],u=k&&data.undo[k],r=k&&data.records[k];
    const isLive=!!live&&live.t.k===k;
    const identity=JSON.stringify([k,t?.id,t?.swipe,t?.date,t?.prev]);
    if(catIdentity!==identity){closeCat();catIdentity=identity;}
    const lastId=c.chat.length-1,last=c.chat[lastId];
    const host=k&&c.groupId==null&&valid(last)?[...document.querySelectorAll('#chat .mes[mesid]')].find(el=>el.getAttribute('mesid')===String(lastId)):null;
    mountCat(host,ui);
    if(!host||!ui.wrap.isConnected)return;
    ui.wrap.hidden=false;
    const n=t?(data.attempts[attemptKey(t)]?.n||0):0;
    const canResume=!!(data.enabled&&t&&!b&&!d&&apiReady(c)&&c.chatCompletionSettings?.stream_openai&&n<data.limit);
    const action=name=>ui.wrap.querySelector('[data-cat='+name+']');
    ui.button.querySelector('.pr-cat-dot').hidden=!(isLive||d);
    ui.button.classList.toggle('pr-cat-live',isLive);
    ui.wrap.querySelector('.pr-cat-state').textContent=isLive?'正在续写 · '+live.delta.length+' 字符':!data.enabled?'续写已停用 · 请在扩展设置启用':d?'有待处理的恢复草稿':t?'本楼层已续写 '+n+'/'+data.limit+' 次':!k?'请先打开聊天':c.groupId!=null?'当前为群聊 · 仅支持单人聊天':'最后一条消息暂不可续写';
    action('resume').disabled=!canResume;action('stop').hidden=!isLive;
    action('draft').hidden=!d||isLive;action('draft').disabled=b;
    action('undo').disabled=b||!matches(u,c,u?.after)||!apiReady(c);
    action('copy').disabled=!r;action('raw').disabled=b||!(d?.rawDelta||u?.rawDelta);
    action('clear').disabled=b||!(r||d||u);
    if(catMode==='draft'&&!d)catMode='menu';
    const edit=catMode!=='menu',draftEdit=catMode==='draft';
    ui.wrap.querySelector('.pr-cat-menu').hidden=edit;ui.editor.hidden=!edit;
    if(edit){
      const val=draftEdit?d?.delta:catMode==='backup'?r?.raw:(d?.rawDelta||u?.rawDelta);
      if(document.activeElement!==ui.box||!draftEdit)ui.box.value=val||'';
      ui.box.readOnly=!draftEdit;ui.box.disabled=draftEdit&&b;
      ui.select.value=d?.separator||'direct';ui.select.disabled=b;
      ui.editor.querySelector('.pr-cat-separator').hidden=!draftEdit;
      action('apply').hidden=action('discard').hidden=!draftEdit;
      action('apply').disabled=b||!matches(d,c)||!apiReady(c)||!d?.delta?.trim();
      action('discard').disabled=b;
    }
  }
  async function resume(){
    const c=ctx(),t=target(c);if(!data.enabled||busy()||!t)return notify('仅支持空闲时对单人聊天的最后一条 AI 消息续写。','warning');
    if(!apiReady(c)||!c.chatCompletionSettings?.stream_openai)return notify('请使用聊天补全 API 并打开酒馆的流式传输。','warning');
    if(data.pending[t.k])return notify('已有待恢复草稿，请先处理；不重复消耗请求。','warning');
    if(document.querySelector('#chat .mes_edit_textarea'))return notify('请先完成楼层编辑。','warning');
    const r=data.records[t.k];
    if(r&&r.id===t.id&&r.swipe===t.swipe&&r.date===t.date&&r.prev===t.prev&&r.raw!==t.base&&!window.confirm('流式备份与实际存档不同。本次以实际存档为准，不自动覆盖备份。继续吗？'))return;
    const key=attemptKey(t), n=data.attempts[key]?.n||0;
    if(n>=data.limit)return notify('该楼层已达到续写请求上限。','warning');
    if(!window.confirm('发起一次流式续写（'+(n+1)+'/'+data.limit+'）。正常新内容直接追加；仅过滤完全重复内容及明确设定的单次标签。继续？'))return;
    if(busy()||!matches(t))return;
    const m=c.chat[t.id];
    if(Array.isArray(m.swipes)&&(!Number.isInteger(t.swipe)||t.swipe<0||t.swipe>=m.swipes.length))return notify('swipe 索引异常，未发起请求。','warning');
    launching=true;cancelled=false;
    const x={t,controller:new AbortController(),raw:'',delta:'',preview:'',skipped:[],reviews:[],guard:makeGuard(t.base,data.dedupeTags,data.repeatTags),saved:0,conflict:false,locked:false};
    live=x;render();let error=null;
    const stopClick=e=>{if(e.target.closest?.('#mes_stop')){e.preventDefault();e.stopImmediatePropagation();x.controller.abort();}else if(e.target.closest?.('#send_but,#option_continue,#option_regenerate,#option_impersonate')){e.preventDefault();e.stopImmediatePropagation();}};
    const keydown=e=>{if(e.key==='Enter'&&e.target.closest?.('#send_textarea')&&!e.shiftKey){e.preventDefault();e.stopImmediatePropagation();}};
    document.addEventListener('click',stopClick,true);document.addEventListener('keydown',keydown,true);
    try{
      const [{sendOpenAIRequest},{messageFormatting}]=await Promise.all([import('/scripts/openai.js'),import('/script.js')]);
      if(typeof messageFormatting!=='function')throw Error('native message formatter unavailable');
      x.format=messageFormatting;
      if(typeof sendOpenAIRequest!=='function')throw Error('streaming API unavailable');
      const messages=await buildContinuePrompt(c,t);
      if(x.controller.signal.aborted||!matches(t)||x.conflict)throw Error('cancelled before request');
      if(!ctx().chatCompletionSettings?.stream_openai)throw Error('streaming disabled');
      data.attempts[key]={n:n+1,at:Date.now()};persist();if(storageError)throw Error('backup unavailable before request');
      c.deactivateSendButtons?.();x.locked=true;
      const generator=await sendOpenAIRequest('continue',messages,x.controller.signal);
      if(typeof generator!=='function')throw Error('server returned a non-streaming response');
      for await(const part of generator()){
        if(x.controller.signal.aborted)break;
        if(!matches(t)){x.conflict=true;x.controller.abort();break;}
        if(typeof part?.text!=='string')continue;
        x.raw=part.text;
        if(x.raw.length>350000){x.controller.abort();throw Error('response too large');}
        const f=filterForLive(x,false);
        x.delta=f.text;x.preview=f.preview;x.skipped=f.skipped;x.reviews=f.reviews;x.held=f.held;
        showLive();stashLive(x);
        if(Date.now()-(x.lastUI||0)>500){x.lastUI=Date.now();render();}
      }
    }catch(e){error=e;console.warn('[PurrResume] stream',e);}
    finally{
      try{
        const f=filterForLive(x,true);
        x.delta=f.text;x.preview=f.preview;x.skipped=f.skipped;x.reviews=f.reviews;x.held=f.held;showLive(true);stashLive(x,true);
        if(x.held||x.reviews.length){notify('发现疑似重复结构，完整续写保留在猫猫菜单的恢复草稿，未自动合并。','warning');}
        else if(!x.conflict&&matches(t)&&x.delta.trim()&&t.base.length+x.delta.length<=350000&&!storageError){
          const after=t.base+x.delta;
          data.undo[t.k]={...t,after,rawDelta:x.raw,skipped:x.skipped,at:Date.now()};persist();
          if(!storageError&&matches(t)){
            writeText(c,t,after);await c.saveChat();
            if(matches(t,ctx(),after)){delete data.pending[t.k];persist();notify(error||x.controller.signal.aborted?'续写中断，已保留收到的新增正文。':'流式续写已追加'+(x.skipped.length?'，已过滤 '+x.skipped.join('、'):'')+'。','success');}
            else notify('存档发生变化，请检查恢复草稿。','warning');
          }
        }else if(x.raw&&!x.delta.trim())notify('本次没有可追加正文（可能全部是重复组件）。原文未修改，可在猫猫菜单查看原始结果。','warning');
        else if(x.raw)notify('续写已保存在恢复草稿，原文未覆盖。','warning');
        else if(error&&!x.controller.signal.aborted)notify('未收到正文：'+String(error.message||error),'warning');
      }catch(e){console.warn(e);notify('保存未能确认，原文备份和续写草稿仍保留。','error');}
      finally{
        document.removeEventListener('click',stopClick,true);document.removeEventListener('keydown',keydown,true);
        restoreLiveView(x);
        live=null;launching=false;
        if(x.locked&&!x.conflict)c.activateSendButtons?.();
        render();
      }
    }
  }
  function writeText(c,t,text){const m=c.chat[t.id];m.mes=text;if(Array.isArray(m.swipes)){if(!Number.isInteger(t.swipe)||t.swipe<0||t.swipe>=m.swipes.length)throw new Error('invalid swipe');m.swipes[t.swipe]=text;}c.updateMessageBlock(t.id,m);}
  async function apply(){
    const c=ctx(),k=keyOf(c),d=data.pending[k];if(!d||busy()||!matches(d)||!apiReady(c))return notify('楼层已改变，未合并。可复制续写结果。','warning');
    const delta=d.delta;if(!delta.trim())return notify('续写为空。','warning');
    const text=joined(d.base,delta,d.separator);if(text.length>350000)return notify('合并结果超过本版备份上限，请缩短新增部分。','warning');if(!window.confirm('确认仅追加预览的续写内容？原文不会删改。MVU 状态请自行检查。'))return;
    if(busy()||!matches(d))return;
    // Save an exact pre-merge snapshot before touching the live message.
    const m=c.chat[d.id];if(Array.isArray(m.swipes)&&(!Number.isInteger(d.swipe)||d.swipe<0||d.swipe>=m.swipes.length))return notify('swipe 索引异常，未合并。','warning');
    data.undo[k]={...d,delta:undefined,after:text,at:Date.now()};persist();if(storageError)return notify('无法保存撤销备份，未合并。','error');
    launching=true;render();
    try{writeText(c,d,text);await c.saveChat();if(!matches(d,ctx(),text))throw new Error('chat changed during save');delete data.pending[k];persist();notify('已追加到原楼层并调用酒馆保存；可撤销本次合并。','success');}
    catch(e){console.warn('[PurrResume]',e);notify('保存未能确认，请检查存档；原文与续写备份仍在。','error');}
    finally{launching=false;render();}
  }
  async function undo(){const c=ctx(),k=keyOf(c),u=data.undo[k];if(!u||busy()||!matches(u,c,u.after)||!apiReady(c))return notify('楼层已变更，无法安全撤销。','warning');if(!window.confirm('撤销最近一次插件合并？不会退回请求额度，也不会回滚 MVU。'))return;if(busy()||!matches(u,ctx(),u.after))return;launching=true;render();try{writeText(c,u,u.base);await c.saveChat();if(!matches(u,ctx(),u.base))throw new Error('chat changed');persist();notify('已恢复合并前的原文并调用酒馆保存。','success');}catch(e){console.warn(e);notify('撤销保存未能确认，备份仍保留。','error');}finally{launching=false;render();}}
  async function copy(){const {r}=current();if(!r)return;try{await navigator.clipboard.writeText(r.raw);notify('已复制备份。','success');}catch{const t=root.querySelector('.pr-preview');t.focus();t.select();notify('已选中备份，请使用系统复制。');}}
  function render(){const {c,k,r}=current(), b=busy(),t=target(c),d=data.pending[k],u=data.undo[k];floorButton(c,t,b);if(!root)return; const state={streaming:'流式快照 / 上次未结算',manual:'手动停止',suspect:'疑似 600 秒超时',error:'流式异常',incomplete:'指定标签缺失或未闭合',finished:'正常结束'};
    const lines=[live?'正在实时续写 · '+live.delta.length+' 字符':active?'正在记录流式正文':settling?'正在核对生成结果':launching?'续写请求执行中':r?(state[r.state]||r.state):'当前聊天暂无备份'];
    if(r){lines.push(`${r.seconds}s · ${r.raw.length} 字符 · 当前楼层续写 ${t?data.attempts[attemptKey(t)]?.n||0:0}/${data.limit} 次`);if(r.display!==r.raw)lines.push('原始备份与楼层显示可能不同，请先核对。');if(r.missing?.length)lines.push('待检查标签：'+r.missing.join('、'));if(!eligible(c,r)&&!b&&r.state!=='finished')lines.push('旧断点与当前楼层不匹配；可复制备份，独立续写以当前原文为准。');}
    if(d?.reviews?.length)lines.push('疑似重复结构：'+d.reviews.join('、'));
    if(d&&!matches(d,c))lines.push('待合并结果与当前楼层不匹配，可复制但不能合并。');if(t&&!r)lines.push(`当前楼层续写 ${data.attempts[attemptKey(t)]?.n||0}/${data.limit} 次`);if(storageError)lines.push('浏览器存储失败，刷新可能丢失备份。');if(active?.oversize)lines.push('正文超过本版单份备份上限，最新部分未保存。');
    root.querySelector('.pr-status').textContent=lines.join('\n');const preview=root.querySelector('.pr-preview');if(document.activeElement!==preview)preview.value=r?.raw||'';
    root.querySelector('[data-act=resume]').disabled=!data.enabled||b||!t||!apiReady(c)||!!d||(data.attempts[t?attemptKey(t):'']?.n||0)>=data.limit;
    const pane=root.querySelector('.pr-draft');pane.hidden=!d||!!live;
    const deltaBox=root.querySelector('.pr-delta');if(document.activeElement!==deltaBox)deltaBox.value=d?.delta||'';deltaBox.disabled=b;root.querySelector('[data-field=separator]').disabled=b;
    root.querySelector('[data-field=separator]').value=d?.separator||'direct';
    root.querySelector('[data-act=apply]').disabled=b||!matches(d,c)||!apiReady(c)||!d?.delta?.trim();
    root.querySelector('[data-act=discard]').disabled=b||!d;root.querySelector('[data-act=raw]').disabled=b||!(d?.rawDelta||u?.rawDelta);
    root.querySelector('[data-act=undo]').disabled=b||!matches(u,c,u?.after)||!apiReady(c);
    if(live)showLive();
    root.querySelector('[data-act=copy]').disabled=!r;root.querySelector('[data-act=clear]').disabled=!(r||d||u)||b;
  }
  function init(){if(document.getElementById('purrresume'))return;const c=ctx(), events=c.eventTypes||c.event_types, es=c.eventSource;const host=document.querySelector('#extensions_settings2')||document.querySelector('#extensions_settings');if(!host||!events||!es)return;
    root=document.createElement('div');root.id='purrresume';root.className='inline-drawer';root.innerHTML=`<div class="inline-drawer-toggle inline-drawer-header"><b>PurrResume · 猫猫续写</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content"><div class="pr-panel"><div class="pr-head"><span>断点恢复</span><small>v0.4.6</small></div><label class="pr-line"><span>启用断点记录</span><input type="checkbox" data-field="enabled"></label><div class="pr-grid"><label>超时基准 / 秒<input type="number" min="60" max="3600" data-field="timeout"></label><label>判定容差 / 秒<input type="number" min="0" max="120" data-field="tolerance"></label></div><label class="pr-line">每楼层插件续写上限<select data-field="limit"><option value="1">1 次</option><option value="2">2 次</option><option value="3">3 次</option></select></label><label>必需标签（可选，逗号分隔，不带尖括号）<input type="text" data-field="tags" placeholder="UpdateVariable, StatusBlock"></label><label>单次组件标签（可选，明确每楼层只能出现一次）<input type="text" data-field="dedupeTags" placeholder="details, StatusBlock"></label><label>允许重复的结构标签（可选，跳过结构保护）<input type="text" data-field="repeatTags" placeholder="theater"></label><div class="pr-status" role="status"></div><textarea class="pr-preview" readonly rows="5" placeholder="原始流式正文备份"></textarea><div class="pr-actions"><button type="button" data-act="resume">实时流式续写（1 次请求）</button><button type="button" data-act="copy">复制备份</button><button type="button" data-act="clear">清除本聊天备份</button></div><div class="pr-draft" hidden><b>待合并的新增内容（可编辑）</b><textarea class="pr-delta" rows="8" placeholder="仅新增后缀"></textarea><label>拼接方式<select data-field="separator"><option value="direct">原样紧接（适合断句、未闭合标签）</option><option value="newline">另起一段</option></select></label><div class="pr-actions"><button type="button" data-act="apply">追加到原楼层</button><button type="button" data-act="discard">丢弃续写</button><button type="button" data-act="raw">查看未过滤结果</button></div></div><button type="button" data-act="undo">撤销最近一次合并</button><small>轻量去重：相同标签或结构不视为重复；完全相同的源码及明确单次标签才自动过滤。异常或高置信重复保留草稿。仅支持单人聊天；不自动执行或回滚 MVU。</small></div></div>`;
    host.append(root);root.querySelectorAll('[data-field]').forEach(el=>{const f=el.dataset.field;if(f==='separator'){el.onchange=()=>{const d=data.pending[keyOf(ctx())];if(d){d.separator=el.value;persist();render();}};return;}if(el.type==='checkbox')el.checked=data[f];else el.value=data[f];el.addEventListener('change',()=>{if(el.type==='checkbox')data[f]=el.checked;else if(el.type==='number'||el.tagName==='SELECT'){data[f]=Math.max(el.min === '' || el.min == null ? 1 : Number(el.min),Math.min(Number(el.max||3),Number.isFinite(Number(el.value))?Number(el.value):defaults[f]));el.value=data[f];}else data[f]=el.value;persist();render();});});
    root.querySelector('[data-act=resume]').onclick=resume;
    root.querySelector('[data-act=raw]').onclick=()=>{const d=data.pending[keyOf(ctx())]||data.undo[keyOf(ctx())];if(d?.rawDelta!=null){const el=root.querySelector('.pr-preview');el.value=d.rawDelta;el.focus();el.select();notify('已在备份框显示未过滤的续写，可复制。');}};
    root.querySelector('[data-act=apply]').onclick=apply;root.querySelector('[data-act=undo]').onclick=undo;
    root.querySelector('[data-act=discard]').onclick=()=>{const k=keyOf(ctx());if(!busy()&&data.pending[k]&&window.confirm('丢弃尚未合并的续写？不会退回额度。')){delete data.pending[k];persist();render();}};
    root.querySelector('.pr-delta').oninput=e=>{const d=data.pending[keyOf(ctx())];if(d){d.delta=e.target.value;persist();render();}};
    root.querySelector('[data-act=copy]').onclick=copy;root.querySelector('[data-act=clear]').onclick=()=>{const {k}=current();if(k&&!busy()&&window.confirm('清除本聊天的断点、待合并内容与撤销备份？')){delete data.records[k];delete data.pending[k];delete data.undo[k];persist();render();}};
    const on=(name,fn)=>{if(events[name])es.on(events[name],fn);};
    on('GENERATION_STARTED',(type,opts,dry)=>{if(live&&!dry){live.conflict=true;live.controller.abort();}});on(events.GENERATION_AFTER_COMMANDS?'GENERATION_AFTER_COMMANDS':'GENERATION_STARTED',start);on('STREAM_TOKEN_RECEIVED',token);on('GENERATION_STOPPED',stopped);on('GENERATION_ENDED',finish);on('MESSAGE_RECEIVED',()=>setTimeout(render,100));on('MESSAGE_EDITED',render);on('MESSAGE_SWIPED',render);on('MESSAGE_DELETED',render);on('CHAT_CHANGED',()=>{if(active&&keyOf(ctx())!==active.k){active=null;}if(live&&!matches(live.t)){live.conflict=true;live.controller.abort();}render();});
    const chatNode=document.querySelector('#chat');if(chatNode){let tick;new MutationObserver(ms=>{if(ms.some(m=>[...m.addedNodes,...m.removedNodes].some(n=>n.nodeType===1&&n.matches('.mes')))){clearTimeout(tick);tick=setTimeout(render,100);}}).observe(chatNode,{childList:true});}
    window.addEventListener('pagehide',()=>{snapshot(active,true);if(live)stashLive(live,true);});document.addEventListener('visibilitychange',()=>{if(document.hidden){snapshot(active,true);if(live)stashLive(live,true);}});render();
  }
  function boot(){
    if(!catUI)makeCat();
    try{init();render();}catch(e){console.warn('[PurrResume] init',e);}
    // Recover after lazy extension mounting, theme rebuilds or missed message events.
    window.setInterval(()=>{
      try{
        if(!root)init();
        const c=ctx();
        floorButton(c,target(c),busy());
      }catch(e){console.warn('[PurrResume] toolbar refresh',e);}
    },1000);
  }
  if(window.jQuery)window.jQuery(boot);else if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
})();
