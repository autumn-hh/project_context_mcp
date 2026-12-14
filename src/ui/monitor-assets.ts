import { MONITOR_TREND_CSS, MONITOR_TREND_JS } from "./monitor-trend.js";

export const MONITOR_HTML = String.raw`
<section id="monitor-view" aria-label="MCP 监测" hidden>
  <div class="mon-wrap">
    <header class="mon-heading">
      <div class="mon-title">
        <h1 class="sr-only">MCP 监测</h1><span id="mon-status" role="status"></span>
      </div>
      <div class="mon-controls">
        <select id="mon-project" aria-label="监测项目"><option value="">全部项目</option></select>
        <select id="mon-hours" aria-label="监测范围"><option value="1">最近 1 小时</option><option value="24" selected>最近 24 小时</option><option value="168">最近 7 天</option></select>
        <label><input type="checkbox" id="mon-auto" checked>每 15 秒刷新</label>
        <button type="button" class="secondary-button" id="mon-refresh">立即刷新</button>
        <button id="mon-full" type="button" aria-pressed="false">全屏</button>
      </div>
    </header>
    <div class="mon-body">
      <div id="mon-message" role="alert" hidden></div>
      <div id="mon-content" hidden>
        <div id="mon-metrics"></div>
        <div id="mon-session" hidden></div>
        <div class="mon-middle">
          <section class="mon-panel">
            <div class="mon-heading"><h2>调用趋势</h2><span id="mon-peak"></span><span class="mon-key">调用总量</span><span class="mon-key mon-error">失败</span></div>
            <div id="mon-chart" aria-label="分时调用统计"></div>
          </section>
          <section class="mon-panel">
            <div class="mon-heading"><h2>检索与组装</h2><span id="mon-volume"></span></div>
            <div id="mon-quality"></div>
          </section>
        </div>
        <div class="mon-bottom">
          <section class="mon-panel">
            <div class="mon-heading"><h2>工具排行</h2><select id="mon-sort" aria-label="排行依据"><option value="calls">调用最多</option><option value="p95">P95 最慢</option><option value="failed">失败最多</option></select></div>
            <div id="mon-tools" class="mon-table" tabindex="0" role="region" aria-label="各工具表现"></div>
          </section>
          <section class="mon-panel">
            <div class="mon-heading"><h2>最近调用</h2><span id="mon-count"></span><select id="mon-filter" aria-label="筛选最近调用"><option value="all">全部记录</option><option value="failed">失败</option><option value="truncated">截断</option><option value="same">同结果复查</option><option value="empty">空结果</option></select></div>
            <div id="mon-recent" class="mon-table" tabindex="0" role="region" aria-label="最近调用明细"></div>
          </section>
        </div>
        <div class="mon-tips" id="mon-tips" hidden><strong>重点关注</strong><ul id="mon-advice"></ul></div>
      </div>
      <details><summary>统计口径与数据范围</summary>本机保留近 7 天最多 10,000 条调用。5 分钟内同项目、同工具、同参数再次检索计为复查。同结果复查率以全部检索为分母，可能包含必要复查。精简首查完整率只统计有明细的首次请求，无截断且未额外缩短预览计为完整，不能据此判断检索是否正确。截断后复查只统计已观察满 5 分钟的截断首查，复查须同参且成功。空结果指成功检索返回 0 条文件或命中，仍可能有其他证据。平均 Token 仅统计有用量的成功上下文，预算利用率按配对样本的组装总量除以分配总量。估算不代表模型账单或任务成功率。</details>
    </div>
  </div>
</section>`;

export const MONITOR_CSS = String.raw`
.app-header .view-tabs { min-width: 0; overflow-x: auto; justify-content: safe center; scrollbar-width: thin; }
.app-header .view-tabs .tab { flex: 0 0 auto; }
@media (min-width: 981px) and (max-width: 1120px) { .app-header .view-tabs .tab { padding-inline: 7px; } }
#monitor-view {
  --space:16px; height:100%; overflow:auto; color:var(--text);
  background:var(--bg); --highlight:color-mix(in srgb,var(--accent) 10%,transparent);
  font-size:13px; font-variant-numeric:tabular-nums; scrollbar-color:var(--line-strong) transparent;
}
#monitor-view:fullscreen { width:100vw; height:100dvh; }
#monitor-view.mon-expanded { position:fixed; inset:0; z-index:1000; }
.mon-body { max-width:1524px; margin-inline:auto; padding:0 22px 16px; }
.mon-wrap > header { min-height:52px; padding:7px 22px; background:var(--surface); border-bottom:1px solid var(--line); }
.mon-wrap .mon-title { flex-wrap:wrap; }
#monitor-view:not(:fullscreen):not(.mon-expanded) { background:var(--surface); }
#monitor-view:not(:fullscreen):not(.mon-expanded) #mon-metrics { background:var(--surface-muted); }
#monitor-view:not(:fullscreen):not(.mon-expanded) .mon-controls { gap:8px; }
#monitor-view:not(:fullscreen):not(.mon-expanded) .mon-controls :is(button,select) { height:36px; border-radius:8px; }
#monitor-view:not(:fullscreen):not(.mon-expanded) .mon-controls button { font-size:12px; font-weight:650; }
#monitor-view:not(:fullscreen):not(.mon-expanded) .mon-controls label { font-size:12px; }
#monitor-view:not(:fullscreen):not(.mon-expanded) .mon-table { font-size:12px; }
#monitor-view:not(:fullscreen):not(.mon-expanded) #mon-chart { height:clamp(175px,23vh,270px); }
#monitor-view:not(:fullscreen):not(.mon-expanded) #mon-quality { min-height:clamp(175px,23vh,270px); }
#monitor-view:is(:fullscreen,.mon-expanded) { font-size:clamp(13px,.85vw,20px); --space:clamp(12px,1.6vh,22px); }
#monitor-view:is(:fullscreen,.mon-expanded) .mon-body { max-width:none; }
#monitor-view:is(:fullscreen,.mon-expanded) .mon-metric strong { font-size:clamp(24px,2vw,50px); }
.mon-heading,.mon-controls,.mon-title,.mon-controls label,.mon-tips,#mon-advice { display:flex; align-items:center; gap:.85em; min-width:0; }
.mon-heading,.mon-controls { flex-wrap:wrap; color:var(--muted); }
.mon-heading { justify-content:space-between; }
.mon-wrap h2 { margin:0 auto 0 0; line-height:1.3; color:var(--text); font-size:1.16em; font-weight:650; }
#mon-status { font-size:.94em; }
#monitor-view :is(button,select) { width:auto; height:2.65em; padding:0 .85em; border:1px solid var(--line-strong); background:var(--surface); color:var(--text); border-radius:7px; font-size:1em; cursor:pointer; max-width:min(100%,19em); text-overflow:ellipsis; }
#monitor-view #mon-full { background:var(--accent); border-color:var(--accent); color:#fff; font-weight:700; }
#monitor-view :is(button,select):hover { border-color:var(--accent); box-shadow:0 0 0 2px var(--highlight); }
#monitor-view :focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
.mon-controls label { color:var(--muted); font-size:1em; gap:.45em; cursor:pointer; }
.mon-controls input { width:1.15em; height:1.15em; margin:0; accent-color:var(--accent); }
#mon-content,#mon-metrics,.mon-middle,.mon-bottom { display:grid; gap:var(--space); grid-template-columns:minmax(0,1fr); }
#mon-content,#mon-message { margin:var(--space) 0; }
#mon-metrics { grid-template-columns:repeat(5,minmax(0,1fr)); }
#mon-session:not([hidden]) { display:flex; align-items:baseline; flex-wrap:wrap; gap:.35em 1.25em; min-width:0; overflow-wrap:anywhere; font-variant-numeric:tabular-nums; }
#mon-session strong { color:var(--accent); }
.mon-middle { grid-template-columns:minmax(0,2.15fr) minmax(350px,1fr); }
.mon-bottom { grid-template-columns:minmax(0,4fr) minmax(0,6fr); }
.mon-panel,#mon-message,.mon-tips { min-width:0; padding:var(--space) 1.2em; border-radius:12px; border:1px solid var(--line); background:var(--surface); overflow-wrap:anywhere; }
#mon-metrics { gap:0; border:1px solid var(--line); border-radius:12px; background:var(--surface); padding:.45em 0; }
.mon-metric { min-width:0; padding:.55em 1.35em; color:var(--muted); overflow-wrap:anywhere; }
.mon-metric + .mon-metric { border-left:1px solid var(--line); }
.mon-metric strong { display:block; color:var(--text); font-size:24px; line-height:1.25; margin:.14em 0; letter-spacing:-.04em; }
.mon-metric small,.mon-wrap details { color:var(--muted); font-size:.92em; }
.mon-spark { display:flex; gap:2px; align-items:end; height:clamp(20px,2.8vh,42px); margin-top:.75em; }
.mon-spark i { flex:1; min-width:0; border-radius:2px; background:var(--accent); opacity:.64; }
.mon-spark i:hover { opacity:1; }
.mon-wrap summary { cursor:pointer; width:fit-content; }
.mon-key { color:var(--accent); }
.mon-key:before { content:""; display:inline-block; width:.65em; height:.65em; border-radius:50%; background:currentColor; margin-right:.45em; }
.mon-error { color:var(--danger); }
#mon-chart { position:relative; height:clamp(180px,26vh,480px); margin-top:.7em; }
#mon-quality { display:grid; align-content:space-evenly; min-height:clamp(180px,26vh,480px); margin-top:.7em; font-variant-numeric:tabular-nums; }
.mon-stat { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:.28em .7em; align-items:baseline; padding:.35em 0; }
.mon-stat span { color:var(--muted); }
.mon-stat i { grid-column:1/-1; height:4px; border-radius:4px; background:linear-gradient(to right,var(--accent) var(--share),var(--line) var(--share)); }
#monitor-view #mon-filter { height:2.25em; font-size:.94em; }
.mon-metric small { display:block; min-height:2.7em; }
#monitor-view .mon-tips[hidden] { display:none; }
.mon-bottom .mon-heading { min-height:2.35em; }
#monitor-view #mon-sort { height:2.25em; font-size:.94em; }
.mon-table { overflow:auto; height:clamp(160px,calc(50vh - 230px),420px); margin-top:.55em; scrollbar-width:thin; }
#monitor-view:is(:fullscreen,.mon-expanded) .mon-table { height:clamp(160px,calc(41vh - 195px),700px); }
.mon-table table { width:100%; border-collapse:collapse; text-align:right; font-size:1em; }
.mon-table th,.mon-table td { padding:.62em .55em; white-space:nowrap; border-bottom:1px solid var(--line); }
.mon-table th { position:sticky; top:0; background:var(--surface-muted); color:var(--muted); z-index:1; font-weight:500; }
.mon-table tr:hover { background:var(--highlight); }
.mon-table :is(th,td):first-child,#mon-recent :is(th,td):nth-child(-n+3) { text-align:left; }
#mon-tools td:first-child,#mon-recent td:nth-child(2) { white-space:normal; overflow-wrap:anywhere; min-width:8em; max-width:16em; }
#mon-tools td:first-child { position:relative; }
#mon-tools td:first-child:after { content:""; position:absolute; bottom:0; left:0; width:var(--bar); height:2px; background:var(--accent); opacity:.55; }
#mon-recent td:nth-child(4):before { content:""; display:inline-block; width:.48em; height:.48em; margin-right:.4em; border-radius:50%; background:currentColor; }
#mon-recent td:nth-child(4):not(.mon-error) { color:var(--accent); }
.mon-tips { background:transparent; border:0; padding:.2em 0; align-items:baseline; }
.mon-tips strong { color:var(--accent); flex:none; }
#mon-advice { flex-wrap:wrap; margin:0; padding:0; list-style:none; color:var(--text); gap:.4em 1.5em; }
@media(max-width:1100px) { .mon-bottom { grid-template-columns:minmax(0,1fr); } .mon-table { height:220px; } }
@media(max-width:880px) { #mon-metrics { grid-template-columns:repeat(2,minmax(0,1fr)); } .mon-metric:nth-child(odd) { border-left:none; } .mon-metric:nth-child(n+3) { border-top:1px solid var(--line); } .mon-metric:last-child { grid-column:1/-1; } .mon-middle { grid-template-columns:minmax(0,1fr); } }
@media(max-width:490px) { .mon-metric { padding:.7em; } .mon-panel { padding:10px; } #mon-peak { display:none; } }
${MONITOR_TREND_CSS}
`;

export const MONITOR_JS = String.raw`
  ${MONITOR_TREND_JS}
  var monitorTools = [];
  var monitorRecent = [];
  var monitorTimer, monitorRequest, monitorFilter;
  function mon(id) { return document.getElementById("mon-" + id); }
  function bindMonitor() {
    var panel = document.getElementById("monitor-view"), full = mon("full");
    function syncFull() {
      var active = document.fullscreenElement === panel || panel.classList.contains("mon-expanded");
      full.textContent = active ? "退出全屏" : "全屏";
      full.setAttribute("aria-pressed", String(active));
    }
    full.onclick = async function () {
      try {
        if (document.fullscreenElement === panel) await document.exitFullscreen();
        else if (panel.classList.contains("mon-expanded")) panel.classList.remove("mon-expanded");
        else await panel.requestFullscreen();
      } catch {
        if (!document.fullscreenElement) panel.classList.add("mon-expanded");
      }
      panel.scrollTop = 0;
      syncFull();
    };
    document.addEventListener("fullscreenchange", syncFull);
    document.addEventListener("keydown", function (event) {
      if (event.key !== "Escape") return;
      if (document.fullscreenElement === panel) {
        document.exitFullscreen().catch(syncFull);
      } else if (panel.classList.contains("mon-expanded")) {
        panel.classList.remove("mon-expanded");
        syncFull();
      }
    });
    mon("sort").onchange = renderToolRanking;
    mon("filter").onchange = renderRecent;
    mon("project").onchange = mon("hours").onchange = mon("refresh").onclick = refreshMonitor;
    mon("auto").onchange = function () {
      clearTimeout(monitorTimer);
      if (this.checked) refreshMonitor();
    };
    document.addEventListener("visibilitychange", function () {
      if (mon("auto").checked) refreshMonitor();
    });
  }
  function updateMonitorProjects() {
    var select = mon("project"), current = select.value;
    select.replaceChildren();
    addOption(select, "", "全部项目");
    state.projects.forEach(function (project) {
      addOption(select, project.id, project.name + (project.archivedAt ? "（已归档）" : ""));
      if (project.id === current) select.value = current;
    });
    if (current !== select.value) refreshMonitor();
    mon("recent").querySelectorAll("td[data-project-id]").forEach(function (cell) {
      var project = projectById(cell.dataset.projectId);
      cell.textContent = project ? project.name : cell.dataset.projectId;
    });
  }
  async function refreshMonitor() {
    clearTimeout(monitorTimer);
    if (monitorRequest) monitorRequest.abort();
    if (document.hidden || document.getElementById("monitor-view").hidden) return;
    var request = monitorRequest = new AbortController();
    var params = new URLSearchParams({ hours: mon("hours").value });
    if (mon("project").value) params.set("projectId", mon("project").value);
    if (monitorFilter !== params.toString()) {
      monitorFilter = params.toString();
      mon("content").hidden = mon("message").hidden = true;
      mon("status").textContent = "正在加载调用记录…";
    }
    try {
      var data = await fetchJson("/api/monitor?" + params, { signal: request.signal });
      if (request.signal.aborted) return;
      mon("status").textContent = "更新于 " + formatDate(data.now) + (data.enabled ? "" : " · 工作台进程的采集配置已关闭");
      mon("content").hidden = !data.summary.calls;
      mon("message").hidden = !!data.summary.calls;
      if (data.summary.calls) renderMonitor(data);
      else mon("message").textContent = "当前范围暂无记录。请确认新版 MCP 服务启用了采集并与工作台使用同一存储目录，调用工具后再刷新。";
    } catch (error) {
      if (request.signal.aborted) return;
      mon("message").hidden = false;
      mon("message").replaceChildren(errorState(error.message, error.httpStatus));
      if (mon("content").hidden) mon("status").textContent = "读取失败";
    } finally {
      if (!request.signal.aborted && mon("auto").checked) monitorTimer = setTimeout(refreshMonitor, 15000);
    }
  }
  function renderSession(sample) {
    var host = mon("session");
    host.hidden = !sample;
    host.replaceChildren();
    if (!sample) return;
    var project = projectById(sample.projectId);
    var source = sample.source === "codex" ? "Codex" : "客户端";
    var ratio = (100 * sample.remainingTokens / sample.windowTokens).toFixed(1);
    var fmt = function (n) { return n == null ? "—" : n.toLocaleString(); };
    host.append(
      element("strong", "", (Date.now() - sample.sampledAt > 120000 ? "历史采样" : "最近精简组装") + " · 预计剩余 " + ratio + "%"),
      element("span", "", "窗口 " + fmt(sample.windowTokens) + " · 已用 " + fmt(sample.usedTokens) + " · 剩余 " + fmt(sample.remainingTokens)),
      element("span", "", "上限 " + fmt(sample.originalLimit) + " → " + fmt(sample.adjustedLimit) + " · 分配 " + fmt(sample.requestedTokens) + " · 组装约 " + fmt(sample.tokens) + " Token"),
      element("small", "", (project ? project.name : sample.projectId || "全局") + " · " + source + " 采样于 " + formatDate(sample.sampledAt) +
        (sample.compactions == null ? "" : " · 近期观测到压缩 " + sample.compactions + " 次"))
    );
  }
  function renderMonitor(data) {
    var s = data.summary;
    renderSession(data.session);
    function rate(count, total) { return total ? (count * 100 / total).toFixed(1) + "%" : "—"; }
    function metric(label, value, detail, measure, unit, limit) {
      var card = element("div", "mon-metric");
      var spark = element("div", "mon-spark");
      var values = data.trend.map(measure);
      var max = limit || Math.max(1, ...values.filter(Number.isFinite));
      spark.setAttribute("role", "img");
      spark.setAttribute("aria-label", label + "分时趋势，空白表示无样本");
      values.forEach(function (v, i) {
        var bar = element("i");
        bar.style.height = v == null ? "0" : "max(2px," + (100 * v / max) + "%)";
        bar.title = formatDate(data.trend[i].at) + " · " + (v == null ? "无样本" : v.toLocaleString(undefined, {maximumFractionDigits:1}) + unit);
        spark.append(bar);
      });
      card.append(element("span", "", label), element("strong", "", value), element("small", "", detail), spark);
      return card;
    }
    var q = data.quality || {}, e = data.efficiency || {};
    function ratio(n,d) { return d ? 100*n/d : null; }
    function fraction(n,d) { return d ? n + " / " + d : "暂无样本"; }
    mon("metrics").replaceChildren(
      metric("调用成功率", rate(s.calls-s.failed,s.calls), s.calls.toLocaleString() + " 次调用 · 失败 " + s.failed, b => ratio(b.calls-b.failed,b.calls), "%", 100),
      metric("P95 耗时", s.p95 + " ms", "中位数 " + s.p50 + " ms", b => b.calls ? b.p95 : null, " ms"),
      metric("精简首查完整率", rate(q.complete,q.first), fraction(q.complete,q.first) + (q.first ? " 次完整" : ""), b => ratio(b.complete,b.first), "%", 100),
      metric("同结果复查率", rate(s.same || 0,s.queries), fraction(s.same || 0,s.queries) + (s.queries ? " 次检索" : ""), b => ratio(b.same || 0,b.queries), "%", 100),
      metric("平均上下文 Token", e.tokenSamples ? Math.round(s.tokens/e.tokenSamples).toLocaleString() : "—", e.tokenSamples ? e.tokenSamples + " 次 · 合计约 " + s.tokens.toLocaleString() : "暂无用量样本", b => b.tokenSamples ? b.tokens/b.tokenSamples : null, " Token")
    );
    var peak = Math.max(...data.trend.map(function (b) { return b.calls; }));
    mon("peak").textContent = "单段峰值 " + peak + " 次";
    drawMonitorTrend(mon("chart"), data.trend);
    mon("volume").textContent = s.queries + " 次检索 · 空结果 " + s.empty;
    function stat(label,n,d,detail) {
      var row = element("div","mon-stat");
      row.append(element("span","",label + " · " + (detail || fraction(n,d))), element("b","",rate(n,d)));
      if (d) {
        var bar = element("i");
        bar.style.setProperty("--share", Math.min(100,ratio(n,d)) + "%");
        row.append(bar);
      }
      return row;
    }
    mon("quality").replaceChildren(
      stat("上下文截断",e.cuts,e.cutSamples),
      stat("截断后复查",q.rechecked,q.observedTruncated),
      stat("预算利用率",e.budgetUsed,e.budgetTotal,e.budgetSamples ? e.budgetSamples + " 次采样" : "暂无样本"),
      stat("同参复查",s.repeats,s.queries)
    );
    var tips = monitorTips(s,q,data.tools,data.diagnostics);
    mon("advice").replaceChildren(...tips.map(function (tip) { return element("li", "", tip); }));
    mon("tips").hidden = !tips.length;
    monitorTools = data.tools;
    renderToolRanking();
    monitorRecent = data.recent;
    renderRecent();
  }
  function budgetName(source) {
    return ({manual:"手动", automatic:"自动", history:"历史调整", session:"窗口调整", default:"默认"})[source];
  }
  function phaseName(phase) {
    var names = {app:"初始化",open:"打开项目",session:"窗口采样",ready:"索引准备",semantic:"语义检索",
      search:"检索",memory:"记忆",relations:"关系",history:"历史记录",pack:"组装"};
    return (names[phase.stage] || "其他") + " " + Number(phase.ms.toFixed(1)) + " ms";
  }
  function renderRecent() {
    var filter = mon("filter").value;
    var rows = monitorRecent.filter(function (r) {
      if (filter === "same") return r.comparison === "same";
      if (filter === "empty") return !r.failed && r.returned === 0 && ["project_context","project_search","project_search_enhanced","project_find_files"].includes(r.tool);
      return filter === "failed" ? r.failed : filter === "truncated" ? r.truncated : true;
    });
    mon("count").textContent = "最近 " + monitorRecent.length + " 条中显示 " + rows.length + " 条";
    if (!rows.length) { mon("recent").replaceChildren(element("p","","最近记录中没有匹配的调用")); return; }
    monitorTable("recent", ["时间", "项目", "工具", "状态", "耗时 (ms)", "返回条数", "估算 Token", "标记"], rows.map(function (r) {
      var project = projectById(r.projectId);
      var tags = [r.repeat && ({same:"重复同结果",changed:"重复有变化",unknown:"重复待确认"})[r.comparison], r.compact && "精简", r.truncated && "截断"].filter(Boolean);
      if (r.budgetSource) tags.push(budgetName(r.budgetSource) + "预算");
      if (r.taskLinked) tags.push("已关联任务");
      return [formatDate(r.at), project ? project.name : r.projectId || "全局", r.tool, r.failed ? "失败" : "成功", r.ms, r.returned, r.tokens, tags.join(" · ") || "—"];
    }), function (row, i) {
      var item = rows[i];
      if (item.projectId) row.cells[1].dataset.projectId = item.projectId;
      if (item.phase) row.cells[4].title = "已记录阶段中最长 · " + phaseName(item.phase);
      if (item.omittedFiles != null) row.cells[7].title = "遗漏文件 " + item.omittedFiles + "、警告 " + item.omittedWarnings + "、证据 " + item.omittedEvidence + "，缩短预览 " + item.shortened;
    });
  }
  function monitorTips(s,q,tools,d) {
    var tips = [];
    if (s.failed) tips.push("失败工具 · " + tools.filter(t=>t.failed).sort((a,b)=>b.failed-a.failed).slice(0,3).map(t=>t.tool + " × " + t.failed).join("、"));
    if (s.omittedWarnings) tips.push("遗漏 " + s.omittedWarnings + " 条警告，请优先分仓复核。");
    var slow = tools.filter(t=>t.calls >= 5 && t.p95 > s.p95).sort((a,b)=>b.p95-a.p95)[0];
    if (slow) tips.push("P95 最慢（至少 5 次调用） · " + slow.tool + " " + slow.p95 + " ms，共 " + slow.calls + " 次");
    if (d && d.slowest) tips.push(d.timedCalls + " 次分段采样中最慢 · " + d.slowest.tool + " " + d.slowest.ms + " ms，已记录阶段中最长为" + phaseName(d.slowest.phase));
    if (d && d.omittedRules) tips.push("有 " + d.omittedRules + " 条规则未装入上下文，建议缩小检索范围并复核约束");
    if (d && d.budgets.some(b=>b.cuts)) tips.push("按预算来源统计截断次数 / 样本数 · " + d.budgets.map(b=>budgetName(b.source) + " " + b.cuts + "/" + b.calls).join("、"));
    if (d && d.linkedQueries) tips.push(d.linkedQueries + " 次检索关联到 " + d.linkedTasks + " 个任务，其中 " + d.contextTasks + " 个成功组装过上下文");
    if (s.repeats) tips.push("复查结果 · 相同 " + s.same + "，变化 " + s.changed + "，未知 " + s.unknown + (q.sameContexts ? "。同结果上下文约 " + q.sameTokens.toLocaleString() + " Token" : ""));
    if (s.detailed && (s.omittedFiles || s.omittedEvidence || s.shortened)) tips.push(s.detailed + " 次精简明细 · 未装入文件 " + s.omittedFiles + " 条、证据 " + s.omittedEvidence + " 条，缩短预览 " + s.shortened + " 条");
    return tips;
  }
  function renderToolRanking() {
    var field = mon("sort").value;
    var sorted = monitorTools.slice().sort(function (a,b) { return b[field] - a[field]; });
    var max = sorted.length && sorted[0][field];
    monitorTable("tools", ["工具", "调用", "失败", "重复", "P50 (ms)", "P95 (ms)"], sorted.map(function (t) {
      return [t.tool, t.calls, t.failed, t.repeats, t.p50, t.p95];
    }), function (row,i) {
      row.style.setProperty("--bar", (max ? sorted[i][field] * 100 / max : 0) + "%");
    });
  }
  function monitorTable(id, headers, rows, decorate) {
    var grid = element("table");
    var head = grid.createTHead().insertRow();
    headers.forEach(function (label) { head.append(element("th", "", label)); });
    var body = grid.createTBody();
    rows.forEach(function (values, i) {
      var row = body.insertRow();
      values.forEach(function (value) {
        var cell = row.insertCell();
        cell.textContent = value == null ? "—" : String(value);
        if (value === "失败") cell.className = "mon-error";
      });
      if (decorate) decorate(row, i);
    });
    mon(id).replaceChildren(grid);
  }
`;
