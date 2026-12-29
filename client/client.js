var CSS = [
  ".shaoli-set{font:13px/1.7 system-ui,'Microsoft YaHei',sans-serif;max-width:820px;padding:4px 0 40px;color:inherit;}",
  ".shaoli-set .status{border:1px solid rgba(127,127,127,.28);border-radius:10px;padding:10px 14px;margin-bottom:14px;background:rgba(127,127,127,.05);font-size:12px;}",
  ".shaoli-set .ok{color:#12a150;} .shaoli-set .warn{color:#d97706;} .shaoli-set .err{color:#dc2626;}",
  ".shaoli-set .group{border:1px solid rgba(127,127,127,.28);border-radius:10px;padding:14px 16px;margin-bottom:14px;}",
  ".shaoli-set .group-title{font-weight:600;font-size:14px;margin-bottom:2px;}",
  ".shaoli-set .group-desc{opacity:.6;font-size:12px;margin-bottom:8px;white-space:pre-line;}",
  ".shaoli-set .row{display:grid;grid-template-columns:150px 1fr;gap:12px;align-items:center;margin:8px 0;}",
  ".shaoli-set .row>label{opacity:.85;font-size:12px;}",
  ".shaoli-set .wide{grid-template-columns:150px 1fr;align-items:start;}",
  ".shaoli-set .field{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}",
  ".shaoli-set input[type=text],.shaoli-set input[type=password],.shaoli-set input[type=number]{padding:6px 9px;border:1px solid rgba(127,127,127,.4);border-radius:7px;background:transparent;color:inherit;font-size:13px;width:100%;max-width:320px;box-sizing:border-box;}",
  ".shaoli-set input[type=number]{max-width:110px;}",
  ".shaoli-set select{padding:5px 8px;border:1px solid rgba(127,127,127,.4);border-radius:7px;background:transparent;color:inherit;font-size:12.5px;}",
  ".shaoli-set textarea{width:100%;box-sizing:border-box;min-height:110px;padding:8px 10px;border:1px solid rgba(127,127,127,.4);border-radius:7px;background:transparent;color:inherit;font:12.5px/1.65 ui-monospace,Consolas,monospace;resize:vertical;}",
  ".shaoli-set .check{display:flex;align-items:center;gap:7px;cursor:pointer;font-size:13px;margin:5px 0;}",
  ".shaoli-set button{padding:7px 14px;border:1px solid rgba(127,127,127,.45);border-radius:8px;background:transparent;color:inherit;font-size:13px;cursor:pointer;}",
  ".shaoli-set button:hover:not(:disabled){background:rgba(127,127,127,.14);}",
  ".shaoli-set button:disabled{opacity:.5;cursor:default;}",
  ".shaoli-set .key{margin-top:8px;padding:10px 12px;border:1px dashed rgba(217,119,6,.6);border-radius:8px;background:rgba(217,119,6,.08);font-family:ui-monospace,Consolas,monospace;white-space:pre-wrap;}",
  ".shaoli-set .hint{opacity:.55;font-size:11.5px;}",
  ".shaoli-set .wsrow{display:flex;align-items:center;gap:10px;margin:4px 0;font-size:12.5px;}",
  ".shaoli-set .actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:6px;}",
  ".shaoli-set .msg{margin-top:10px;font-size:12px;white-space:pre-wrap;}",
  ".shaoli-mode{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;font:12px system-ui,'Microsoft YaHei',sans-serif;cursor:pointer;}",
  ".shaoli-mode .dot{width:8px;height:8px;border-radius:50%;background:rgba(127,127,127,.45);}",
  ".shaoli-mode.on{border-color:rgba(18,161,80,.6);}",
  ".shaoli-mode.on .dot{background:#12a150;}",
  ".shaoli-mode.busy{opacity:.55;pointer-events:none;}",
].join("");

function ensureCss(id, text) {
  var sel = "style[data-" + id + "]";
  var node = document.querySelector(sel);
  if (node) { if (node.textContent !== text) node.textContent = text; return; }
  node = document.createElement("style");
  node.setAttribute("data-" + id, "");
  node.textContent = text;
  (document.head || document.documentElement).appendChild(node);
}

function el(tag, attrs, children) {
  var n = document.createElement(tag);
  attrs = attrs || {};
  if (attrs.class) n.className = attrs.class;
  if (attrs.text != null) n.textContent = attrs.text;
  if (attrs.type) n.setAttribute("type", attrs.type);
  if (attrs.value != null) n.value = attrs.value;
  if (attrs.placeholder) n.placeholder = attrs.placeholder;
  if (attrs.disabled) n.disabled = true;
  if (attrs.title) n.title = attrs.title;
  if (attrs.on) for (var k in attrs.on) n.addEventListener(k, attrs.on[k]);
  (children || []).forEach(function (c) { if (c) n.appendChild(c); });
  return n;
}

function request(path, init) {
  return fetch(path, init).then(function (r) {
    return r.json().then(function (j) { return { ok: r.ok && j.ok !== false, status: r.status, data: j }; });
  });
}

/* ============ 状态缓存（设置页与页头开关共用） ============ */
var cache = null;
var listeners = [];
function refresh() {
  return request("/config", { method: "GET" }).then(function (res) {
    if (res.ok) { cache = res.data; listeners.forEach(function (f) { f(); }); }
    return res;
  });
}

/* ============ 小控件 ============ */
function switchRow(labelText, get, set, hint) {
  var box = el("input", { type: "checkbox" });
  box.checked = !!get();
  box.addEventListener("change", function () { set(box.checked); });
  var row = el("div", { class: "check" }, [box, el("span", { text: labelText })]);
  if (hint) row.appendChild(el("span", { class: "hint", text: hint }));
  return row;
}
function bindText(section, field, draft, labelText, type, hint) {
  var isSecret = type === "password";
  // 口令/授权码：输入框永远留空（值已在服务端脱敏，不回显）。留空提交 = 不修改。
  var initial = isSecret ? "" : String(draft[section][field] ?? "");
  var input = el("input", { type: isSecret ? "password" : "text", value: initial });
  if (isSecret) {
    input.placeholder = "留空 = 不修改";
    input.autocomplete = "new-password";
    // 提交时若用户没动则删除该键，绝不把脱敏占位符或空串塞进 draft 覆盖真值。
    delete draft[section][field];
  }
  input.addEventListener("input", function () {
    if (input.value === "") delete draft[section][field];
    else draft[section][field] = input.value;
  });
  return el("div", { class: "row" }, [el("label", { text: labelText }), el("div", { class: "field" }, [input, hint ? el("span", { class: "hint", text: hint }) : null])]);
}
function bindNumber(section, field, draft, labelText, hint) {
  var input = el("input", { type: "number", value: String(draft[section][field] ?? "") });
  input.addEventListener("input", function () { draft[section][field] = Number(input.value); });
  return el("div", { class: "row" }, [el("label", { text: labelText }), el("div", { class: "field" }, [input, hint ? el("span", { class: "hint", text: hint }) : null])]);
}
function group(title, desc, children) {
  return el("div", { class: "group" }, [
    el("div", { class: "group-title", text: title }),
    desc ? el("div", { class: "group-desc", text: desc }) : null,
  ].concat(children));
}

/* ============ 设置面板 ============ */
function buildPanel(host) {
  if (!cache) return;
  var draft = JSON.parse(JSON.stringify(cache.config));
  if (!draft.permissions) draft.permissions = { byWorkspace: {} };
  // 双保险：脱敏占位符绝不进回传数据（服务端也有一道 MASK 拦截）。
  delete draft.imap.pass;
  ["smtp", "imap"].forEach(function (sect) {
    if (draft[sect] && /^\([^)]*已配置\)$/.test(String(draft[sect].pass ?? ""))) delete draft[sect].pass;
  });
  if (draft.operator && /^\([^)]*已配置\)$/.test(String(draft.operator.keyHash ?? ""))) delete draft.operator.keyHash;
  var runtime = cache.runtime || {};
  var msg = el("div", { class: "msg" });
  function say(kind, text) { msg.className = "msg " + (kind || ""); msg.textContent = text || ""; }

  /* 状态栏（学习 0.5.4 的精简约定：只留要紧的） */
  var statusBox = el("div", { class: "status" });
  var quotaStatus = el("div", { class: "status" });
  quotaStatus.style.whiteSpace = "pre-line";
  quotaStatus.style.overflowWrap = "anywhere";
  function renderStatus() {
    statusBox.innerHTML = "";
    var ready = cache.ready;
    const missing = new Set();
    for (const key of cache.missing || []) {
      if (key.startsWith('enabled')) missing.add('启用少鵹');
      if (key.endsWith('.user')) missing.add('邮箱账号');
      if (key.endsWith('.pass')) missing.add('授权码');
      if (key.startsWith('operator.allowFrom')) missing.add('白名单');
      if (key.startsWith('operator.keyHash')) missing.add('任务口令');
    }
    statusBox.appendChild(el("div", { class: ready ? "ok" : "warn", text: ready ? "邮箱设置已保存" : "待配置 · " + [...missing].join("、") }));
    var rt = cache.runtime || {};
    quotaStatus.textContent = [rt.quota, rt.forecast].filter(Boolean).join("\n\n");
    var tick = rt.lastTick ? new Date(rt.lastTick.at).toLocaleTimeString() : "—";
    var wd = rt.watchdog || {};
    var actions = { baseline: '已就绪，等待新邮件', skip: '暂无新邮件', process: '已处理来信' };
    statusBox.appendChild(el("div", { class: "hint", text: "上次收信 " + tick + "（" + (rt.lastTick ? (rt.lastTick.error || actions[rt.lastTick.action] || rt.lastTick.skipped) : "未跑") + "）· 通知 " + (rt.notifyCount || 0) + " 封 · 任务等待中 " + (rt.watchingTasks || 0) + " · 平台 " + (rt.platform || "?") + (wd.lastEdge ? " · 锁屏边沿 " + wd.lastEdge : "") }));
  }
  renderStatus();

  /* 基本 */
  var workspacePaths = el("textarea", { value: draft.codex.workspaces.join("\n") });
  workspacePaths.addEventListener("input", function () { draft.codex.workspaces = workspacePaths.value.split("\n"); });
  var projects = group("Codex 工作区", "每行填写一个本机文件夹的完整路径。用 ws 查看名称和短 ID。修改路径并保存后，刷新页面可设置各目录权限。", [
    workspacePaths,
    switchRow("列出这些目录已有的本机 Codex 会话", function () { return draft.codex.includeLocal; }, function (v) { draft.codex.includeLocal = v; }),
    switchRow("登录 Windows 时自动启动", function () { return draft.codex.startup; }, function (v) { draft.codex.startup = v; }),
  ]);
  var basic = group("QQ 邮箱", "使用 QQ 邮箱的 IMAP/SMTP 授权码。首次启动从新邮件开始。", [
    switchRow("启用少鵹", function () { return draft.enabled; }, function (v) { draft.enabled = v; }),
    bindText("smtp", "user", draft, "邮箱账号"),
    bindText("smtp", "pass", draft, "授权码", "password", "IMAP/SMTP 共用；只写入本机"),
    bindText("smtp", "fromName", draft, "发件显示名"),
    bindNumber("imap", "pollSeconds", draft, "轮询间隔(秒)", "15–3600"),
    bindNumber("imap", "tickTimeoutSeconds", draft, "单轮熔断线(秒)", "30–3600；休眠唤醒僵尸连接自愈用"),
  ]);

  /* 门禁 */
  if (!draft.smtp.user && !cache.config.operator.keyRotatedAt) {
    const transfer = el('button', { text: '从 DSH 少鵹导入邮箱与口令' });
    transfer.onclick = async function () {
      if (!confirm('将原版的 QQ 邮箱、授权码、白名单与口令摘要复制到本机 Codex 版。保存后页面会刷新。是否继续？')) return;
      const result = await request('/import-dsh', { method: 'POST' });
      if (result.ok) location.reload();
      else alert(result.data.error);
    };
    basic.appendChild(transfer);
  }
  var gateMsg = el("div", { class: "msg" });
  var keyBox = el("div", { class: "key", text: "" });
  keyBox.style.display = "none";
  var keyBtn = el("button", {
    text: "生成 / 轮换任务口令",
    on: { click: function () {
      keyBtn.disabled = true;
      request("/keygen", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then(function (res) {
        keyBtn.disabled = false;
        if (res.ok) {
          keyBox.textContent = "新口令（只显示这一次，立即保存）：\n  #k:" + res.data.key;
          keyBox.style.display = "";
          request("/config").then(function (r) { cache = r.data; renderStatus(); });
        } else { gateMsg.className = "msg err"; gateMsg.textContent = "生成失败：" + (res.data.error || res.status); }
      });
    } },
  });
  var gateGroup = group("门禁", "每行填写一个允许发指令的邮箱，与收信邮箱分开。回信时保留正文首行 #k:<口令>。", [
    el("div", { class: "row wide" }, [
      el("label", { text: "发件人白名单" }),
      (function () {
        var ta = el("textarea", { value: (draft.operator.allowFrom || []).join("\n") });
        ta.style.minHeight = "64px";
        ta.addEventListener("input", function () { draft.operator.allowFrom = ta.value.split("\n"); });
        return el("div", { class: "field" }, [ta]);
      })(),
    ]),
    el("div", { class: "row" }, [el("label", { text: "任务口令" }), el("div", { class: "field" }, [keyBtn, el("span", { class: "hint", text: "本机仅存 sha256；轮换后旧口令立即失效" })])]),
    keyBox, gateMsg,
  ]);

  /* 通知 */
  var quota = group("额度与重置预告", "启用少鵹后，每 2 分钟检查个人额度。5 小时和每周额度分别用尽、从用尽恢复时通知白名单首位，不受离开模式影响。发 quota 可查询。", [
    quotaStatus,
    switchRow("接收 Tibo 公开重置预告", function () { return draft.codex.resetForecast; }, function (v) { draft.codex.resetForecast = v; }),
    el("div", { class: "hint", text: "每 10 分钟查询 Codex Reset 和 AIHOT 的公开数据。首次只展示，后续新预告才发信。AIHOT 提供预测时段，Codex Reset 提供截至指定时间的重置概率。个人用量和邮箱留在本机。" }),
    bindNumber("codex", "resetLeadMinutes", draft, "个人重置提前量（分钟）", "0 关闭，建议 15，最多 240。仅提醒有用量的窗口。"),
  ]);
  var notify = group("离开模式与通知", "离开模式开启后额外发送回合通知和锁屏提醒。任务回执、结果与批复独立发送。", [
    switchRow("离开模式", function () { return draft.awayMode; }, function (v) { draft.awayMode = v; }),
    switchRow("启用通知", function () { return draft.notify.enabled; }, function (v) { draft.notify.enabled = v; }),
    el("div", { class: "row" }, [el("label", { text: "通知事件" }), el("div", { class: "field" }, [
      switchRow("回合结束", function () { return draft.notify.events.turnEnd; }, function (v) { draft.notify.events.turnEnd = v; }),
    ])]),
    el("div", { class: "row wide" }, [el("label", { text: "主题模板" }), (function () {
      var i = el("input", { type: "text", value: draft.notify.subjectTemplate || "" });
      i.style.maxWidth = "100%"; i.placeholder = "留空 = 默认「{图标} {会话} · {状态}」";
      i.addEventListener("input", function () { draft.notify.subjectTemplate = i.value; });
      return el("div", { class: "field" }, [i]);
    })()]),
    el("div", { class: "row wide" }, [el("label", { text: "正文模板" }), (function () {
      var t = el("textarea", { value: draft.notify.bodyTemplate || "" });
      t.placeholder = "留空 = 用内置详细模板（分回合结束/授权/提问三套）。填了就所有事件套同一份。";
      t.addEventListener("input", function () { draft.notify.bodyTemplate = t.value; });
      var dts = (cache.templates && cache.templates.defaults) || {};
      var applySel = el("select", {}, ["turnEnd", "approval", "question"].map(function (k) {
        return el("option", { text: { turnEnd: "回合结束", approval: "等待授权", question: "等待回答" }[k], value: k });
      }));
      var insertBtn = el("button", { text: "插入该默认模板", type: "button", title: "把选中的内置默认填进上面文本框，再改", on: { click: function () {
        var tpl = dts[applySel.value]; if (tpl) { t.value = tpl; draft.notify.bodyTemplate = tpl; }
      } } });
      return el("div", { class: "field", style: "flex-direction:column;align-items:stretch;gap:8px;" }, [
        t, el("div", { class: "field" }, [applySel, insertBtn]),
      ]);
    })()]),
    (cache.templates && cache.templates.placeholders && cache.templates.placeholders.length) ? el("details", {}, [
      el("summary", { class: "hint", text: "可用占位符说明（点开）" }),
      el("pre", { class: "hint", text: cache.templates.placeholders.join("\n"), style: "white-space:pre-wrap;margin:6px 0 0;line-height:1.7;" }),
    ]) : null,
  ]);

  /* 权限 */
  var exposure = group("权限 · 外发与会话档位", "off/titles/full 管正文外发；每行右侧下拉 = 该工作区邮件新建会话的 Codex 权限档位（沙箱+授权组合）。", [
    el("div", { class: "row" }, [el("label", { text: "默认档位" }), (function () {
      var s = el("select", {}, [
        el("option", { text: "off", value: "off" }), el("option", { text: "titles", value: "titles" }), el("option", { text: "full", value: "full" }),
      ]);
      s.value = draft.logExposure.default;
      s.addEventListener("change", function () { draft.logExposure.default = s.value; });
      return el("div", { class: "field" }, [s, el("span", { class: "hint", text: "令牌有效 " + (draft.logExposure.grantMinutes || 30) + " 分钟" })]);
    })()]),
  ]);
  (cache.workspaces || []).forEach(function (w) {
    var s = el("select", {}, [
      el("option", { text: "继承默认", value: "inherit" }),
      el("option", { text: "off", value: "off" }),
      el("option", { text: "titles", value: "titles" }),
      el("option", { text: "full", value: "full" }),
    ]);
    s.value = w.hasExposure ? w.exposure : "inherit";
    s.addEventListener("change", function () {
      delete draft.logExposure.workspaces[w.title];
      if (s.value === "inherit") delete draft.logExposure.workspaces[w.id];
      else draft.logExposure.workspaces[w.id] = s.value;
    });
    var pk = (cache.presets || []).length ? (cache.presets || []) : (w.permTier ? [{ value: w.permTier, name: w.permTier }] : []);
    if (pk.length) {
      var ps = el("select", {}, [el("option", { text: "默认 · workspace-write", value: "" })].concat(pk.map(function (o) {
        return el("option", { text: o.name || o.value, value: o.value });
      })));
      ps.value = w.permTier || "";
      ps.title = "新建会话的 Codex 权限档位（沙箱模式 + 授权策略的组合预设）";
      ps.addEventListener("change", function () {
        draft.permissions.byWorkspace = draft.permissions.byWorkspace || {};
        delete draft.permissions.byWorkspace[w.title];
        if (!ps.value) delete draft.permissions.byWorkspace[w.id];
        else draft.permissions.byWorkspace[w.id] = ps.value;
      });
      exposure.appendChild(el("div", { class: "wsrow" }, [el("span", { text: w.title || w.id }), s, ps]));
    } else {
      exposure.appendChild(el("div", { class: "wsrow" }, [el("span", { text: w.title || w.id }), s]));
    }
  });

  var exec = group("权限 · 执行", "留空时可以在以上所有工作区新建或续接任务。", [
    el("div", { class: "row wide" }, [el("label", { text: "可执行工作区" }), (function () {
      var ta = el("textarea", { value: (draft.exec.allowWorkspaces || []).join("\n") });
      ta.style.minHeight = "48px"; ta.placeholder = "每行一个工作区名称或短ID；留空 = 不限";
      ta.addEventListener("input", function () { draft.exec.allowWorkspaces = ta.value.split("\n"); });
      return el("div", { class: "field" }, [ta]);
    })()]),
    bindNumber("exec", "taskTimeoutMinutes", draft, "任务监视预算(分)"),
    switchRow("允许邮件 stop", function () { return draft.exec.allowStop; }, function (v) { draft.exec.allowStop = v; }),
  ]);

  var attach = group("附件", "来信附件落目标工作区 .shaoli/attachments/，可执行类型自动拦。", [
    switchRow("启用附件", function () { return draft.attachments.enabled; }, function (v) { draft.attachments.enabled = v; }),
    bindNumber("attachments", "maxFiles", draft, "单封数量"),
    el("div", { class: "row" }, [el("label", { text: "单文件大小(MB)" }), (function () {
      var i = el("input", { type: "number", value: String(Math.round((draft.attachments.maxBytes || 0) / 1024 / 1024)) });
      i.addEventListener("input", function () { draft.attachments.maxBytes = Number(i.value) * 1024 * 1024; });
      return el("div", { class: "field" }, [i]);
    })()]),
  ]);

  var wdGroup = group("锁屏看门狗", runtime.platform && runtime.platform !== "win32" ? "当前平台不是 Windows，看门狗不可用。" : "连续两次采样一致才认定边沿。", [
    switchRow("启用", function () { return draft.watchdog.enabled; }, function (v) { draft.watchdog.enabled = v; }),
    switchRow("锁屏时通知", function () { return draft.watchdog.onLock; }, function (v) { draft.watchdog.onLock = v; }),
    switchRow("解锁时通知", function () { return draft.watchdog.onUnlock; }, function (v) { draft.watchdog.onUnlock = v; }),
    bindNumber("watchdog", "pollSeconds", draft, "轮询间隔(秒)"),
  ]);

  var agentTool = group("Agent 工具与批复", "开启后 agent 可调用 shaoli_sendmail 给机主发信（收件人固定）；工具等待授权时发 yes/no 批复信，逾期自动拒绝。", [
    switchRow("启用发信工具", function () { return draft.agentTool.enabled; }, function (v) { draft.agentTool.enabled = v; }),
    bindNumber("agentTool", "maxPerSession", draft, "每会话上限(封)"),
    bindNumber("agentTool", "maxChars", draft, "正文上限(字符)"),
    switchRow("启用邮件批复（yes/no）", function () { return draft.exec.approvals.enabled !== false; }, function (v) { draft.exec.approvals.enabled = v; }),
    bindNumber("approvals", "tokenMinutes", { approvals: draft.exec.approvals }, "批复令牌有效期(分)"),
  ]);

  var limits = group("限速", null, [
    bindNumber("limits", "minIntervalSeconds", draft, "同类最小间隔(秒)"),
    bindNumber("limits", "maxPerMinute", draft, "每分钟最多发信"),
    bindNumber("limits", "bodyMaxChars", draft, "正文截断(字符)"),
    bindNumber("limits", "excerptChars", draft, "提问/回复摘录(字符)"),
    bindNumber("limits", "maxParts", draft, "长文分封上限(封)"),
  ]);

  /* 操作 */
  var saveBtn = el("button", { text: "保存设置" });
  var testBtn = el("button", { text: "发送测试邮件" });
  saveBtn.addEventListener("click", function () {
    saveBtn.disabled = true; say(null, "保存中……");
    request("/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ config: draft }) })
      .then(function (res) {
        if (res.ok) {
        cache = res.data;
        delete draft.smtp.pass;
        host.querySelector('input[type="password"]').value = "";
        renderStatus();
        say("ok", "已保存，立即生效。"); }
        else say("err", "保存失败：" + (res.data.error || res.status));
      }).catch(function (e) { say("err", "保存失败：" + e.message); })
      .finally(function () { saveBtn.disabled = false; });
  });
  testBtn.addEventListener("click", function () {
    testBtn.disabled = true; say(null, "正在用当前表单值（含未保存的）发测试信……");
    request("/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ config: draft }) })
      .then(function (res) {
        if (res.ok) say("ok", "已投递 → " + res.data.to);
        else say("err", "失败：" + (res.data.error || res.status));
      }).catch(function (e) { say("err", "失败：" + e.message); })
      .finally(function () { testBtn.disabled = false; });
  });

  host.appendChild(statusBox);
  host.appendChild(basic);
  host.appendChild(gateGroup);
  host.appendChild(projects);
  host.appendChild(quota);
  host.appendChild(notify);
  host.appendChild(exposure);
  host.appendChild(exec);
  host.appendChild(attach);
  host.appendChild(agentTool);
  host.appendChild(wdGroup);
  host.appendChild(limits);
  var bar = el("div", { class: "bottom" }, [msg, el("div", { class: "actions" }, [saveBtn, testBtn])]);
  host.appendChild(bar);
  window.setInterval(function () {
    request("/config").then(function (result) {
      if (result.ok) { cache = result.data; renderStatus(); }
    }).catch(function () { say("err", "已与后台断开。请双击 Start.vbs 重新启动。"); });
  }, 10000);
}


ensureCss('shaoli', CSS)
const panel = document.querySelector('#panel')
async function probe() {
  const line = document.querySelector('#login')
  line.textContent = '正在连接本机 Codex…'
  try {
    const res = await request('/probe', { method: 'POST' })
    const data = res.data
    line.textContent = data.plan ? 'ChatGPT ' + data.plan.toUpperCase() + ' · ' + data.models + ' 个模型' : data.error
  } catch { line.textContent = '后台已停止' }
}
document.querySelector('#probe').onclick = probe
document.querySelector('#quit').onclick = async () => {
  const result = await request('/quit', { method: 'POST' })
  if (!result.ok) return alert(result.data.error)
  document.body.textContent = '少鵹后台已退出。双击 Start.vbs 可重新启动。'
}
refresh().then(() => buildPanel(panel)).catch(err => { panel.textContent = '读取配置失败：' + err.message })
probe()
