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
  // HTML and narrative wrappers are not automatically treated as one-off components.
  const transparentTags=new Set('p br div span b i u em strong a img hr li ul ol table tr td th thead tbody h1 h2 h3 h4 h5 h6 html body head style script pre code font input meta link svg path rect circle content story text scene narrative response message main article section details summary 正文 剧情 故事 叙事'.split(' '));
  const tagPattern=()=>/<(\/?)([\p{L}_][\p{L}\p{N}_:.-]*)(?:\s[^<>]*)?\s*(\/?)>/gu;
  const names=value=>String(value||'').split(/[,，\s]+/).map(x=>x.trim().toLowerCase()).filter(x=>/^[\p{L}_][\p{L}\p{N}_:.-]*$/u.test(x));
  function componentInfo(base){
    const done=new Set(), stack=[];
    for(const m of base.matchAll(tagPattern())){
      const n=m[2].toLowerCase();if(transparentTags.has(n))continue;
      if(m[3]){if(!stack.length)done.add(n);continue;}
      if(!m[1])stack.push(n);
      else if(stack.at(-1)===n){stack.pop();if(!stack.length)done.add(n);}
    }
    return {done:[...done],open:[...new Set(stack)]};
  }
  function blockSet(base,extra='',allow=''){
    const info=componentInfo(base), blocked=new Set([...info.done,...names(extra).filter(n=>info.done.includes(n)||new RegExp('</'+n.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'\\s*>','iu').test(base))]);
    for(const n of [...info.open,...names(allow)])blocked.delete(n);
    return blocked;
  }
  function filterDelta(base,raw,final=false,extra='',allow=''){
    const blocked=blockSet(base,extra,allow), skipped=new Set();
    if(!final&&base.startsWith(raw))return {text:'',skipped:[]};
    const input=trimOverlap(base,raw);let out='',cursor=0;const dropping=[],kept=[];
    for(const m of input.matchAll(tagPattern())){
      const n=m[2].toLowerCase(),close=!!m[1],self=!!m[3],transparent=transparentTags.has(n);
      if(!dropping.length)out+=input.slice(cursor,m.index);
      cursor=m.index+m[0].length;
      if(dropping.length){
        if(n===dropping.at(-1)&&close)dropping.pop();
        else if(n===dropping.at(-1)&&!close&&!self)dropping.push(n);
        continue;
      }
      if(!close&&blocked.has(n)&&!kept.length){
        skipped.add(n);if(!self)dropping.push(n);continue;
      }
      out+=m[0];
      if(!transparent&&!self){
        if(!close)kept.push(n);else if(kept.at(-1)===n)kept.pop();
      }
    }
    if(!dropping.length){
      let tail=input.slice(cursor);
      // Never expose a partly received opening tag that might begin a duplicate block.
      const partial=tail.match(/<([\p{L}_][\p{L}\p{N}_:.-]*)[^<>]*$/u);
      if(partial&&[...blocked].some(n=>n.startsWith(partial[1].toLowerCase())||partial[1].toLowerCase()===n))tail=tail.slice(0,partial.index);
      else if(!final&&/<\/?[\p{L}\p{N}_:.\s-]*$/u.test(tail))tail=tail.replace(/<\/?[\p{L}\p{N}_:.\s-]*$/u,'');
      out+=tail;
    }
    return {text:out,skipped:[...skipped]};
  }
  // HTML theater shells need their own identity; <details> alone is not a component type.
  const sectionRE=()=>/<(\/?)section\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  const moduleRE=()=>/<small_theater:([^>{}\r\n]+)>([\s\S]*?)<\/small_theater(?::[^>\r\n]+)?>/gi;
  function theaterType(v){
    const t=String(v||'').replace(/<[^>]*>/g,'').toLowerCase();
    if(/晋江|jjwxc|jinjiang|读者评论|本章评论|章评|小说评论|评论区|催更|读者留言/.test(t))return 'comments';
    if(/超角色手机|个人终端|私密终端|私密空间|手机小剧场|本地私密缓存|手机使用|系统缓存|手机记录|设备记录|应用轨迹/.test(t))return 'phone';
    if(/聊天记录|会话记录|微信会话|微信聊天|群聊记录|聊天小剧场|messaging.app|chat.log|whatsapp|私聊记录/.test(t))return 'chat';
    if(/超论坛|论坛|树洞|匿名墙|发帖|帖子|热帖|校园墙|forum|楼主|灌水/.test(t))return 'forum';
    return '';
  }
  function sectionTitle(v){const m=v.match(/<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/i);return m?m[1].replace(/<[^>]*>/g,'').replace(/&nbsp;/gi,' ').trim():'';}
  function titleKey(t){return t.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu,'');}
  function sections(v){
    let depth=0,start=-1;const list=[];
    for(const m of v.matchAll(sectionRE())){
      if(!m[1]){if(depth++===0)start=m.index;}
      else if(depth&&--depth===0){const end=m.index+m[0].length;list.push({start,end,closed:true,raw:v.slice(start,end)});start=-1;}
    }
    if(depth&&start>=0)list.push({start,end:v.length,closed:false,raw:v.slice(start)});
    return list;
  }
  const isTheaterShell=v=>/<details\b/i.test(v)&&/<summary\b/i.test(v);
  function inspectTheaters(base){
    const end=base.toLowerCase().lastIndexOf('</content>');
    const all=sections(end>=0?base.slice(end+10):base).filter(x=>isTheaterShell(x.raw));
    return {done:all.filter(x=>x.closed),open:all.find(x=>!x.closed)||null};
  }
  function prepareTheaters(base,messages){
    const system=m=>m.role==='system'||m.role==='developer';
    const texts=messages.filter(system).map(m=>typeof m.content==='string'?m.content:Array.isArray(m.content)?m.content.filter(p=>p.type==='text').map(p=>p.text).join('\n'):'');
    const full=texts.join('\n');
    const ordered=/generate all\s*<small_theater/i.test(full)&&/in order/i.test(full)&&/wrap every mini.theater in\s*<section>/i.test(full);
    const modules=[];
    for(const m of full.matchAll(moduleRE())){const id=m[1].trim(),type=theaterType(id);if(type&&!modules.some(x=>x.type===type))modules.push({id,type});}
    const observed=inspectTheaters(base),doneTypes=new Set(),titles=new Set();
    for(const x of observed.done){const title=sectionTitle(x.raw),type=theaterType(title);if(title)titles.add(titleKey(title));if(type)doneTypes.add(type);}
    let currentType=observed.open?theaterType(sectionTitle(observed.open.raw)):'';
    if(ordered&&modules.length&&observed.done.length<=modules.length){
      observed.done.forEach((x,i)=>{if(!theaterType(sectionTitle(x.raw))&&modules[i]&&!doneTypes.has(modules[i].type)&&modules[i].type!==currentType)doneTypes.add(modules[i].type);});
      if(observed.open&&!currentType)currentType=modules[observed.done.length]?.type||'';
    }
    // Do not suppress the rule needed to finish an open component.
    if(currentType)doneTypes.delete(currentType);
    const plan={ordered:ordered&&modules.length>0,modules,doneTypes:[...doneTypes],titles:[...titles],currentType,open:!!observed.open,doneCount:observed.done.length};
    if(!plan.ordered||!plan.doneTypes.length)return {messages,plan};
    const done=modules.filter(m=>doneTypes.has(m.type)).map(m=>m.id),remaining=modules.filter(m=>!doneTypes.has(m.type)).map(m=>m.id);
    const edit=text=>text.replace(moduleRE(),(whole,id)=>doneTypes.has(theaterType(id))?'':whole).replace(/After <content>, generate all <small_theater:\{\{name\}\}> in order\./gi,'For this continuation only, generate only unfinished or not-yet-generated theaters in their original order.');
    const revised=messages.map(m=>!system(m)?m:typeof m.content==='string'?{...m,content:edit(m.content)}:Array.isArray(m.content)?{...m,content:m.content.map(p=>p.type==='text'&&typeof p.text==='string'?{...p,text:edit(p.text)}:p)}:m);
    const note='本次只进行断点续写，不是新回合。已完成的小剧场：'+done.join('、')+'，禁止重新生成。'+(plan.open?'原文末尾仍在未闭合剧场中，只从断点接着写，不重新输出 section/details/summary 开头。':'')+'尚需完成的剧场：'+(remaining.join('、')||'无，不得新建剧场')+'。';
    const last=revised.findLastIndex(m=>system(m)&&typeof m.content==='string');
    if(last>=0)revised[last]={...revised[last],content:revised[last].content+'\n\n'+note};
    return {messages:revised,plan};
  }
  function filterTheaters(base,delta,final,plan,allow=''){
    if(!plan||!delta||names(allow).some(n=>['section','details','summary'].includes(n)))return {text:delta,skipped:[]};
    const done=new Set(plan.doneTypes),titles=new Set(plan.titles),skipped=[];
    if(!plan.ordered&&!done.size&&!titles.size)return {text:delta,skipped};
    let prefix='',text=delta;
    if(plan.open){
      const open=inspectTheaters(base).open;
      if(open){
        let depth=0;for(const m of open.raw.matchAll(sectionRE()))depth+=m[1]?-1:1;
        let closedAt=-1;
        for(const m of delta.matchAll(sectionRE())){if(!m[1])depth++;else if(--depth<=0){closedAt=m.index+m[0].length;break;}}
        if(closedAt<0)return {text:delta,skipped};
        prefix=delta.slice(0,closedAt);text=delta.slice(closedAt);if(plan.currentType)done.add(plan.currentType);
      }
    }
    let out=prefix,cursor=0,usedUnknown=0;
    const possible=()=>plan.modules.filter(m=>!done.has(m.type)).length;
    for(const block of sections(text)){
      out+=text.slice(cursor,block.start);cursor=block.end;
      const raw=block.raw,title=sectionTitle(raw),key=titleKey(title),type=theaterType(title);
      if(!isTheaterShell(raw)){if(block.closed||final)out+=raw;continue;}
      if(!title&&!block.closed&&!final)continue;
      const duplicate=(key&&titles.has(key))||(type&&done.has(type))||(plan.ordered&&possible()<=usedUnknown);
      if(duplicate){skipped.push(type||title||'重复小剧场');continue;}
      if(!type&&plan.ordered&&!block.closed&&!final)continue;
      out+=raw;
      if(block.closed||final){if(type)done.add(type);else if(plan.ordered)usedUnknown++;if(key)titles.add(key);}
    }
    out+=text.slice(cursor);
    return {text:out,skipped:[...new Set(skipped)]};
  }
  function filterForLive(x,final=false){
    const first=filterDelta(x.t.base,x.raw,final,data.dedupeTags,data.repeatTags);
    const second=filterTheaters(x.t.base,first.text,final,x.theaterPlan,data.repeatTags);
    return {text:second.text,skipped:[...new Set([...first.skipped,...second.skipped])]};
  }
  function continuationPrompt(base){
    const {open}=componentInfo(base),done=[...blockSet(base,data.dedupeTags,data.repeatTags)];
    return '这是上一条助手消息的断点续写，不是新回合。只输出接在最后一条助手消息末尾的新增内容，优先接续正文，不复述原文。已完成的独立组件不得再次生成：'+(done.join('、')||'无可识别标签')+'。未闭合组件：'+(open.join('、')||'无')+'。如果断点位于组件内，只补剩余部分。常规每回合格式在本次续写中不要求重发已完成的组件。不要输出续写标题、解释或重复标签。';
  }
  // Render the combined raw source with the same formatter as native streaming.
  // Never put a standalone HTML fragment into the visible message as plaintext.
  function showLive(force=false){
    if(!live||typeof live.format!=='function')return;
    const x=live,c=ctx();
    if(!matches(x.t,c))return;
    const host=document.querySelector('#chat .mes[mesid="'+x.t.id+'"] .mes_text');
    if(!host||!x.delta)return;
    const source=x.t.base+x.delta;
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
    data.pending[x.t.k]={...x.t,delta:x.delta,rawDelta:x.raw,skipped:x.skipped,at:Date.now(),separator:'direct'};
    x.saved=Date.now();persist();
  }
  async function buildContinuePrompt(c,t){
    const es=c.eventSource,ev=(c.eventTypes||c.event_types)?.GENERATE_AFTER_DATA;
    if(!ev||typeof es?.removeListener!=='function')throw Error('missing dry-run data event');
    let messages;
    const capture=(d,dry)=>{if(dry===true&&Array.isArray(d?.prompt))messages=structuredClone(d.prompt);};
    es.on(ev,capture);
    try{await c.generate('continue',{quiet_prompt:continuationPrompt(t.base)},true);}
    finally{es.removeListener(ev,capture);}
    if(!messages?.length)throw Error('no prepared continuation prompt');
    const prepared=prepareTheaters(t.base,messages);
    if(live&&live.t===t)live.theaterPlan=prepared.plan;
    return prepared.messages;
  }
  function floorDraft(host,t,b,d,u){
    let pane=host.querySelector(':scope > .pr-inline');
    if(!pane){
      pane=document.createElement('section');pane.className='pr-inline';
      pane.innerHTML='<div class="pr-inline-title"></div><textarea class="pr-inline-text" rows="7" aria-label="续写预览"></textarea><div class="pr-inline-controls"><select aria-label="拼接方式"><option value="direct">原样紧接</option><option value="newline">另起一段</option></select><button type="button" data-pr="apply">追加到本楼层</button><button type="button" data-pr="discard">丢弃</button><button type="button" data-pr="undo">撤销合并</button></div><small class="pr-inline-hint"></small>';
      host.append(pane);
    }
    const box=pane.querySelector('textarea'),select=pane.querySelector('select'),title=pane.querySelector('.pr-inline-title'),hint=pane.querySelector('.pr-inline-hint');
    const same=matches(d,ctx()),canUndo=matches(u,ctx(),u?.after);
    pane.hidden=!(d||canUndo||launching);
    title.textContent=live?'流式续写中 · 原楼层实时显示':d?'恢复草稿 · 原文未修改':launching?'准备续写…':'最近一次续写已合并';
    box.hidden=!d||!!live;select.hidden=!d||!!live;box.disabled=b;select.disabled=b;
    if(document.activeElement!==box)box.value=d?.delta||'';
    select.value=d?.separator||'direct';
    hint.textContent=live?'新增文字正在原文末尾显示；已过滤重复组件：'+(live.skipped.join('、')||'暂无')+ (storageError?' · 本地备份失败':''):d?(!same?'原楼层已改变，不能合并；可复制新增内容。':'恢复草稿可编辑后合并；若曾过滤组件，原始新增内容仍在本地备份。'):launching?'正在准备流式连接…':'原文备份仍保留，可撤销。';
    const applyBtn=pane.querySelector('[data-pr=apply]'),discardBtn=pane.querySelector('[data-pr=discard]'),undoBtn=pane.querySelector('[data-pr=undo]');
    applyBtn.hidden=discardBtn.hidden=!d||!!live;undoBtn.hidden=!canUndo||!!live;
    applyBtn.disabled=b||!same||!apiReady(ctx())||!d?.delta?.trim();discardBtn.disabled=b;undoBtn.disabled=b||!apiReady(ctx());
    box.oninput=()=>{const draft=data.pending[t.k];if(draft!==d)return;draft.delta=box.value;persist();const other=root?.querySelector('.pr-delta');if(other)other.value=box.value;const otherBtn=root?.querySelector('[data-act=apply]');applyBtn.disabled=!matches(draft)||!draft.delta.trim()||busy();if(otherBtn)otherBtn.disabled=applyBtn.disabled;};
    select.onchange=()=>{const draft=data.pending[t.k];if(draft!==d)return;draft.separator=select.value;persist();render();};
    let stopBtn=pane.querySelector('[data-pr=stop]');if(!stopBtn){stopBtn=document.createElement('button');stopBtn.type='button';stopBtn.dataset.pr='stop';stopBtn.textContent='停止续写';pane.querySelector('.pr-inline-controls').append(stopBtn);}stopBtn.hidden=!live;stopBtn.onclick=()=>live?.controller.abort();
    applyBtn.onclick=apply;undoBtn.onclick=undo;
    discardBtn.onclick=()=>{if(!busy()&&data.pending[t.k]===d&&window.confirm('丢弃尚未合并的续写？不会退回额度。')){delete data.pending[t.k];persist();render();}};
    return pane;
  }
  function floorButton(c,t,b){
    const nodes=document.querySelectorAll('#chat .pr-floor, #chat .pr-inline');
    const host=data.enabled&&t&&document.querySelector(`#chat .mes[mesid="${t.id}"]`);
    for(const el of nodes)if(!host||el.parentElement!==host)el.remove();
    if(!host||!data.enabled)return;
    let el=host.querySelector(':scope > .pr-floor');if(!el){el=document.createElement('button');el.type='button';el.className='pr-floor';host.append(el);}
    const draft=data.pending[t.k];el.textContent=live?'猫猫续写 · 正在吐字':draft?'猫猫续写 · 恢复草稿':'猫猫续写 · 实时续写';el.disabled=b||!apiReady(c)||(!draft&&(data.attempts[attemptKey(t)]?.n||0)>=data.limit);
    const pane=floorDraft(host,t,b,draft,data.undo[t.k]);
    el.onclick=()=>{if(draft){pane.hidden=false;pane.scrollIntoView({block:'nearest'});pane.querySelector('textarea').focus();}else resume();};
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
    if(!window.confirm('发起一次流式续写（'+(n+1)+'/'+data.limit+'）。已完成组件按标签过滤，新增内容自动追加，原文可撤销。继续？'))return;
    if(busy()||!matches(t))return;
    const m=c.chat[t.id];
    if(Array.isArray(m.swipes)&&(!Number.isInteger(t.swipe)||t.swipe<0||t.swipe>=m.swipes.length))return notify('swipe 索引异常，未发起请求。','warning');
    launching=true;cancelled=false;
    const x={t,controller:new AbortController(),raw:'',delta:'',skipped:[],saved:0,conflict:false,locked:false};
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
        x.delta=f.text;x.skipped=f.skipped;
        showLive();stashLive(x);
        if(Date.now()-(x.lastUI||0)>500){x.lastUI=Date.now();render();}
      }
    }catch(e){error=e;console.warn('[PurrResume] stream',e);}
    finally{
      try{
        const f=filterForLive(x,true);
        x.delta=f.text;x.skipped=f.skipped;showLive(true);stashLive(x,true);
        if(!x.conflict&&matches(t)&&x.delta.trim()&&t.base.length+x.delta.length<=350000&&!storageError){
          const after=t.base+x.delta;
          data.undo[t.k]={...t,after,rawDelta:x.raw,skipped:x.skipped,at:Date.now()};persist();
          if(!storageError&&matches(t)){
            writeText(c,t,after);await c.saveChat();
            if(matches(t,ctx(),after)){delete data.pending[t.k];persist();notify(error||x.controller.signal.aborted?'续写中断，已保留收到的新增正文。':'流式续写已追加'+(x.skipped.length?'，已过滤 '+x.skipped.join('、'):'')+'。','success');}
            else notify('存档发生变化，请检查恢复草稿。','warning');
          }
        }else if(x.raw&&!x.delta.trim())notify('本次没有可追加正文（可能全部是重复组件）。原文未修改，可在扩展中查看原始结果。','warning');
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
  function render(){if(!root)return;const {c,k,r}=current(), b=busy(),t=target(c),d=data.pending[k],u=data.undo[k]; const state={streaming:'流式快照 / 上次未结算',manual:'手动停止',suspect:'疑似 600 秒超时',error:'流式异常',incomplete:'指定标签缺失或未闭合',finished:'正常结束'};
    const lines=[live?'正在实时续写 · '+live.delta.length+' 字符':active?'正在记录流式正文':settling?'正在核对生成结果':launching?'续写请求执行中':r?(state[r.state]||r.state):'当前聊天暂无备份'];
    if(r){lines.push(`${r.seconds}s · ${r.raw.length} 字符 · 当前楼层续写 ${t?data.attempts[attemptKey(t)]?.n||0:0}/${data.limit} 次`);if(r.display!==r.raw)lines.push('原始备份与楼层显示可能不同，请先核对。');if(r.missing?.length)lines.push('待检查标签：'+r.missing.join('、'));if(!eligible(c,r)&&!b&&r.state!=='finished')lines.push('旧断点与当前楼层不匹配；可复制备份，独立续写以当前原文为准。');}
    if(d&&!matches(d,c))lines.push('待合并结果与当前楼层不匹配，可复制但不能合并。');if(t&&!r)lines.push(`当前楼层续写 ${data.attempts[attemptKey(t)]?.n||0}/${data.limit} 次`);if(storageError)lines.push('浏览器存储失败，刷新可能丢失备份。');if(active?.oversize)lines.push('正文超过本版单份备份上限，最新部分未保存。');
    root.querySelector('.pr-status').textContent=lines.join('\n');const preview=root.querySelector('.pr-preview');if(document.activeElement!==preview)preview.value=r?.raw||'';
    root.querySelector('[data-act=resume]').disabled=!data.enabled||b||!t||!apiReady(c)||!!d||(data.attempts[t?attemptKey(t):'']?.n||0)>=data.limit;
    const pane=root.querySelector('.pr-draft');pane.hidden=!d||!!live;
    const deltaBox=root.querySelector('.pr-delta');if(document.activeElement!==deltaBox)deltaBox.value=d?.delta||'';deltaBox.disabled=b;root.querySelector('[data-field=separator]').disabled=b;
    root.querySelector('[data-field=separator]').value=d?.separator||'direct';
    root.querySelector('[data-act=apply]').disabled=b||!matches(d,c)||!apiReady(c)||!d?.delta?.trim();
    root.querySelector('[data-act=discard]').disabled=b||!d;root.querySelector('[data-act=raw]').disabled=b||!d?.rawDelta;
    root.querySelector('[data-act=undo]').disabled=b||!matches(u,c,u?.after)||!apiReady(c);
    floorButton(c,t,b);if(live)showLive();
    root.querySelector('[data-act=copy]').disabled=!r;root.querySelector('[data-act=clear]').disabled=!(r||d||u)||b;
  }
  function init(){if(document.getElementById('purrresume'))return;const c=ctx(), events=c.eventTypes||c.event_types, es=c.eventSource;const host=document.querySelector('#extensions_settings2')||document.querySelector('#extensions_settings');if(!host||!events||!es)return;
    root=document.createElement('div');root.id='purrresume';root.className='inline-drawer';root.innerHTML=`<div class="inline-drawer-toggle inline-drawer-header"><b>PurrResume · 猫猫续写</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div><div class="inline-drawer-content"><div class="pr-panel"><div class="pr-head"><span>断点恢复</span><small>v0.3.2</small></div><label class="pr-line"><span>启用断点记录</span><input type="checkbox" data-field="enabled"></label><div class="pr-grid"><label>超时基准 / 秒<input type="number" min="60" max="3600" data-field="timeout"></label><label>判定容差 / 秒<input type="number" min="0" max="120" data-field="tolerance"></label></div><label class="pr-line">每楼层插件续写上限<select data-field="limit"><option value="1">1 次</option><option value="2">2 次</option><option value="3">3 次</option></select></label><label>必需标签（可选，逗号分隔，不带尖括号）<input type="text" data-field="tags" placeholder="UpdateVariable, StatusBlock"></label><label>额外去重标签（仅原文已有闭合标签）<input type="text" data-field="dedupeTags" placeholder="details, StatusBlock"></label><label>允许重复的标签（例：每段均有的小剧场）<input type="text" data-field="repeatTags" placeholder="theater"></label><div class="pr-status" role="status"></div><textarea class="pr-preview" readonly rows="5" placeholder="原始流式正文备份"></textarea><div class="pr-actions"><button type="button" data-act="resume">实时流式续写（1 次请求）</button><button type="button" data-act="copy">复制备份</button><button type="button" data-act="clear">清除本聊天备份</button></div><div class="pr-draft" hidden><b>待合并的新增内容（可编辑）</b><textarea class="pr-delta" rows="8" placeholder="仅新增后缀"></textarea><label>拼接方式<select data-field="separator"><option value="direct">原样紧接（适合断句、未闭合标签）</option><option value="newline">另起一段</option></select></label><div class="pr-actions"><button type="button" data-act="apply">追加到原楼层</button><button type="button" data-act="discard">丢弃续写</button><button type="button" data-act="raw">查看未过滤结果</button></div></div><button type="button" data-act="undo">撤销最近一次合并</button><small>原文保护模式：聊天补全流式续写，自动追加，异常时保存草稿。仅支持单人聊天；不自动执行或回滚 MVU。</small></div></div>`;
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
  if(window.jQuery)window.jQuery(init);else if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
