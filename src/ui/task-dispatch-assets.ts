export const TASK_DISPATCH_DIALOG = String.raw`
  <dialog id="task-dispatch-dialog" aria-labelledby="task-dispatch-title">
    <form id="task-dispatch-form">
      <h2 id="task-dispatch-title">下发任务</h2>
      <p id="task-dispatch-target" hidden></p>
      <div class="project-dialog-fields">
        <label id="task-dispatch-project-field" class="field">目标项目
          <select id="task-dispatch-project" required></select>
          <small id="task-dispatch-path"></small>
        </label>
        <label id="task-dispatch-text-field" class="field"><span id="task-dispatch-label">任务要求</span>
          <textarea id="task-dispatch-text" rows="5" required maxlength="4000"></textarea>
        </label>
        <label id="task-dispatch-environment-field" class="field">执行环境
          <select id="task-dispatch-environment">
            <option value="new">本机 · 新建会话</option>
            <option value="existing">本机 · 选择已有会话</option>
            <option value="link">CodeTerminal · 会话链接</option>
            <option value="queue">项目队列 · 手动领取</option>
          </select>
        </label>
        <label id="task-dispatch-existing-field" class="field" hidden>本机会话
          <select id="task-dispatch-existing" required disabled></select>
          <small id="task-dispatch-session-id"></small>
        </label>
        <section id="task-dispatch-preview" class="task-session-preview" aria-label="所选会话的对话" hidden></section>
        <div id="task-dispatch-local-field" class="task-local-state" hidden>
          <span id="task-dispatch-local-status" role="status"></span>
          <button id="task-dispatch-refresh-local" class="secondary-button" type="button">刷新连接</button>
        </div>
        <label id="task-dispatch-session-field" class="field" hidden>CodeTerminal 会话链接
          <input id="task-dispatch-session" type="url" maxlength="2048" autocomplete="off" placeholder="粘贴 CodeTerminal 复制的会话链接" required disabled>
          <small>会话在线空闲时开始执行，离线时保留到恢复。</small>
        </label>
      </div>
      <p id="task-dispatch-error" role="alert"></p>
      <div class="dialog-actions">
        <button id="task-dispatch-cancel" class="secondary-button" type="button">取消</button>
        <button id="task-dispatch-submit" class="primary-button" type="submit">下发任务</button>
      </div>
    </form>
  </dialog>
  <dialog id="task-session-viewer" aria-labelledby="task-session-viewer-title">
    <div class="task-session-viewer-body">
      <header class="task-session-viewer-header"><h2 id="task-session-viewer-title">会话内容</h2>
        <button id="task-session-viewer-close" class="secondary-button" type="button" autofocus>关闭</button>
      </header>
      <section id="task-session-viewer-content" class="task-session-preview" aria-label="会话对话"></section>
    </div>
  </dialog>`;

export const TASK_DISPATCH_CSS = String.raw`
#task-dispatch-new { flex: 0 0 auto; min-height: 44px; padding-inline: 16px; white-space: nowrap; }
.task-inbox { max-width: 1480px; margin-inline: auto; padding: 16px 28px 0; }
.task-inbox-panel { border: 1px solid var(--line); border-radius: 10px; background: var(--surface); padding: 16px 18px; min-width: 0; overflow-wrap: anywhere; }
.task-instruction-heading, .task-environment-actions, .task-instruction-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; min-width: 0; }
.task-instruction-heading { align-items: flex-start; justify-content: space-between; }
.task-instruction-heading h3 { margin: 0; font-size: 15px; }
.task-environment-info { flex: 1 1 220px; min-width: 0; display: grid; gap: 5px; }
.task-environment-info, .task-instruction-meta, .task-inbox details, #task-dispatch-path { color: var(--muted); font-size: 12px; }
.task-instruction-heading h3, .task-instruction-meta strong { color: var(--text); }
.task-inbox summary { cursor: pointer; width: fit-content; max-width: 100%; padding-block: 4px; }
.task-inbox dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 5px 12px; margin: 6px 0 0; }
.task-inbox dd { margin: 0; color: var(--text); }
.task-environment-actions { gap: 6px; }
.task-environment-actions > * { max-width: 100%; }
.task-environment-actions a { display: inline-flex; align-items: center; text-decoration: none; }
#task-dispatch-target, #task-dispatch-path { overflow-wrap: anywhere; }
.task-instruction { display: grid; gap: 8px; padding-top: 14px; margin-top: 12px; border-top: 1px solid var(--line); min-width: 0; }
.task-instruction-meta { gap: 5px 10px; line-height: 1.6; }
.task-instruction-status { display: inline-block; padding: 2px 7px; border-radius: 4px; font-weight: 600; background: var(--surface-muted); }
.task-instruction-status.pending { color: var(--amber); background: var(--amber-soft); }
.task-instruction-status.claimed, .task-instruction-status.done { color: var(--accent-strong); background: var(--accent-soft); }
.task-instruction-status.failed { color: var(--danger); background: var(--danger-soft); }
.task-instruction-result { display: grid; gap: 4px; border-inline-start: 3px solid var(--line-strong); padding: 8px 12px; background: var(--surface-muted); border-radius: 4px; font-size: 13px; }
.task-instruction-result.failed { border-color: var(--danger); }
.task-instruction-result.done { border-color: var(--accent); }
.task-instruction .task-item-text { min-width: 0; max-width: 90ch; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; color: var(--text); }
.task-instruction-history { margin-top: 12px; padding-top: 8px; border-top: 1px solid var(--line); }
.task-local-state { display: flex; gap: 6px 12px; flex-wrap: wrap; align-items: center; }
.task-local-state span { flex: 1 1 180px; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
.task-session-preview { min-width: 0; border: 1px solid var(--line); border-radius: 8px; padding: 12px; }
.task-session-preview h3, .task-session-preview p { margin: 0; overflow-wrap: anywhere; }
.task-session-preview h3 { font-size: 14px; line-height: 1.5; }
.task-session-preview small { display: block; margin-top: 2px; color: var(--muted); overflow-wrap: anywhere; }
.task-session-preview-status { color: var(--muted); font-size: 13px; }
.task-session-preview-status:not(:empty) { margin-block: 8px; }
.task-session-wait:not(:empty) { padding: 10px 14px; border-radius: 6px; color: var(--amber); background: var(--amber-soft); font-weight: 600; overflow-wrap: anywhere; }
.task-session-messages { max-height: min(36dvh, 260px); overflow: auto; overscroll-behavior: contain; }
.task-session-message { margin-top: 8px; padding: 8px 10px; border-radius: 6px; background: var(--surface-muted); }
.task-session-message.user { background: var(--accent-soft); }
.task-session-message strong { display: block; font-size: 12px; margin-bottom: 3px; }
.task-session-message p { color: var(--text); font-size: 13px; white-space: pre-wrap; }
.task-session-preview-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
#task-session-viewer { width: min(660px, calc(100vw - 24px)); }
.task-session-viewer-body { padding: clamp(14px, 4vw, 22px); }
.task-session-viewer-header { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 14px; }
.task-session-viewer-header h2 { min-width: 0; margin: 0; }
#task-session-viewer .task-session-messages { max-height: min(58dvh, 520px); }
.task-session-preview [hidden] { display: none; }
#task-dispatch-dialog { width: min(520px, calc(100vw - 24px)); }
#task-dispatch-dialog .field { min-width: 0; overflow-wrap: anywhere; }
#task-dispatch-dialog .field small { font-weight: 400; color: var(--muted); }
#task-dispatch-dialog .field select, #task-dispatch-dialog .field input { max-width: 100%; min-width: 0; }
#task-dispatch-dialog [hidden] { display: none; }
#task-dispatch-target { max-height: 5.5em; overflow: auto; }
#task-dispatch-error:not(:empty) { color: var(--danger); margin-top: 12px; }
#task-dispatch-new:disabled, #task-dispatch-dialog button:disabled { opacity: .55; cursor: default; }
@media (max-width: 640px) {
  .task-inbox { padding: 12px 12px 0; }
  .task-inbox-panel { padding: 14px; }
}
`;

export const TASK_DISPATCH_JS = String.raw`
  var dispatchDrafts = new Map();
  var dispatchForm = {};
  var dispatchContext = null;

  function bindTaskDispatch() {
    ["dialog", "form", "title", "target", "project-field", "project", "path", "text-field", "label",
      "text", "environment-field", "environment", "existing-field", "existing", "session-id", "local-field",
      "local-status", "refresh-local", "session-field", "session", "error", "cancel", "submit", "new"].forEach(function (id) {
      dispatchForm[id] = document.getElementById("task-dispatch-" + id);
    });
    dispatchForm.new.addEventListener("click", function () { openTaskDispatch("new"); });
    dispatchForm.cancel.addEventListener("click", function () { dispatchForm.dialog.close(); });
    dispatchForm.dialog.addEventListener("cancel", function (event) { if (dispatchContext && dispatchContext.saving) event.preventDefault(); });
    dispatchForm.dialog.addEventListener("close", function () {
      dispatchContext = null;
      updateDispatchPreview();
    });
    var viewer = document.getElementById("task-session-viewer");
    document.getElementById("task-session-viewer-close").addEventListener("click", function () { viewer.close(); });
    viewer.addEventListener("close", function () { clearSessionPreview(document.getElementById("task-session-viewer-content")); });
    dispatchForm.form.addEventListener("input", function (event) {
      dispatchForm.error.textContent = "";
      dispatchForm.text.setCustomValidity("");
      dispatchForm.session.setCustomValidity("");
      if (event.target !== dispatchForm.project) rememberDispatchDraft();
    });
    dispatchForm.project.addEventListener("change", function () {
      updateDispatchPath();
      dispatchContext.draft.localSessionId = "";
      loadDispatchSessions();
      rememberDispatchDraft();
    });
    dispatchForm.environment.addEventListener("change", function () {
      loadDispatchSessions();
      rememberDispatchDraft();
    });
    dispatchForm.existing.addEventListener("change", function () {
      dispatchContext.draft.localSessionId = dispatchForm.existing.value;
      updateDispatchSessionId();
      updateDispatchPreview();
      rememberDispatchDraft();
    });
    dispatchForm["refresh-local"].addEventListener("click", loadDispatchSessions);
    dispatchForm.form.addEventListener("submit", submitTaskDispatch);
  }

  function rememberDispatchDraft() {
    if (!dispatchContext) return;
    var draft = dispatchContext.draft;
    draft.projectId = dispatchForm.project.value;
    draft.text = dispatchForm.text.value;
    draft.sessionUrl = dispatchForm.session.value;
    draft.environment = dispatchForm.environment.value;
    dispatchDrafts.set(dispatchContext.key, draft);
  }

  function updateDispatchPath() {
    var project = projectById(dispatchForm.project.value);
    dispatchForm.path.textContent = project ? project.rootPath : "";
  }

  function localStatusLabel(status) {
    return ({ idle: "空闲", active: "执行中", notLoaded: "历史会话", systemError: "会话异常" })[status] || status || "";
  }

  function sessionWaitLabel(data) {
    var flags = data.status === "active" && data.activeFlags || [];
    var waits = [];
    if (flags.includes("waitingOnApproval")) waits.push("等待审批");
    if (flags.includes("waitingOnUserInput")) waits.push("等待用户输入");
    return waits.join("、");
  }

  async function refreshTaskSessionWait() {
    var panel = document.querySelector(".task-session-wait");
    if (!panel || document.hidden || document.getElementById("task-view").hidden ||
        panel.dataset.task !== state.selectedTaskId || panel.dataset.loading || Number(panel.dataset.nextCheck) > Date.now()) return;
    panel.dataset.loading = "1";
    try {
      var data = await fetchJson(panel.dataset.path);
      if (!panel.isConnected || panel.dataset.task !== state.selectedTaskId || data.id !== panel.dataset.session) return;
      var wait = sessionWaitLabel(data);
      panel.textContent = wait ? "会话" + wait + "。请点击「在 Workbench 中打开」处理后继续。" : "";
    } catch (error) {
      if (panel.isConnected && panel.dataset.task === state.selectedTaskId) panel.textContent = "暂时无法读取会话实时状态，可在 Workbench 中查看。";
    } finally {
      delete panel.dataset.loading;
      panel.dataset.nextCheck = String(Date.now() + 10000);
    }
  }

  function updateDispatchSessionId() {
    var option = dispatchForm.existing.selectedOptions[0];
    dispatchForm["session-id"].textContent = option && option.value ? "ID " + option.value : "";
  }

  var sessionPreviewRequests = new WeakMap();

  function clearSessionPreview(container) {
    var pending = sessionPreviewRequests.get(container);
    if (pending) pending.abort();
    sessionPreviewRequests.delete(container);
    container.replaceChildren();
    delete container.dataset.source;
  }

  function sessionUpdateLabel(updatedAt) {
    return updatedAt > 0 ? "更新于 " + formatDate(updatedAt * 1000) : "";
  }

  function showSessionPreview(container, projectId, sessionId) {
    var path = "/api/projects/" + encodeURIComponent(projectId) + "/local-sessions/" + encodeURIComponent(sessionId) + "/preview";
    if (container.dataset.source === path) return;
    clearSessionPreview(container);
    container.dataset.source = path;
    var controller = new AbortController();
    sessionPreviewRequests.set(container, controller);
    var title = element("h3", "", "最近对话");
    var metadata = element("small");
    var status = element("p", "task-session-preview-status");
    status.setAttribute("role", "status");
    var messages = element("div", "task-session-messages");
    messages.tabIndex = 0;
    messages.setAttribute("role", "region"); messages.setAttribute("aria-label", "对话消息");
    var actions = element("div", "task-session-preview-actions");
    var earlier = element("button", "secondary-button", "查看更早消息");
    var reload = element("button", "secondary-button", "刷新对话");
    earlier.type = reload.type = "button";
    earlier.hidden = true;
    var nextCursor = null;
    actions.append(earlier, reload);
    container.append(title, metadata, status, messages, actions);
    async function loadPage(cursor) {
      earlier.disabled = reload.disabled = true;
      status.textContent = cursor ? "正在读取更早的消息…" : "正在读取对话…";
      try {
        var data = await fetchJson(path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""), { signal: controller.signal });
        if (controller.signal.aborted || data.id !== sessionId) return;
        title.textContent = data.title || "最近对话";
        metadata.textContent = [localStatusLabel(data.status), sessionWaitLabel(data), sessionUpdateLabel(data.updatedAt)].filter(Boolean).join(" · ");
        var rows = document.createDocumentFragment();
        data.messages.forEach(function (message) {
          var row = element("article", "task-session-message " + (message.role === "user" ? "user" : "assistant"));
          row.append(element("strong", "", message.role === "user" ? "你" : "Codex"), element("p", "", message.text));
          rows.append(row);
        });
        if (cursor) messages.prepend(rows); else messages.replaceChildren(rows);
        nextCursor = data.nextCursor || null; earlier.hidden = !nextCursor;
        status.textContent = messages.childElementCount ? "" : nextCursor ? "本页没有对话文字，可查看更早消息。" : "此会话暂无对话消息。";
        messages.scrollTop = cursor ? 0 : messages.scrollHeight;
      } catch (error) {
        if (controller.signal.aborted) return;
        status.textContent = error.message || "读取会话失败，请重试。";
      } finally {
        earlier.disabled = reload.disabled = false;
      }
    }
    earlier.addEventListener("click", function () { if (nextCursor) loadPage(nextCursor); });
    reload.addEventListener("click", function () { loadPage(null); });
    loadPage(null);
  }

  function updateDispatchPreview() {
    var panel = document.getElementById("task-dispatch-preview");
    var id = dispatchContext && dispatchContext.sessions && dispatchContext.sessions.available &&
      dispatchContext.mode !== "followup" && dispatchForm.environment.value === "existing" && dispatchForm.existing.value;
    panel.hidden = !id;
    if (id) showSessionPreview(panel, dispatchContext.projectForSessions, id);
    else clearSessionPreview(panel);
  }

  function updateDispatchEnvironment() {
    var context = dispatchContext;
    var field = dispatchForm;
    var editable = context.mode !== "followup";
    var kind = field.environment.value;
    var local = editable && (kind === "new" || kind === "existing");
    var existing = local && kind === "existing";
    field["environment-field"].hidden = !editable;
    field.environment.disabled = !editable || context.saving;
    field["existing-field"].hidden = !existing;
    field.existing.disabled = !existing || context.saving || !context.sessions || !context.sessions.available || !context.sessions.sessions.length;
    field["session-field"].hidden = !editable || kind !== "link";
    field.session.disabled = field["session-field"].hidden;
    field["local-field"].hidden = !local;
    field["refresh-local"].disabled = !context.projectForSessions || context.loading || context.saving;
    var status = "";
    if (!context.projectForSessions) status = "先选择项目，查看本机连接。";
    else if (context.loading) status = "正在检查本机连接…";
    else if (!context.sessions || !context.sessions.available) {
      status = context.loadError || (context.sessions && context.sessions.message) || "本机执行服务暂不可用";
      status = status.replace(/[。.!！]+$/, "") + "。";
      status += kind === "new" ? "可以先下发，连接恢复后创建会话。" : "恢复连接后可刷新会话列表。";
    } else if (existing && !context.sessions.sessions.length) status = "这个项目暂无可选会话，可以选择「本机 · 新建会话」。";
    else status = existing ? "本机已连接，会话空闲时执行。" : "本机已连接，将在这个项目中创建会话。";
    field["local-status"].textContent = status;
    field.submit.disabled = context.saving || (existing && field.existing.disabled);
    updateDispatchPreview();
  }

  async function loadDispatchSessions() {
    var context = dispatchContext;
    if (!context || context.mode === "followup") return;
    var projectId = context.mode === "new" ? dispatchForm.project.value : context.task.projectId;
    var environment = dispatchForm.environment.value;
    var local = environment === "new" || environment === "existing";
    var sequence = ++context.sessionSequence;
    context.projectForSessions = projectId;
    context.sessions = null; context.loadError = ""; context.loading = !!(projectId && local);
    dispatchForm.existing.replaceChildren();
    addOption(dispatchForm.existing, "", "请选择本机会话");
    updateDispatchSessionId(); updateDispatchEnvironment();
    if (!projectId || !local) return;
    try {
      var path = "/api/projects/" + encodeURIComponent(projectId) + "/local-sessions";
      var data = await fetchJson(path + (environment === "new" ? "?view=connection" : ""));
      if (context !== dispatchContext || sequence !== context.sessionSequence) return;
      context.sessions = data;
      data.sessions.forEach(function (item) {
        var status = localStatusLabel(item.status);
        addOption(dispatchForm.existing, item.id, [item.title || item.id, status, sessionUpdateLabel(item.updatedAt)].filter(Boolean).join(" · "));
      });
      dispatchForm.existing.value = context.draft.localSessionId || "";
    } catch (error) {
      if (context !== dispatchContext || sequence !== context.sessionSequence) return;
      context.loadError = error.message || "读取本机会话失败";
    } finally {
      if (context === dispatchContext && sequence === context.sessionSequence) {
        context.loading = false;
        updateDispatchSessionId(); updateDispatchEnvironment();
      }
    }
  }

  function openTaskDispatch(mode, task) {
    var isNew = mode === "new";
    var isBinding = mode === "session";
    var initialProjectId = isNew ? els["task-project"].value : task.projectId;
    var key = mode + ":" + (isNew ? initialProjectId : taskKey(task));
    var stored = dispatchDrafts.get(key);
    var currentLocal = isBinding && task.localExecution;
    var sessionUrl = isBinding && task.sessionUrl || "";
    var draft = stored || { projectId: initialProjectId, text: "", sessionUrl: sessionUrl,
      environment: currentLocal ? currentLocal.mode : sessionUrl ? "link" : "new", localSessionId: currentLocal && currentLocal.sessionId || "" };
    dispatchContext = { mode: mode, task: task, key: key, draft: draft, saving: false, sessionSequence: 0 };
    var title = isNew ? "下发任务" : isBinding ? "设置执行环境" : "补充指令";
    dispatchForm.title.textContent = title;
    dispatchForm.submit.textContent = isNew ? "下发任务" : isBinding ? "保存并应用" : "发送指令";
    dispatchForm.target.hidden = isNew;
    dispatchForm.target.textContent = isNew ? "" : task.projectName + " · " + task.goal;
    dispatchForm["project-field"].hidden = !isNew;
    dispatchForm.project.disabled = !isNew;
    dispatchForm.project.replaceChildren();
    addOption(dispatchForm.project, "", "请选择目标项目");
    state.projects.filter(function (project) { return !project.archivedAt; }).forEach(function (project) {
      addOption(dispatchForm.project, project.id, project.name);
    });
    dispatchForm.project.value = draft.projectId;
    updateDispatchPath();
    dispatchForm["text-field"].hidden = isBinding;
    dispatchForm.text.disabled = isBinding;
    dispatchForm.label.textContent = isNew ? "任务要求" : "补充要求";
    dispatchForm.text.value = draft.text;
    dispatchForm.text.setCustomValidity("");
    dispatchForm.environment.value = draft.environment;
    dispatchForm.session.value = draft.sessionUrl;
    dispatchForm.session.setCustomValidity("");
    dispatchForm.error.textContent = "";
    dispatchForm.submit.disabled = dispatchForm.cancel.disabled = false;
    dispatchForm.dialog.showModal();
    updateDispatchEnvironment(); loadDispatchSessions();
    (isBinding ? dispatchForm.environment : isNew && !dispatchForm.project.value ? dispatchForm.project : dispatchForm.text).focus();
  }

  function parseDispatchSession(value) {
    try {
      var url = new URL(value);
      var uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || value.includes("#") ||
        url.searchParams.size !== 2 || !uuid.test(url.searchParams.get("projectId")) || !uuid.test(url.searchParams.get("sessionId"))) return null;
      return url;
    } catch (_) { return null; }
  }

  async function submitTaskDispatch(event) {
    event.preventDefault();
    var context = dispatchContext;
    if (!context || dispatchForm.submit.disabled) return;
    var task = context.task;
    var isNew = context.mode === "new";
    var isBinding = context.mode === "session";
    var projectId = isNew ? dispatchForm.project.value : task.projectId;
    var text = dispatchForm.text.value.trim();
    var environment = dispatchForm.environment.value;
    var target = {};
    if (isNew || isBinding) {
      if (environment === "new") target.localExecution = { mode: "new" };
      if (environment === "existing") target.localExecution = { mode: "existing", sessionId: dispatchForm.existing.value };
      if (environment === "link") target.sessionUrl = dispatchForm.session.value.trim();
      if (environment === "queue" && isBinding) target.sessionUrl = null;
    }
    if (!isBinding && !text) {
      dispatchForm.text.setCustomValidity("请填写任务要求。"); dispatchForm.text.reportValidity(); return;
    }
    if (environment === "link" && context.mode !== "followup" && !parseDispatchSession(target.sessionUrl)) {
      dispatchForm.session.setCustomValidity("请从 CodeTerminal 复制包含项目和会话 ID 的会话链接。"); dispatchForm.session.reportValidity(); return;
    }
    var base = "/api/projects/" + encodeURIComponent(projectId) + "/tasks/";
    var path = isNew ? base + "dispatch" : base + encodeURIComponent(task.id) + (isBinding ? "/session" : "/instructions");
    var body;
    if (isBinding) {
      body = Object.assign({ expectedRevision: task.revision }, target);
    } else {
      var fingerprint = JSON.stringify([projectId, text, target]);
      if (context.draft.fingerprint !== fingerprint) {
        context.draft.requestId = crypto.randomUUID();
        context.draft.fingerprint = fingerprint;
      }
      body = Object.assign({ text: text, requestId: context.draft.requestId }, target);
    }
    rememberDispatchDraft();
    context.saving = true; updateDispatchEnvironment();
    dispatchForm.cancel.disabled = true;
    dispatchForm.text.readOnly = dispatchForm.session.readOnly = true;
    dispatchForm.project.disabled = true;
    var result;
    try {
      result = await fetchJson(path, { method: "POST", body: body });
    } catch (error) {
      dispatchForm.error.textContent = error.message || "发送失败，请重试。";
      return;
    } finally {
      context.saving = false; updateDispatchEnvironment();
      dispatchForm.cancel.disabled = false;
      dispatchForm.text.readOnly = dispatchForm.session.readOnly = false;
      dispatchForm.project.disabled = !isNew;
    }
    dispatchDrafts.delete(context.key);
    dispatchForm.dialog.close();
    if (isNew) {
      window.clearTimeout(state.taskSearchTimer); state.taskSearchTimer = null;
      els["task-project"].value = projectId; storeTaskProjectId(projectId); syncTaskProjectSearch();
      els["task-query"].value = ""; els["task-status"].value = "all"; els["task-stage"].value = ""; els["task-sort"].value = "updated";
      state.taskOffset = 0; state.selectedTaskId = projectId + ":" + result.taskId;
    }
    state.taskDetailCache = null;
    toast(isBinding ? "执行环境已更新" : "指令已下发");
    await loadTaskView(true, false);
  }

  function taskDispatchSection(task) {
    var section = element("section", "task-inbox");
    var panel = element("div", "task-inbox-panel");
    var header = element("header", "task-instruction-heading");
    var instructions = task.instructions || [];
    var editable = task.status === "in_progress" && !task.projectArchived;
    var info = element("div", "task-environment-info");
    var url = parseDispatchSession(task.sessionUrl);
    var local = task.localExecution;
    var sessionId = local ? local.sessionId : url && url.searchParams.get("sessionId");
    var environmentName = local ? "本机 · " + (local.mode === "new" ? "新建会话" : "已有会话") : url ? url.host : "项目队列";
    info.append(element("h3", "", "任务指令" + (instructions.length ? " · " + instructions.length : "")));
    var actions = element("div", "task-environment-actions");
    if (sessionId) {
      var session = element("details");
      var fields = element("dl");
      fields.append(element("dt", "", "会话 ID"), element("dd", "", sessionId));
      if (local) {
        var command = element("dd");
        command.append(element("code", "", "codex resume " + sessionId));
        fields.append(element("dt", "", "项目终端命令"), command);
      }
      session.append(element("summary", "", "执行环境 · " + environmentName), fields);
      info.append(session);
      var link = element("a", "primary-button", "在 Workbench 中打开");
      link.href = local ? "/api/projects/" + encodeURIComponent(task.projectId) + "/tasks/" + encodeURIComponent(task.id) + "/workbench-session" : url.href;
      link.target = "_blank"; link.rel = "noopener noreferrer";
      actions.append(link);
    } else info.append(element("span", "", "执行环境 · " + environmentName));
    if (local && !sessionId && editable) info.append(element("small", "", local.provisioning ? "正在本机创建会话" : "等待本机创建会话"));
    if (local && sessionId) {
      var view = element("button", "secondary-button", "查看会话"); view.type = "button";
      view.addEventListener("click", function () {
        document.getElementById("task-session-viewer").showModal();
        showSessionPreview(document.getElementById("task-session-viewer-content"), task.projectId, sessionId);
      });
      actions.append(view);
    }
    if (editable && !instructions.some(function (item) { return item.workerId || (item.deliveryStatus && item.deliveryStatus !== "retry"); })) {
      var waiting = !local && !url && instructions.some(function (item) { return item.status === "pending"; });
      var bind = element("button", waiting ? "primary-button" : "secondary-button", waiting ? "在本机执行" : "设置执行环境");
      bind.type = "button";
      bind.addEventListener("click", function () { openTaskDispatch("session", task); }); actions.append(bind);
    }
    if (editable) {
      var add = element("button", "secondary-button", "补充指令"); add.type = "button";
      add.addEventListener("click", function () { openTaskDispatch("followup", task); });
      actions.append(add);
    }
    header.append(info, actions);
    panel.append(header);
    if (editable && local && sessionId && instructions.some(function (item) { return item.status === "claimed" && item.deliveryStatus === "started"; })) {
      var wait = element("div", "task-session-wait");
      wait.setAttribute("role", "status");
      wait.dataset.task = taskKey(task); wait.dataset.session = sessionId;
      wait.dataset.path = "/api/projects/" + encodeURIComponent(task.projectId) + "/local-sessions/" + encodeURIComponent(sessionId) + "/status";
      panel.append(wait);
    }
    if (instructions.length) {
      panel.append(taskInstructionRow(instructions[0], !!sessionId));
    }
    if (instructions.length > 1) {
      var history = element("details", "task-instruction-history");
      history.append(element("summary", "", "更早的指令（" + (instructions.length - 1) + "）"));
      history.addEventListener("toggle", function loadHistory() {
        if (!history.open) return;
        history.removeEventListener("toggle", loadHistory);
        pagedTaskItems(history, instructions.length - 1, function (index) { return taskInstructionRow(instructions[index + 1], !!sessionId); });
      });
      panel.append(history);
    }
    panel.addEventListener("toggle", function () { if (panel.isConnected) syncTaskLiveState(); }, true);
    section.append(panel);
    return section;
  }

  function taskInstructionRow(item, hasSession) {
    var row = element("article", "task-instruction");
    var meta = element("div", "task-instruction-meta");
    var label = { pending: "待领取", claimed: "已领取", done: "已处理", cancelled: "已取消", failed: "执行失败" };
    var deliveryLabel = { reserved: "正在投递", unknown: "正在核对会话", retry: "等待重试", interrupted: "执行中断" };
    var statusText = (item.status === "pending" || item.status === "failed") && deliveryLabel[item.deliveryStatus] || label[item.status] || item.status;
    meta.append(element("span", "task-instruction-status " + item.status, statusText),
      element("strong", "", item.kind === "followup" ? "补充指令" : "任务要求"));
    if (hasSession && item.status === "pending" && (!item.deliveryStatus || item.deliveryStatus === "retry")) {
      meta.append(element("span", "", "等待执行会话在线且空闲"));
    }
    row.append(meta);
    if (item.result) {
      var result = element("div", "task-instruction-result " + item.status);
      result.append(element("strong", "", "处理结果"), readableTaskText(item.result));
      var original = element("details");
      original.append(element("summary", "", "查看指令原文"), readableTaskText(item.text));
      row.append(result, original);
    } else row.append(readableTaskText(item.text));
    var trace = element("details");
    var times = element("dl");
    times.append(element("dt", "", "下发时间"), element("dd", "", formatDate(item.createdAt)));
    if (item.workerId) times.append(element("dt", "", "领取者"), element("dd", "", item.workerId));
    if (item.claimedAt) times.append(element("dt", "", "领取时间"), element("dd", "", formatDate(item.claimedAt)));
    if (item.resolvedAt) times.append(element("dt", "", "结束时间"), element("dd", "", formatDate(item.resolvedAt)));
    trace.append(element("summary", "", "执行记录"), times);
    row.append(trace);
    return row;
  }
`;
