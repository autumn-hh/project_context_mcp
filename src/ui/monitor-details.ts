export const DETAIL_HTML = String.raw`
<dialog id="mon-drawer" aria-labelledby="mon-detail-title">
  <header><h2 id="mon-detail-title">组装详情</h2><form method="dialog"><button autofocus class="secondary-button">关闭</button></form></header>
  <div id="mon-detail-body" aria-live="polite"></div>
</dialog>`;

export const DETAIL_CSS = String.raw`
#mon-drawer { box-sizing:border-box; margin:0 0 0 auto; width:min(660px,100%); max-width:100%; height:100%; max-height:100%; border:0; border-left:1px solid var(--line); border-radius:0; padding:0 22px 24px; background:var(--surface); color:var(--text); overflow-wrap:anywhere; font-size:14px; line-height:1.6; }
#mon-drawer::backdrop { background:rgba(10,18,35,.4); }
#mon-drawer header { display:flex; align-items:center; justify-content:space-between; position:sticky; top:0; padding:14px 0; background:var(--surface); border-bottom:1px solid var(--line); }
#mon-drawer h2 { font-size:18px; margin:0; }
#mon-drawer p { color:var(--muted); margin:12px 0; }
#mon-drawer pre { white-space:pre-wrap; overflow-wrap:anywhere; padding:12px; background:var(--surface-muted); color:var(--text); font-size:13px; border-radius:8px; }
#mon-drawer details { border-top:1px solid var(--line); padding:10px 0; }
#mon-drawer summary { cursor:pointer; }
#monitor-view .mon-detail-link { background:transparent; color:var(--accent); font:inherit; padding:0; height:auto; border:0; white-space:normal; overflow-wrap:anywhere; }
#monitor-view .mon-detail-link:hover, #mon-drawer summary:hover { text-decoration:underline; }
#monitor-view .mon-detail-link:focus-visible, #mon-drawer summary:focus-visible { outline:2px solid var(--accent); }
`;

export const DETAIL_JS = String.raw`
  var assemblySequence = 0, assemblyTimer;
  function assemblyBlock(body,title,value) {
    var section = element('details');
    section.append(element('summary','',title),element('pre','',typeof value === 'string' ? value : JSON.stringify(value,null,2)));
    body.append(section);
  }
  function renderSnapshot(body,detail) {
    if (detail.oversize) { body.append(element('p','','内容超过 256 KiB，未保存原文。')); return; }
    var snapshot = detail.snapshot, result = snapshot.result;
    if (detail.masked) body.append(element('p','','部分疑似敏感内容已遮蔽。'));
    body.append(element('h3','','任务'),element('pre','',snapshot.request.task));
    var counts = snapshot.retrieval;
    if (counts) {
      body.append(element('h3','','检索诊断'),
        element('p','','候选文件 · 首次命中 '+counts.initialFiles+' · 补检新增 '+counts.addedFiles),
        element('p','','项目记忆 · 作用域过滤 '+counts.scopeRejected+' · 补检恢复 '+counts.scopeRecovered+' · 预算裁剪前入选 '+counts.selectedMemories));
    }
    if (result.budget) assemblyBlock(body,'预算与截断',result.budget);
    if (result.warnings && result.warnings.length) assemblyBlock(body,'警告',result.warnings);
    var files = snapshot.rankedFiles || result.files || (result.relevant || []).filter(function (hit) { return hit.kind !== 'memory'; });
    if (Array.isArray(files) && files.length) {
      body.append(element('h3','','命中文件 · '+files.length));
      files.forEach(function (file,i) {
        var line = file.line || file.startLine;
        assemblyBlock(body,(i+1)+' · '+(file.path || file.source || '文件')+(line ? ' L'+line : ''),file.excerpt || file);
      });
    }
    assemblyBlock(body,'请求参数',snapshot.request);
    assemblyBlock(body,'当次结构化返回',result);
  }
  async function openAssembly(projectId,item,enabled) {
    var drawer = mon('drawer'), body = mon('detail-body'), sequence = ++assemblySequence;
    clearTimeout(assemblyTimer);
    drawer.onclose = function () { assemblySequence++; clearTimeout(assemblyTimer); body.replaceChildren(); };
    if (!drawer.open) drawer.showModal();
    drawer.scrollTop = 0;
    if (!projectId) {
      body.replaceChildren(element('p','','请先在大屏顶部选择项目，或点击最近调用中的 project_context 查看详情。'));
      return;
    }
    var project = projectById(projectId);
    body.replaceChildren(element('h3','',project ? project.name : projectId));
    if (item) {
      body.append(element('p','',formatDate(item.at)+' · '+(item.failed ? '失败' : '成功')+' · '+item.ms+' ms · 估算 Token '+(item.tokens ?? '—')+' · 返回 '+(item.returned ?? '—')+' 条'+(item.truncated ? ' · 已截断' : '')));
      if (item.omittedFiles != null) body.append(element('p','','省略文件 '+item.omittedFiles+' · 警告 '+item.omittedWarnings+' · 证据 '+item.omittedEvidence+' · 缩短预览 '+item.shortened));
    }
    var status = element('p','','正在读取采集状态…');
    body.append(status);
    try {
      var data = await fetchJson('/api/monitor/details',{method:'POST',body:{projectId:projectId,id:item && item.detailId,enabled:enabled}});
      if (sequence !== assemblySequence || !drawer.open) return;
      status.textContent = data.expires ? '采集至 '+formatDate(data.expires)+' · 关闭抽屉后继续采集' : '当前仅记录指标';
      var toggle = element('button','secondary-button',data.expires ? '停止并清除详情' : '开启 15 分钟采集');
      toggle.onclick = function () { openAssembly(projectId,item,!data.expires); };
      body.append(toggle,element('p','','仅保存本项目新完成的单项目组装，最多 30 条，每条上限 256 KiB。任务和源码保存在本机，自动遮蔽可能遗漏敏感内容。'));
      if (data.expires) assemblyTimer = setTimeout(function () { openAssembly(projectId,item); },Math.max(1000,data.expires-Date.now()+50));
      if (data.detail) renderSnapshot(body,data.detail);
      else body.append(element('p','',!item ? '开启后，在最近调用中筛选「上下文组装」，点击工具名查看实际返回。' : item.failed ? '调用失败，没有可展示的组装结果。' : item.detailId ? '详情已过期、清除或被更新记录替换。' : '本次未采集原文，无法回溯。'));
    } catch (error) { if (sequence === assemblySequence) status.textContent = '读取或更新失败 · '+error.message; }
  }
`;
