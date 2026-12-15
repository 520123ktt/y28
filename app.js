const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

let TOKEN = localStorage.getItem("tk") || "";
let ME = null;
let S = { acc: null, cfg: null, targets: [], bets: [], logs: [], st: null, tick: null, authMode: "login", waitCmd: false };

function toast(msg, err) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast on" + (err ? " err" : "");
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.className = "toast" + (err ? " err" : "")), 2600);
}

async function pb(path, method = "GET", body) {
  const h = { "Content-Type": "application/json" };
  if (TOKEN) h["Authorization"] = TOKEN;
  const r = await fetch(path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  let j = null;
  try { j = await r.json(); } catch (e) {}
  if (!r.ok) {
    const msg = (j && (j.message || (j.data && Object.values(j.data)[0] && Object.values(j.data)[0].message))) || "出错了";
    throw new Error(msg);
  }
  return j || {};
}

const rec = (c) => `/api/collections/${c}/records`;

/* ---------------- 登录 ---------------- */
$$(".tl").forEach((b) =>
  b.addEventListener("click", () => {
    $$(".tl").forEach((x) => x.classList.remove("on"));
    b.classList.add("on");
    S.authMode = b.dataset.mode;
    $("#a-go").textContent = S.authMode === "reg" ? "注册并进入" : "登录";
    $("#a-err").textContent = "";
  })
);

$("#a-go").addEventListener("click", async () => {
  const u = $("#a-user").value.trim();
  const p = $("#a-pass").value;
  if (!u || !p) return ($("#a-err").textContent = "邮箱和密码都填一下");
  $("#a-go").disabled = true;
  try {
    if (S.authMode === "reg") {
      await pb(rec("users"), "POST", { email: u, password: p, passwordConfirm: p });
    }
    const j = await pb("/api/collections/users/auth-with-password", "POST", { identity: u, password: p });
    TOKEN = j.token;
    localStorage.setItem("tk", TOKEN);
    ME = j.record;
    await boot();
  } catch (e) {
    $("#a-err").textContent = /Failed|password|email/i.test(e.message) ? "邮箱或密码不对，注册的话密码至少 8 位" : e.message;
  } finally {
    $("#a-go").disabled = false;
  }
});

$("#a-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#a-go").click(); });

$("#btn-out").addEventListener("click", () => {
  localStorage.removeItem("tk");
  location.reload();
});

/* ---------------- 导航 ---------------- */
$$(".nv").forEach((b) =>
  b.addEventListener("click", () => {
    $$(".nv").forEach((x) => x.classList.remove("on"));
    b.classList.add("on");
    $$(".pane").forEach((p) => p.classList.remove("on"));
    $("#pane-" + b.dataset.tab).classList.add("on");
    if (b.dataset.tab === "admin") loadAdmin();
  })
);

/* ---------------- 启动 ---------------- */
async function boot() {
  try {
    if (!ME) {
      const j = await pb("/api/collections/users/auth-refresh", "POST");
      ME = j.record;
    }
  } catch (e) {
    localStorage.removeItem("tk");
    TOKEN = "";
    $("#auth").classList.remove("hide");
    $("#app").classList.add("hide");
    return;
  }
  $("#auth").classList.add("hide");
  $("#app").classList.remove("hide");
  await loadAll();
  if (!S.tick) S.tick = setInterval(tickDown, 1000);
  clearInterval(boot._p);
  boot._p = setInterval(refresh, 5000);
}

async function loadAll() {
  const [accounts, settings, targets, bets, logs, st] = await Promise.all([
    pb(rec("accounts") + "?perPage=1&sort=-created"),
    pb(rec("settings") + "?perPage=1&sort=-created"),
    pb(rec("targets") + "?perPage=20"),
    pb(rec("bets") + "?perPage=20"),
    pb(rec("runlogs") + "?perPage=50&sort=-created"),
    pb(rec("status") + "?perPage=1&sort=-created"),
  ]);
  S.acc = (accounts.items || [])[0] || null;
  S.cfg = (settings.items || [])[0] || null;
  S.targets = targets.items || [];
  S.bets = bets.items || [];
  S.logs = logs.items || [];
  S.st = (st.items || [])[0] || null;
  renderAll();
}

async function refresh() {
  try {
    const [accounts, settings, logs, st] = await Promise.all([
      pb(rec("accounts") + "?perPage=1&sort=-created"),
      pb(rec("settings") + "?perPage=1&sort=-created"),
      pb(rec("runlogs") + "?perPage=50&sort=-created"),
      pb(rec("status") + "?perPage=1&sort=-created"),
    ]);
    const acc = (accounts.items || [])[0] || null;
    const cfg = (settings.items || [])[0] || null;
    const changed =
      JSON.stringify(acc && [acc.status, acc.tg_name, acc.err, acc.code]) !== JSON.stringify(S.acc && [S.acc.status, S.acc.tg_name, S.acc.err, S.acc.code]) ||
      JSON.stringify(cfg && [cfg.enabled, cfg.cmd_state]) !== JSON.stringify(S.cfg && [S.cfg.enabled, S.cfg.cmd_state]);
    S.acc = acc;
    S.cfg = cfg;
    S.logs = logs.items || [];
    S.st = (st.items || [])[0] || null;
    renderAll(!changed);
    if (S.cfg && S.cfg.cmd_state === "done" && S.cfg.cmd_result && S.waitCmd) {
      S.waitCmd = false;
      showRes(JSON.parse(S.cfg.cmd_result || "[]"));
      await pb(rec("settings") + "/" + S.cfg.id, "PATCH", { cmd_state: "seen", cmd: "" });
      toast("跑完了");
    }
  } catch (e) {}
}

const L = () => JSON.parse(localStorage.getItem("lbl") || "{}");

function renderAll(soft) {
  $("#who-name").textContent = ME.email.split("@")[0];
  $("#ava").textContent = ME.email.slice(0, 1);

  const a = S.acc;
  let sub = "未连号";
  if (a) {
    sub = { ok: (a.tg_name || "已连号") + (a.tg_uname ? " @" + a.tg_uname : ""), code_sent: "等验证码",
      need_password: "等二级密码", start: "正在连", error: a.err || "出错了", none: "未连号" }[a.status] || "未连号";
  }
  $("#who-sub").textContent = sub;

  const on = !!(S.cfg && S.cfg.enabled);
  const pill = $("#run-pill");
  pill.textContent = on ? "跑着呢" : "未启动";
  pill.className = "pill" + (on ? " on" : "");

  if (S.st) {
    $("#round-no").textContent = "期号 " + (S.st.round || "—");
    const lastNbr = S.st.last_nbr ?? S.st.last_num;
    $("#last-res").textContent = lastNbr != null && lastNbr !== ""
      ? "上期 " + lastNbr + " " + (S.st.last_combo || "")
      : "上期 —";
  }

  const sw = $("#sw");
  sw.setAttribute("aria-pressed", on ? "true" : "false");
  const lead = (S.cfg && S.cfg.lead) || 40;
  const mode = (S.cfg && S.cfg.mode) || "round";
  $("#sw-desc").textContent = on
    ? mode === "round" ? "每期提前 " + lead + " 秒自动打" : "每 " + ((S.cfg && S.cfg.interval) || 210) + " 秒打一次"
    : "关着，不会自动打";
  if (document.activeElement !== $("#c-lead")) $("#c-lead").value = lead;
  if (document.activeElement !== $("#c-mode")) $("#c-mode").value = mode;
  if (document.activeElement !== $("#c-interval")) $("#c-interval").value = (S.cfg && S.cfg.interval) || 210;
  $("#iv-wrap").classList.toggle("hide", mode !== "interval");

  renderTg();
  if (!soft) {
    renderBets();
    $("#targets").value = S.targets.map((t) => t.target).join("\n");
  }
  renderLogs();
}

function tickDown() {
  if (!S.st || !S.st.next_ts) return;
  let s = Math.max(0, Math.round(S.st.next_ts - Date.now() / 1000));
  $("#cd").textContent = String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
  // round 模式的 210 是单期时长；interval 模式按配置的间隔做分母
  const span = (S.cfg && S.cfg.mode === "interval")
    ? Math.max(30, Math.min(3600, (S.cfg && S.cfg.interval) || 210))
    : 210;
  $("#ring-bar").style.strokeDashoffset = String(119.4 * (1 - Math.min(1, s / span)));
}

/* ---------------- 账号 ---------------- */
function renderTg() {
  const box = $("#tg-box");
  const a = S.acc;
  const st = a ? a.status : "none";

  if (st === "ok") {
    box.innerHTML = `
      <div class="tg-line"><span class="dot ok"></span>
        <div class="txt"><b>${esc(a.tg_name || a.tg_uname || "已连号")}</b>
        <span>${esc(a.tg_uname ? "@" + a.tg_uname : a.phone || "")} · 已连接</span></div>
        <button class="ghost small" id="tg-off">断开</button></div>
      <p class="d">这个号现在替你发注单。要换号就断开，重新连一个新的。</p>`;
    $("#tg-off").onclick = async () => {
      if (!confirm("断开后自动下注会停，确定？")) return;
      await pb(rec("accounts") + "/" + a.id, "PATCH", { status: "logout", enabled: false });
      if (S.cfg) await pb(rec("settings") + "/" + S.cfg.id, "PATCH", { enabled: false });
      toast("已断开");
      loadAll();
    };
    return;
  }

  if (st === "start" || st === "code_sent" || st === "need_password") {
    const needPw = st === "need_password";
    const waiting = st === "start";
    box.innerHTML = `
      <p class="d">${waiting ? "正在跟 Telegram 要验证码，几秒后这一步会变。" :
        needPw ? "这个号开了二级验证，输入你的二级密码。" :
        "验证码已经发到你的 TG 上了（官方那个号发来的 5 位数字）。"}</p>
      ${waiting ? "" : `<label class="field mt"><span>${needPw ? "二级密码" : "验证码"}</span>
        <input id="tg-code" type="${needPw ? "password" : "text"}" placeholder="${needPw ? "两步验证密码" : "12345"}" autocomplete="one-time-code"></label>
      <button class="btn primary wide" id="tg-code-go">${needPw ? "确认密码" : "确认验证码"}</button>`}
      ${a.err ? `<div class="err">${esc(a.err)}</div>` : ""}
      <button class="btn ghost wide" id="tg-reset">重新填账号信息</button>`;
    if (!waiting) {
      $("#tg-code-go").onclick = async () => {
        const v = $("#tg-code").value.trim();
        if (!v) return toast("先填一下", true);
        await pb(rec("accounts") + "/" + a.id, "PATCH", needPw ? { password: v, err: "" } : { code: v, err: "" });
        toast("收到，正在验证…");
        setTimeout(refresh, 1500);
      };
    }
    $("#tg-reset").onclick = async () => {
      await pb(rec("accounts") + "/" + a.id, "PATCH", { status: "none", code: "", password: "", err: "" });
      loadAll();
    };
    return;
  }

  box.innerHTML = `
    <p class="d">填你自己的账号信息。这些只存在这个站点的数据库里，别人看不到。</p>
    <div class="grid2 mt">
      <label class="field"><span>api_id</span><input id="tg-api" placeholder="1234567" value="${esc((a && a.api_id) || "")}"></label>
      <label class="field"><span>api_hash</span><input id="tg-hash" placeholder="32 位字符串"></label>
    </div>
    <label class="field"><span>手机号（带国家码）</span><input id="tg-phone" placeholder="+8613800138000" value="${esc((a && a.phone) || "")}"></label>
    ${a && a.err ? `<div class="err">${esc(a.err)}</div>` : ""}
    <button class="btn primary wide" id="tg-start">获取验证码</button>
    <p class="d mt">api_id / api_hash 在 my.telegram.org → API development tools 里拿。</p>`;
  $("#tg-start").onclick = async () => {
    const api_id = $("#tg-api").value.trim();
    const api_hash = $("#tg-hash").value.trim();
    const phone = $("#tg-phone").value.trim();
    if (!api_id || !api_hash || !phone) return toast("三项都填一下", true);
    $("#tg-start").disabled = true;
    try {
      const body = { api_id, api_hash, phone, status: "start", code: "", password: "", err: "" };
      if (a) await pb(rec("accounts") + "/" + a.id, "PATCH", body);
      else await pb(rec("accounts"), "POST", { ...body, user: ME.id });
      toast("正在要验证码…");
      setTimeout(loadAll, 2000);
    } catch (e) { toast(e.message, true); }
    finally { $("#tg-start").disabled = false; }
  };
}

/* ---------------- 注单 ---------------- */
function renderBets() {
  const wrap = $("#bet-rows");
  wrap.innerHTML = "";
  if (!S.bets.length) S.bets = [{ play: "大", amount: 100, template: "", _new: true }];
  S.bets.forEach((b, i) => wrap.appendChild(betRow(b, i)));
}

function betRow(b, i) {
  const d = document.createElement("div");
  d.className = "bet-row";
  d.innerHTML = `
    <input class="p" placeholder="玩法 大" value="${esc(b.play || "")}">
    <input class="a" type="number" min="0" placeholder="金额" value="${b.amount || 0}">
    <input class="tp" placeholder="原样文本（可空）" value="${esc(b.template || "")}">
    <button title="删掉">×</button>`;
  d.querySelector(".p").oninput = (e) => (b.play = e.target.value);
  d.querySelector(".a").oninput = (e) => (b.amount = parseInt(e.target.value || "0", 10) || 0);
  d.querySelector(".tp").oninput = (e) => (b.template = e.target.value);
  d.querySelector("button").onclick = () => { S.bets.splice(i, 1); renderBets(); };
  return d;
}

$("#add-bet").onclick = () => {
  if (S.bets.length >= 8) return toast("最多 8 条", true);
  S.bets.push({ play: "", amount: 100, template: "", _new: true });
  renderBets();
};

$("#save-bets").onclick = async () => {
  try {
    for (const b of S.bets.filter((x) => x.id)) await pb(rec("bets") + "/" + b.id, "DELETE");
    for (const b of S.bets) {
      if (!(b.play || "").trim() && !(b.template || "").trim()) continue;
      await pb(rec("bets"), "POST", { user: ME.id, play: (b.play || "").slice(0, 32), amount: b.amount || 0, template: (b.template || "").slice(0, 80) });
    }
    toast("注单存好了");
    await loadAll();
  } catch (e) { toast(e.message, true); }
};

/* ---------------- 群 ---------------- */
$("#save-targets").onclick = async () => {
  try {
    for (const t of S.targets) await pb(rec("targets") + "/" + t.id, "DELETE");
    const lines = $("#targets").value.replace(/，/g, "\n").split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 10);
    for (const t of lines) await pb(rec("targets"), "POST", { user: ME.id, target: t.slice(0, 120) });
    toast("存好了，共 " + lines.length + " 个群");
    await loadAll();
  } catch (e) { toast(e.message, true); }
};

/* ---------------- 设置 ---------------- */
$("#c-mode").onchange = () => $("#iv-wrap").classList.toggle("hide", $("#c-mode").value !== "interval");
$("#save-cfg").onclick = () => saveCfg($("#sw").getAttribute("aria-pressed") === "true");
$("#sw").onclick = () => saveCfg($("#sw").getAttribute("aria-pressed") !== "true");

async function saveCfg(on) {
  if (on && (!S.acc || S.acc.status !== "ok")) return toast("先把账号连上", true);
  if (on && (!S.targets.length || !S.bets.filter((b) => b.id).length)) return toast("先保存注单和目标群", true);
  const body = {
    enabled: on,
    mode: $("#c-mode").value,
    lead: Math.max(5, Math.min(180, parseInt($("#c-lead").value || "40", 10))),
    interval: Math.max(30, Math.min(3600, parseInt($("#c-interval").value || "210", 10))),
  };
  try {
    if (S.cfg) await pb(rec("settings") + "/" + S.cfg.id, "PATCH", body);
    else await pb(rec("settings"), "POST", { ...body, user: ME.id });
    toast(on ? "开跑了 🔥" : "已停");
    await loadAll();
  } catch (e) { toast(e.message, true); }
}

/* ---------------- 试打 ---------------- */
function showRes(list) {
  const box = $("#test-out");
  if (!list || !list.length) return (box.innerHTML = '<p class="d">没东西可打，先填注单和群。</p>');
  box.innerHTML = list.map((r) => `<div class="tres"><span class="s ${r.status}">${
    r.status === "ok" ? "已发" : r.status === "dry" ? "正常" : "失败"
  }</span><div><b>${esc(r.text)}</b> → ${esc(r.target)}${r.err ? '<span class="e">' + esc(r.err) + "</span>" : ""}</div></div>`).join("");
}

async function sendCmd(kind) {
  if (!S.acc || S.acc.status !== "ok") return toast("账号还没连上", true);
  if (!S.targets.length || !S.bets.length) return toast("先填注单和目标群并保存", true);
  try {
    if (!S.cfg) await pb(rec("settings"), "POST", { user: ME.id, enabled: false, cmd: kind, cmd_state: "pending" });
    else await pb(rec("settings") + "/" + S.cfg.id, "PATCH", { cmd: kind, cmd_state: "pending", cmd_result: "" });
    S.waitCmd = true;
    toast("跑着呢，几秒出结果…");
    setTimeout(refresh, 2500);
  } catch (e) { toast(e.message, true); }
}

$("#btn-dry").onclick = () => sendCmd("test");
$("#btn-run").onclick = () => { if (confirm("会真的往群里发一次注单，确定？")) sendCmd("run"); };

/* ---------------- 日志 ---------------- */
function renderLogs() {
  const box = $("#logs");
  if (!S.logs.length) { box.innerHTML = '<p class="d">还没有记录。</p>'; return; }
  box.innerHTML = S.logs.map((l) => {
    const cls = l.status === "ok" ? "ok" : l.status === "dry" ? "dry" : "fail";
    const word = l.status === "ok" ? "发出" : l.status === "dry" ? "试打" : "失败";
    return `<div class="logi"><div class="tm">${esc(l.ts)}</div><div class="bd">
      <span class="tag ${cls}">${word}</span><b>${esc(l.text)}</b> → ${esc(l.target)}
      <span style="color:#6d7a8d"> ${esc(l.round_key)}</span>
      ${l.err ? '<span class="e">' + esc(l.err) + "</span>" : ""}</div></div>`;
  }).join("");
}

$("#clear-logs").onclick = async () => {
  for (const l of S.logs) await pb(rec("runlogs") + "/" + l.id, "DELETE");
  S.logs = [];
  renderLogs();
  toast("清空了");
};

/* ---------------- 管理 ---------------- */
async function loadAdmin() {
  $("#admin-list").innerHTML = '<p class="d">这个站每个账号互相独立，只能看到自己的数据。</p>';
}

/* ---------------- 工具 ---------------- */
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

boot();
