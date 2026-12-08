// 只读+操作的本地看板（无构建、无依赖）。操作按钮调用同一套 HTTP API，
// 演示脚本走 API；人工操作员也可在浏览器里实办换口/改档并查看两类班报。
export function dashboardHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>陶瓷窑监测 · 换口/量程/班报接续</title>
<style>
  :root { --bg:#0f1420; --panel:#171e2e; --line:#2a3550; --fg:#e6ecf8; --dim:#93a0bd; --ok:#4cc38a; --warn:#f0b429; --bad:#ef6a6a; --accent:#6aa6ff; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.55 -apple-system,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--fg); }
  header { padding:14px 20px; border-bottom:1px solid var(--line); display:flex; flex-wrap:wrap; gap:10px; align-items:center; }
  header h1 { font-size:17px; margin:0 12px 0 0; }
  .pill { background:var(--panel); border:1px solid var(--line); border-radius:999px; padding:3px 12px; font-size:12px; color:var(--dim); }
  .pill b { color:var(--fg); }
  main { padding:16px 20px; display:grid; grid-template-columns: 340px 1fr; gap:16px; }
  @media (max-width:1100px){ main { grid-template-columns:1fr; } }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:14px 16px; margin-bottom:16px; }
  .card h2 { font-size:14px; margin:0 0 10px; color:var(--accent); letter-spacing:.5px; }
  button { background:#223052; color:var(--fg); border:1px solid #3a4d7d; border-radius:8px; padding:7px 12px; margin:3px 4px 3px 0; cursor:pointer; font-size:13px; }
  button:hover { border-color:var(--accent); }
  button.primary { background:#274a86; border-color:#4d7bd0; }
  input { background:#0e1424; border:1px solid var(--line); color:var(--fg); border-radius:8px; padding:6px 8px; width:80px; }
  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  td,th { text-align:left; padding:4px 6px; border-bottom:1px solid #202a42; vertical-align:top; }
  th { color:var(--dim); font-weight:600; }
  .ok { color:var(--ok); } .warn { color:var(--warn); } .bad { color:var(--bad); } .dim { color:var(--dim); }
  .tag { display:inline-block; border-radius:6px; padding:1px 7px; font-size:11.5px; border:1px solid var(--line); margin:1px 2px; }
  .tag.fine { color:var(--ok); border-color:#2f6b4f; } .tag.coarse { color:var(--warn); border-color:#7a5d1e; }
  .tag.mix { color:#d9a7ff; border-color:#5b3a7a; } .tag.clip { color:var(--bad); border-color:#7a3333; }
  .tag.direct { color:var(--ok); border-color:#2f6b4f; } .tag.cross { color:var(--accent); border-color:#33507e; }
  .tag.bypass { color:#7fe0d4; border-color:#2f6b63; } .tag.none { color:var(--dim); }
  pre { white-space:pre-wrap; word-break:break-all; background:#0e1424; border:1px solid var(--line); border-radius:8px; padding:8px; font-size:11.5px; max-height:260px; overflow:auto; }
  .req { border:1px solid var(--line); border-radius:10px; padding:10px 12px; margin-bottom:12px; }
  .req h3 { margin:0 0 6px; font-size:14px; }
  .row { display:flex; flex-wrap:wrap; gap:6px; align-items:center; }
  #log { font-size:12px; color:var(--dim); max-height:150px; overflow:auto; }
  .muted-small { font-size:11.5px; }
</style>
</head>
<body>
<header>
  <h1>陶瓷窑监测 · 合成台架服务</h1>
  <span class="pill">逻辑时刻 <b id="now">–</b></span>
  <span class="pill">设备 <b id="devs">–</b></span>
  <span class="pill">观测 <b id="obsCount">–</b></span>
  <span class="pill" id="healthPill">连接中…</span>
</header>
<main>
  <section>
    <div class="card">
      <h2>操作员控制台</h2>
      <div class="row">
        <button class="primary" onclick="act('/api/session/start',{startAt:100})">① 开始跟踪段(t=100)</button>
      </div>
      <div class="row">
        <input id="to" value="126"> <button onclick="advanceTo()">推进到该时刻</button>
      </div>
      <div class="row">
        <button onclick="act('/api/operator/switch',{at:curT(),target:2,dispatch:16})">② 换口→备用口2</button>
      </div>
      <div class="row">
        <button onclick="act('/api/operator/set-range',{at:curT(),mode:'high'})">③ 旧盒改高档</button>
        <button onclick="act('/api/operator/set-range',{at:curT(),mode:'low'})">旧盒回低档</button>
      </div>
      <div class="row">
        <button onclick="bypass()">旁路回件(覆盖峰值子段)</button>
      </div>
      <div class="row">
        <button onclick="refresh()">刷新视图</button>
      </div>
      <div id="log"></div>
    </div>
    <div class="card">
      <h2>阀与气路</h2>
      <div id="episodes" class="muted-small">–</div>
      <h2 style="margin-top:12px">设备最新寄存器</h2>
      <table id="latest"><tbody></tbody></table>
    </div>
  </section>
  <section>
    <div class="card">
      <h2>接收请求（同一请求可在不同时间重复查看）</h2>
      <div id="requests">加载中…</div>
    </div>
    <div class="card">
      <h2>服务状态 JSON</h2>
      <pre id="stateJson">–</pre>
    </div>
  </section>
</main>
<script>
var lastState = null;
function curT(){ return lastState && lastState.session ? lastState.session.now : 100; }
function logLine(msg){ var el=document.getElementById('log'); var d=document.createElement('div'); d.textContent='['+curT()+'] '+msg; el.prepend(d); }
async function api(path, body){
  var opt = body ? {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)} : {};
  var r = await fetch(path, opt);
  var j = await r.json().catch(function(){return {};});
  if(!r.ok){ logLine('错误 '+path+': '+(j.error||r.status)); throw new Error(j.error||r.status); }
  return j;
}
async function act(path, body){ try{ var j=await api(path,body||{}); logLine('已办理 '+path); await refresh(); }catch(e){} }
async function advanceTo(){ var to=Number(document.getElementById('to').value); try{ await api('/api/sim/advance',{to:to}); logLine('推进到 t='+to); await refresh(); }catch(e){} }
async function bypass(){
  var t = curT();
  try{
    await api('/api/bypass/dispatch',{id:'B-ui',at:t-30,coverSource:[141,150]});
    await api('/api/bypass/observe',{id:'B-ui',at:t,lo:98,hi:130,tag:21,errorNo:2});
    logLine('旁路回件已入栈'); await refresh();
  }catch(e){}
}
function fmtIv(iv){ if(iv==null) return '–'; if(Array.isArray(iv)) return '['+(iv[0]==null?'−∞':iv[0])+', '+(iv[1]==null?'+∞':iv[1])+']'; return '['+(iv.lo==null?'−∞':iv.lo)+', '+(iv.hi==null?'+∞':iv.hi)+']'; }
function gradeTag(g){ var cls = g==='fine'?'fine':(g==='coarse'?'coarse':(g==='switch-mix'?'mix':(g==='clipped-lower'?'clip':'none'))); return '<span class="tag '+cls+'">'+g+'</span>'; }
function certTag(c){ var map={'direct-two-sided':'direct','cross-two-sided':'cross','lower-only':'clip','bypass-independent':'bypass','reference':'bypass','unlocated-interval':'none','incoming-two-sided':'direct','none':'none'}; return '<span class="tag '+(map[c]||'none')+'">'+c+'</span>'; }
function renderTrend(v){
  var m=v.metrics, c=v.compliance;
  var html = '<div class="row"><b>窗口 ['+v.window[0]+','+v.window[1]+']</b> '
    + '<span class="tag '+(c.ok?'fine':'clip')+'">'+(c.ok?'合规':'待处理')+'</span></div>'
    + '<table><tr><th>指标</th><th>值</th></tr>'
    + '<tr><td>低通道量子 / 要求</td><td>'+m.lowChannelQuantum+' / '+v.requirement.needsLowQuantum+' '+(m.quantumMet?'<span class="ok">✓</span>':'<span class="bad">✗</span>')+'</td></tr>'
    + '<tr><td>窗口内 fine 量子</td><td>'+(m.quantumAssuredWindow==null?'无（换口隔离/截顶）':m.quantumAssuredWindow)+'</td></tr>'
    + '<tr><td>粗档时长 / 同意额度</td><td>'+m.coarseSeconds+'s / '+v.requirement.coarseAllowanceSeconds+'s '+(m.coarseMet?'<span class="ok">✓</span>':'<span class="bad">✗</span>')+'</td></tr>'
    + '<tr><td>细段/混入支撑/换口段/截顶</td><td>'+m.fineSeconds+'s / '+m.switchMixSeconds+'s / '+m.switchEpisodeSeconds+'s / '+m.clippedPoints+' 点</td></tr>'
    + '<tr><td>覆盖率</td><td>'+Math.round(m.coverageRatio*100)+'% ('+m.coverageSeconds+'/'+m.windowSeconds+'s)</td></tr></table>'
    + '<div class="row" style="margin-top:6px">';
  (v.resolutionProfile||[]).slice(-18).forEach(function(s){ html += '<span title="t='+s.t+' port='+s.port+' q='+s.quantum+' '+fmtIv(s.interval)+'">'+gradeTag(s.grade)+'@'+s.t+'</span>'; });
  html += '</div>';
  if(v.missing && v.missing.length){ html += '<div class="muted-small" style="margin-top:6px">还不能取得：'+v.missing.map(function(x){return x.type+(x.interval?(' '+fmtIv(x.interval)):'');}).join('；')+'</div>'; }
  return html;
}
function renderPeak(v){
  var ec=v.expectedCheck;
  var html = '<div class="row"><b>窗口 ['+v.window[0]+','+v.window[1]+'] asOf='+v.asOf+'</b> '
    + (ec ? '<span class="tag '+(ec.overlaps?'direct':'clip')+'">预期 '+fmtIv(ec.expectedRange)+' vs 双侧核心 '+fmtIv(v.boundedCoreEnvelope)+' / 直接 '+fmtIv(v.directConfirmedEnvelope)+' '+(ec.overlaps?'相交':'不相交')+'</span>' : '')
    + (v.deliveryEligibility==='accepts-lower-bound-pieces-while-upper-pending'?'<span class="tag clip">可收下界来件</span>':'')
    + '</div>'
    + '<table><tr><th>包络</th><th>区间</th></tr>'
    + '<tr><td>核心(含下界件)</td><td>'+fmtIv(v.coreEnvelope)+'</td></tr>'
    + '<tr><td>双侧(含交叉)</td><td>'+fmtIv(v.boundedCoreEnvelope)+'</td></tr>'
    + '<tr><td>直接/旁路确认</td><td>'+fmtIv(v.directConfirmedEnvelope)+'</td></tr></table>'
    + '<table><tr><th>认证分级</th><th>点数</th></tr>';
  Object.keys(v.certificationCounts||{}).forEach(function(k){ html += '<tr><td>'+certTag(k)+'</td><td>'+v.certificationCounts[k]+'</td></tr>'; });
  html += '</table>';
  var confs=(v.confirmations&&v.confirmations.bypassConfirmations)||[];
  if(confs.length){ html += '<div class="muted-small" style="margin-top:4px">旁路独立确认（源时间轴）：'+confs.map(function(b){return 't报='+b.reportT+' 源['+Math.round(b.sourceWindow.lo)+','+Math.round(b.sourceWindow.hi)+'] 浓度'+fmtIv(b.interval);}).join('；')+'</div>'; }
  if(v.pendingWindows && v.pendingWindows.length){ html += '<div class="muted-small bad" style="margin-top:4px">上界待核窗口：'+v.pendingWindows.map(function(w){return '['+Math.round(w.interval.lo)+','+Math.round(w.interval.hi)+']';}).join(' ')+'</div>'; }
  if(v.missing && v.missing.length){ html += '<div class="muted-small" style="margin-top:4px">缺口/能力限制：<br>'+v.missing.map(function(x){return '• '+x.type+'：'+(x.reason||'');}).join('<br>')+'</div>'; }
  return html;
}
function renderContinuation(v){
  return '<table><tr><th>最低覆盖</th><th>证据跨度</th><th>支撑覆盖</th><th>结论</th></tr><tr>'
    + '<td>'+v.minimumCoverage+'s</td><td>'+v.evidenceSpan+'s ('+v.earliest+'→'+v.latest+')</td><td>'+v.coverageSeconds+'s</td>'
    + '<td class="'+(v.met?'ok':'bad')+'">'+(v.met?'满足接续':'不足')+'</td></tr></table>'
    + '<div class="muted-small">去重 relay 副本 '+v.relayCopies+'；交付 '+v.deliveries.length+' 笔</div>';
}
async function refresh(){
  try{
    var st = await api('/api/state'); lastState = st;
    document.getElementById('now').textContent = st.session ? st.session.now : '未开始';
    document.getElementById('devs').textContent = (st.connectedDevices||[]).join(',') || '无（交班只读模式）';
    document.getElementById('obsCount').textContent = st.counts.observations;
    document.getElementById('healthPill').innerHTML = '<span class="ok">服务正常</span>';
    document.getElementById('stateJson').textContent = JSON.stringify(st, null, 2).slice(0, 6000);
    var epHtml = (st.episodes||[]).map(function(e){ return '换口 '+e.id+'：'+e.commandAt+'→'+(e.arrivedAt??'未到位')+' 目标口'+e.target+' 泵常开='+e.pumpAlwaysOpen; }).join('<br>') || '暂无换口段';
    document.getElementById('episodes').innerHTML = epHtml;
    var rows = Object.keys(st.latestByDevice||{}).map(function(name){ var l=st.latestByDevice[name]; return '<tr><td>'+name+'</td><td>t='+l.t+' b'+l.boot+'/s'+l.seq+'</td><td>'+JSON.stringify(l.values)+'</td></tr>'; }).join('');
    document.querySelector('#latest tbody').innerHTML = rows || '<tr><td colspan=3 class=dim>–</td></tr>';
    var reqs = await api('/api/requests');
    var box = document.getElementById('requests');
    if(!reqs.requests.length){ box.innerHTML = '<span class=dim>尚无接收请求（演示脚本会创建 T-LIVE / P-LIVE）</span>'; return; }
    var html = '';
    for(var i=0;i<reqs.requests.length;i++){
      var r = reqs.requests[i];
      var v = await api('/api/requests/'+encodeURIComponent(r.id));
      var body = v.kind==='trend'?renderTrend(v):(v.kind==='peak'?renderPeak(v):renderContinuation(v));
      html += '<div class="req"><h3>'+r.id+' <span class="tag">'+r.kind+'</span> <span class="tag">'+r.status+'</span> <span class="dim muted-small">轮询 '+r.polls+' · 冻结版本 '+r.versions+'</span></h3>'+body+'</div>';
    }
    box.innerHTML = html;
  }catch(e){ document.getElementById('healthPill').innerHTML = '<span class=bad>服务不可达</span>'; }
}
refresh();
setInterval(refresh, 4000);
</script>
</body>
</html>`
}
