import {
  SUBJ, SK, STATUS, WEIGHT, INTERVALS, REASONS, TAGS_BY_SUBJ, CTRL_TAGS,
  THEMES, QUOTES, DEFAULT_SCHOOL_LINES, KB, DEFAULT_SETTINGS
} from "./data.js";
import { DB } from "./db.js";
import { getSyncCfg, saveSyncCfg, getSyncState, syncNow, initAutoSync } from "./sync.js";

const $ = (sel, root = document) => root.querySelector(sel);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => {
  const dt = new Date(d + "T00:00:00");
  dt.setDate(dt.getDate() + n);
  return dt.toISOString().slice(0, 10);
};
const daysBetween = (a, b) => Math.ceil((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);

const ui = {
  view: "home",
  qaSubj: "ctrl",
  kbSubj: "ctrl",
  kbFilter: "all",
  kbSearch: "",
  mSubj: "all",
  mTag: "all",
  mOnlyTodo: false,
  examSubj: "ctrl",
  timerTick: null,
  photoCache: new Map()
};

function S() {
  const s = DB.get("meta", "settings");
  return s ? { ...DEFAULT_SETTINGS, ...s, targets: { ...DEFAULT_SETTINGS.targets, ...(s.targets || {}) } } : { ...DEFAULT_SETTINGS };
}

function saveS(patch) {
  DB.put("meta", { ...S(), ...patch, id: "settings" });
}

function applyTheme() {
  const t = THEMES[S().theme] || THEMES.neu;
  const r = document.documentElement.style;
  r.setProperty("--pri", t.primary);
  r.setProperty("--acc", t.accent);
  r.setProperty("--paper", t.paper);
  r.setProperty("--hl", t.hl);
  r.setProperty("--hero-bg", t.heroBg || "url('../assets/bg-neu.jpg')");
}

function toast(msg) {
  const el = $("#toast");
  el.innerHTML = `<div class="toast">${esc(msg)}</div>`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.innerHTML = ""; }, 2600);
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

// ==================== 知识库与统计计算 ====================
function allKps(subj) {
  const base = (subj ? [subj] : SK).flatMap(s => KB[s].flatMap(c => c.kps));
  const custom = DB.all("customKp").filter(k => !subj || k.subj === subj).map(k => ({ ...k, custom: true }));
  return base.concat(custom);
}

function prog(id) {
  return DB.get("progress", id) || { id, status: 0, reps: 0 };
}

function setKpStatus(id, status) {
  const old = prog(id);
  const reps = status === 3 ? (old.reps || 0) + 1 : status === 2 ? 0 : (old.reps || 0);
  const iv = INTERVALS[Math.min(reps, INTERVALS.length - 1)];
  const nextReview = status === 0 ? "" : addDays(today(), status === 2 ? 1 : iv);
  DB.put("progress", { id, status, reps, nextReview });
}

function subjMastery(s) {
  const kps = allKps(s);
  if (!kps.length) return { pct: 0, weak: 0, mastered: 0, total: 0 };
  let wt = 0, got = 0, weak = 0, mastered = 0;
  for (const k of kps) {
    const w = k.hf ? 2 : 1;
    const st = prog(k.id).status || 0;
    wt += w;
    got += w * WEIGHT[st];
    if (st === 2) weak++;
    if (st === 3) mastered++;
  }
  return { pct: Math.round((got / wt) * 100), weak, mastered, total: kps.length };
}

function dueReviews() {
  const t = today();
  const kps = allKps().filter(k => {
    const p = prog(k.id);
    return p.status !== 0 && p.nextReview && p.nextReview <= t;
  });
  const ms = DB.all("mistakes").filter(m => !m.mastered && (!m.nextReview || m.nextReview <= t));
  return { kps, ms, count: kps.length + ms.length };
}

function minutesByDate() {
  const map = {};
  for (const s of DB.all("sessions")) {
    map[s.date] = (map[s.date] || 0) + (Number(s.minutes) || 0);
  }
  return map;
}

function weekMinutes() {
  const d = new Date();
  const day = d.getDay() || 7;
  const mon = addDays(today(), -(day - 1));
  return DB.all("sessions").filter(s => s.date >= mon).reduce((a, b) => a + (Number(b.minutes) || 0), 0);
}

// ==================== 番茄钟状态 ====================
function tState() {
  return DB.get("meta", "timer") || { id: "timer", mode: 25, subj: "ctrl", running: false, acc: 0, startedAt: 0, todoId: "" };
}

function tElapsed(t) {
  return t.acc + (t.running && t.startedAt ? Math.floor((Date.now() - t.startedAt) / 1000) : 0);
}

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(s / 60)).padStart(2, "0");
  const r = String(s % 60).padStart(2, "0");
  return `${m}:${r}`;
}

function startTimerTick() {
  clearInterval(ui.timerTick);
  ui.timerTick = setInterval(() => {
    const t = tState();
    if (!t.running) return;
    const el = $("#timerClock");
    if (!el) return;
    const elapsed = tElapsed(t);
    if (t.mode > 0) {
      const left = t.mode * 60 - elapsed;
      if (left <= 0) {
        finishTimer();
        return;
      }
      el.textContent = formatClock(left);
    } else {
      el.textContent = formatClock(elapsed);
    }
  }, 500);
}

function finishTimer() {
  const t = tState();
  const sec = tElapsed(t);
  const mins = Math.max(1, Math.round(sec / 60));
  if (sec >= 30) {
    DB.put("sessions", { subj: t.subj, date: today(), minutes: mins, todoId: t.todoId || "" });
    toast(`已记录 ${SUBJ[t.subj].name} 专注 ${mins} 分钟`);
  }
  DB.put("meta", { ...t, running: false, acc: 0, startedAt: 0, todoId: "" });
  render();
}

// ==================== 视图渲染 ====================
const NAVS = [
  { id: "home", label: "总览", short: "总览", icon: "📊" },
  { id: "today", label: "今日与番茄", short: "番茄", icon: "⏱️" },
  { id: "kb", label: "085406 知识库", short: "知识库", icon: "📘" },
  { id: "mistakes", label: "错题与打印", short: "错题", icon: "🖨️" },
  { id: "exams", label: "套卷与分数线", short: "套卷", icon: "🎯" },
  { id: "stats", label: "统计与周报", short: "统计", icon: "📈" },
  { id: "settings", label: "设置与备份", short: "设置", icon: "⚙️" }
];

function renderNav() {
  const t = THEMES[S().theme] || THEMES.neu;
  $("#sidebar").innerHTML = `
    <div class="brand">
      <img src="icon.svg" alt="085406" />
      <div>
        <b>控制工程工作台</b>
        <small>${esc(t.school)}</small>
      </div>
    </div>
    ${NAVS.map(n => `<button class="nav-btn ${ui.view === n.id ? "on" : ""}" data-nav="${n.id}"><span>${n.icon}</span><span>${n.label}</span></button>`).join("")}
    <div class="side-foot">
      <div>同步：${esc(getSyncState().status)}${getSyncState().lastSyncAt ? ` (${esc(getSyncState().lastSyncAt)})` : ""}</div>
      <div style="margin-top:4px"><button class="btn sm" style="width:100%" data-act="syncNowBtn">🔄 立即同步</button></div>
    </div>
  `;
  $("#mHeader").innerHTML = `
    <div class="mh-left">
      <img src="icon.svg" alt="085406" />
      <b>${esc(t.school)}</b>
    </div>
    <div class="mh-acts">
      <button class="btn sm" data-act="syncNowBtn" title="同步">🔄 同步</button>
      <button class="btn sm ${ui.view === "settings" ? "pri" : ""}" data-nav="settings" title="设置">⚙️</button>
    </div>
  `;
  $("#tabbar").innerHTML = NAVS.slice(0, 6).map(n =>
    `<button class="${ui.view === n.id ? "on" : ""}" data-nav="${n.id}"><span class="ic">${n.icon}</span><span>${n.short}</span></button>`
  ).join("");
}

function viewHome() {
  const s = S();
  const t = THEMES[s.theme] || THEMES.neu;
  const days = daysBetween(today(), s.examDate);
  const minsToday = minutesByDate()[today()] || 0;
  const tds = DB.all("todos").filter(x => x.date === today());
  const tdDone = tds.filter(x => x.done).length;
  const due = dueReviews();
  const wMins = weekMinutes();
  const totalTarget = SK.reduce((a, k) => a + (Number(s.targets[k]) || 0), 0);

  return `
    <div class="hero">
      <div>
        <div class="tag">085406 控制工程 · ${esc(s.targetSchool)}</div>
        <h2>${days > 0 ? `距离初试还有 ${days} 天` : "初试冲刺阶段"}</h2>
        <div class="motto">${esc(t.motto)} · 目标总分 ${totalTarget} 分</div>
      </div>
      <div class="hero-count">
        <div class="big">${days > 0 ? days : 0}<span style="font-size:1rem"> 天</span></div>
        <small>初试日期：${esc(s.examDate)}</small>
      </div>
    </div>

    <div class="grid-4" style="margin-bottom:16px">
      <div class="kpi"><div class="k">今日专注</div><div class="v">${minsToday} <span class="small muted">/ ${s.dailyMinutes}m</span></div></div>
      <div class="kpi"><div class="k">今日待办</div><div class="v">${tdDone} <span class="small muted">/ ${tds.length}</span></div></div>
      <div class="kpi"><div class="k">到期复习</div><div class="v">${due.count} <span class="small muted">项</span></div></div>
      <div class="kpi"><div class="k">本周累计</div><div class="v">${(wMins / 60).toFixed(1)} <span class="small muted">小时</span></div></div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head">
          <h2>四科复习掌握度</h2>
          <button class="btn sm" data-nav="kb">去标记考点 →</button>
        </div>
        ${SK.map(k => {
          const st = subjMastery(k);
          return `
            <div style="margin-bottom:12px">
              <div class="row sp small" style="margin-bottom:4px">
                <span><span class="sdot" style="background:${SUBJ[k].color}"></span><b>${SUBJ[k].name}</b>（满分 ${SUBJ[k].full}）</span>
                <span class="muted">掌握 ${st.mastered}/${st.total} · 薄弱 ${st.weak} · <b>${st.pct}%</b></span>
              </div>
              <div class="bar"><i style="width:${st.pct}%;background:${SUBJ[k].color}"></i></div>
            </div>
          `;
        }).join("")}
      </div>

      <div class="quick-banner">
        <div class="card-head">
          <h2>快速行动</h2>
          <button class="btn sm pri" data-act="newMistake">+ 拍错题</button>
        </div>
        <div class="chips" style="margin-bottom:12px">
          ${SK.map(k => `<button class="chip ${ui.qaSubj === k ? "on" : ""}" data-act="qaSubj" data-s="${k}">${SUBJ[k].name}</button>`).join("")}
        </div>
        <div class="row" style="margin-bottom:12px">
          <button class="btn sm" data-act="quickTodo" data-t="${SUBJ[ui.qaSubj].name} 刷题 45 分钟">+ 添加 45m 刷题待办</button>
          <button class="btn sm" data-act="quickStartTimer">▶ 立即开启 ${SUBJ[ui.qaSubj].name} 番茄钟</button>
        </div>
        <div class="small muted">
          到期复习提醒：薄弱/到期考点 <b>${due.kps.length}</b> 个，到期错题 <b>${due.ms.length}</b> 道。
          <a href="#" data-nav="mistakes" style="color:var(--pri);font-weight:600">前往错题本二刷 →</a>
        </div>
      </div>
    </div>
  `;
}

function viewToday() {
  const t = tState();
  const elapsed = tElapsed(t);
  const display = t.mode > 0 ? formatClock(t.mode * 60 - elapsed) : formatClock(elapsed);
  const tds = DB.all("todos").filter(x => x.date === today()).sort((a, b) => Number(a.done) - Number(b.done));

  return `
    <div class="page-head">
      <div><h1>今日待办与番茄钟</h1><div class="sub">${today()} · 专注自动计入各科学习时长</div></div>
    </div>
    <div class="grid-2">
      <div class="card ${t.running ? "focus-banner" : ""}">
        <div class="card-head">
          <h2>番茄钟</h2>
          <div class="chips">
            ${[25, 45, 60, 0].map(m => `<button class="chip ${t.mode === m ? "on" : ""}" data-act="tmMode" data-m="${m}">${m === 0 ? "正计时" : m + "m"}</button>`).join("")}
          </div>
        </div>
        <div class="timer-box">
          <div class="chips" style="justify-content:center;margin-bottom:8px">
            ${SK.map(k => `<button class="chip ${t.subj === k ? "on" : ""}" data-act="tmSubj" data-s="${k}">${SUBJ[k].name}</button>`).join("")}
          </div>
          <div id="timerClock" class="timer-clock">${display}</div>
          <div class="row" style="justify-content:center">
            ${t.running
              ? `<button class="btn acc" data-act="tmPause">⏸ 暂停</button>`
              : `<button class="btn pri" data-act="tmStart">▶ 开始专注</button>`}
            <button class="btn" data-act="tmFinish">✓ 结束并记录</button>
            <button class="btn" data-act="tmReset">重置</button>
          </div>
        </div>
        <div style="border-top:1px dashed rgba(148,163,184,0.4);padding-top:10px;margin-top:8px" class="row sp small">
          <span>手动补录时长：</span>
          <div class="row">
            <input type="number" id="manMin" placeholder="分钟" style="width:82px;padding:4px 8px" min="1" />
            <button class="btn sm" data-act="manAdd">补录到 ${SUBJ[t.subj].short}</button>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>今日待办 (${tds.filter(x => x.done).length}/${tds.length})</h2></div>
        <div class="row" style="margin-bottom:12px">
          <select id="todoSubj" style="width:110px">
            ${SK.map(k => `<option value="${k}" ${ui.qaSubj === k ? "selected" : ""}>${SUBJ[k].name}</option>`).join("")}
          </select>
          <input type="text" id="todoText" placeholder="例如：839 根轨迹绘制八大法则练习 5 题" style="flex:1;min-width:160px" />
          <button class="btn pri" data-act="todoAdd">添加</button>
        </div>
        ${tds.length ? tds.map(x => `
          <div class="todo-row ${x.done ? "done" : ""}">
            <input type="checkbox" ${x.done ? "checked" : ""} data-act="todoToggle" data-id="${x.id}" />
            <span class="pill" style="color:${SUBJ[x.subj]?.color || "#333"}">${SUBJ[x.subj]?.short || "其他"}</span>
            <span class="tt">${esc(x.title)}</span>
            ${!x.done ? `<button class="btn sm" data-act="todoPlay" data-id="${x.id}">▶</button>` : ""}
            <button class="btn sm danger" data-act="todoDel" data-id="${x.id}">删</button>
          </div>
        `).join("") : `<div class="muted small" style="padding:18px 0;text-align:center">今天还没有待办，先列 2-3 件最核心的任务吧。</div>`}
      </div>
    </div>
  `;
}

function viewKB() {
  const s = ui.kbSubj;
  const kps = allKps(s);
  const st = subjMastery(s);
  const q = ui.kbSearch.trim().toLowerCase();

  // 按 part -> ch 分组
  const chapters = KB[s].map(c => ({ ...c, kps: [...c.kps] }));
  const custom = DB.all("customKp").filter(k => k.subj === s);
  if (custom.length) {
    chapters.push({ id: `${s}_custom`, part: "自定义补充", name: "个人补充考点", kps: custom });
  }

  return `
    <div class="page-head">
      <div><h1>085406 专属知识库</h1><div class="sub">数二 / 英二 / 政治 / 控制工程（自动控制原理 + 现代控制基础）</div></div>
      <button class="btn pri" data-act="newKp">+ 添加自定义考点</button>
    </div>

    <div class="card">
      <div class="row sp" style="margin-bottom:12px">
        <div class="chips">
          ${SK.map(k => `<button class="chip ${s === k ? "on" : ""}" data-act="kbSubj" data-s="${k}">${SUBJ[k].name}</button>`).join("")}
        </div>
        <div class="row">
          <input type="search" id="kbSearch" value="${esc(ui.kbSearch)}" placeholder="搜索考点，如：梅森、Bode、中值定理" style="width:230px" />
        </div>
      </div>
      <div class="row sp small" style="margin-bottom:10px">
        <div class="chips">
          ${[["all", "全部"], ["0", "未学"], ["1", "学过"], ["2", "薄弱"], ["3", "掌握"]].map(([v, l]) =>
            `<button class="chip ${ui.kbFilter === v ? "on" : ""}" data-act="kbFilter" data-v="${v}">${l}</button>`
          ).join("")}
        </div>
        <span class="muted">当前掌握度：<b>${st.pct}%</b>（共 ${kps.length} 考点，薄弱 ${st.weak} 个）</span>
      </div>
    </div>

    ${chapters.map(ch => {
      const list = ch.kps.filter(k => {
        const pst = String(prog(k.id).status || 0);
        if (ui.kbFilter !== "all" && pst !== ui.kbFilter) return false;
        if (q && !k.name.toLowerCase().includes(q) && !ch.name.toLowerCase().includes(q)) return false;
        return true;
      });
      if (!list.length) return "";
      return `
        <div class="card">
          <div class="card-head">
            <h2><span class="small muted">${esc(ch.part)} · </span>${esc(ch.name)}</h2>
            <span class="small muted">${list.length} 项</span>
          </div>
          ${list.map(k => {
            const p = prog(k.id);
            return `
              <div class="kp-row">
                <div>
                  ${k.hf ? `<span class="pill" style="color:#d97706;margin-right:4px">高频</span>` : ""}
                  <span>${esc(k.name)}</span>
                </div>
                <div class="st-btns">
                  ${STATUS.map((lbl, idx) => `<button class="${(p.status || 0) === idx ? `on s${idx}` : ""}" data-act="kpSet" data-id="${k.id}" data-st="${idx}">${lbl}</button>`).join("")}
                </div>
              </div>
            `;
          }).join("")}
        </div>
      `;
    }).join("") || `<div class="card muted" style="text-align:center">没有匹配的知识点</div>`}
  `;
}

function tagsForSubj(s) {
  const base = s && s !== "all" ? (TAGS_BY_SUBJ[s] || []) : CTRL_TAGS;
  const used = DB.all("mistakes")
    .filter(m => (!s || s === "all" || m.subj === s) && m.tag)
    .map(m => m.tag);
  return Array.from(new Set([...base, ...used]));
}

function getFilteredMistakes() {
  return DB.all("mistakes").filter(m => {
    if (ui.mSubj !== "all" && m.subj !== ui.mSubj) return false;
    if (ui.mTag !== "all" && m.tag !== ui.mTag) return false;
    if (ui.mOnlyTodo && m.mastered) return false;
    return true;
  }).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function viewMistakes() {
  const list = getFilteredMistakes();
  return `
    <div class="page-head">
      <div><h1>错题本与 A4 PDF 打印</h1><div class="sub">拍照录题 · 标注控制工程题型 · 一键排版 A4 纸打印二刷</div></div>
      <div class="row">
        <button class="btn acc" data-act="exportPDF">🖨️ 导出当前筛选 A4 PDF (${list.length}题)</button>
        <button class="btn pri" data-act="newMistake">+ 录入一道错题</button>
      </div>
    </div>

    <div class="card">
      <div class="row sp">
        <div class="chips">
          <button class="chip ${ui.mSubj === "all" ? "on" : ""}" data-act="mSubj" data-s="all">全部科目</button>
          ${SK.map(k => `<button class="chip ${ui.mSubj === k ? "on" : ""}" data-act="mSubj" data-s="${k}">${SUBJ[k].name}</button>`).join("")}
        </div>
        <div class="row">
          <select id="mTagSel" style="width:205px">
            <option value="all">全部题型标签</option>
            ${tagsForSubj(ui.mSubj).map(t => `<option value="${esc(t)}" ${ui.mTag === t ? "selected" : ""}>${esc(t)}</option>`).join("")}
          </select>
          <label class="row small" style="cursor:pointer">
            <input type="checkbox" id="mOnlyTodo" ${ui.mOnlyTodo ? "checked" : ""} /> 仅看未掌握
          </label>
        </div>
      </div>
    </div>

    ${list.length ? `
      <div class="mgrid">
        ${list.map(m => {
          const thumb = m.photoId ? ui.photoCache.get(m.photoId) : "";
          return `
            <div class="mcard">
              ${m.photoId ? (thumb ? `<img class="thumb" src="${thumb}" data-act="zoomImg" data-pid="${m.photoId}" alt="错题图" />` : `<div class="thumb" style="display:grid;place-items:center;height:140px;background:#f1f5f9">加载图片中...</div>`) : ""}
              <div class="body">
                <div class="row sp">
                  <span class="pill" style="color:${SUBJ[m.subj]?.color || "#333"}">${SUBJ[m.subj]?.name || ""}</span>
                  <span class="small muted">${m.mastered ? "✅ 已掌握" : `待重做 (${m.doneCount || 0}/${m.redoTarget || 2}刷)`}</span>
                </div>
                <b>${esc(m.title || "未命名错题")}</b>
                <div class="small muted">
                  ${m.tag ? `标签：${esc(m.tag)} · ` : ""}错因：${esc(m.reason || "未标注")}
                </div>
                ${m.note ? `<div class="small" style="background:#f8fafc;padding:6px 8px;border-radius:6px">${esc(m.note)}</div>` : ""}
              </div>
              <div class="foot">
                <div class="row">
                  <button class="btn sm" data-act="mRedo" data-id="${m.id}">${m.mastered ? "再刷一次" : "✓ 记录重做"}</button>
                </div>
                <button class="btn sm danger" data-act="mDel" data-id="${m.id}">删</button>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    ` : `<div class="card muted" style="text-align:center;padding:36px">当前筛选下还没有错题，点击右上角「录入一道错题」开始整理吧。</div>`}
  `;
}

function viewExams() {
  const exams = DB.all("exams").sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const lines = DB.all("schools");
  const s = S();

  return `
    <div class="page-head">
      <div><h1>套卷成绩与目标院校线</h1><div class="sub">记录真题/模拟卷得分，对照东北大学 839 / 沈自所复试线</div></div>
      <div class="row">
        <button class="btn" data-act="newLine">+ 添加分数线</button>
        <button class="btn pri" data-act="newExam">+ 记录一套试卷</button>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head"><h2>目标院校复试线参考</h2></div>
        ${lines.map(l => `
          <div class="todo-row">
            <div class="tt">
              <b>${esc(l.school)}</b>
              <div class="small muted">${esc(l.year)} · ${esc(l.note || "")}</div>
            </div>
            <b style="font-size:1.2rem;color:var(--pri)">${l.line} 分</b>
            <button class="btn sm danger" data-act="delLine" data-id="${l.id}">删</button>
          </div>
        `).join("")}
        <div class="small muted" style="margin-top:8px">
          你的各科目标分：数二 ${s.targets.math} + 英二 ${s.targets.eng} + 政治 ${s.targets.pol} + 控制 ${s.targets.ctrl} = <b>${SK.reduce((a, k) => a + (Number(s.targets[k]) || 0), 0)} 分</b>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>最近套卷记录 (${exams.length})</h2></div>
        ${exams.length ? exams.map(e => `
          <div class="todo-row">
            <span class="pill" style="color:${SUBJ[e.subj]?.color || "#333"}">${SUBJ[e.subj]?.short || ""}</span>
            <div class="tt">
              <b>${esc(e.name)}</b>
              <div class="small muted">${esc(e.date)} · ${esc(e.note || "")}</div>
            </div>
            <b style="color:var(--pri)">${e.score} / ${SUBJ[e.subj]?.full || 150}</b>
            <button class="btn sm danger" data-act="delExam" data-id="${e.id}">删</button>
          </div>
        `).join("") : `<div class="muted small" style="padding:20px 0;text-align:center">暂无套卷记录，做完一套真题或模拟卷后记下来追踪趋势。</div>`}
      </div>
    </div>
  `;
}

function viewStats() {
  const map = minutesByDate();
  const cells = [];
  for (let i = 97; i >= 0; i--) {
    const d = addDays(today(), -i);
    const m = map[d] || 0;
    const lv = m === 0 ? "" : m < 60 ? "l1" : m < 150 ? "l2" : m < 260 ? "l3" : "l4";
    cells.push(`<div class="hm-cell ${lv}" title="${d}: ${m} 分钟"></div>`);
  }
  const bySubj = {};
  SK.forEach(k => (bySubj[k] = 0));
  for (const s of DB.all("sessions")) bySubj[s.subj] = (bySubj[s.subj] || 0) + (Number(s.minutes) || 0);
  const totalMins = Object.values(bySubj).reduce((a, b) => a + b, 0);

  return `
    <div class="page-head">
      <div><h1>学习统计与周报</h1><div class="sub">近 14 周学习热力图与各科投入分布</div></div>
      <button class="btn pri" data-act="exportReport">📄 导出学习周报 (.md)</button>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-head"><h2>近 98 天专注热力图</h2><span class="small muted">总计 ${(totalMins / 60).toFixed(1)} 小时</span></div>
        <div class="heatmap">${cells.join("")}</div>
      </div>

      <div class="card">
        <div class="card-head"><h2>各科累计投入</h2></div>
        ${SK.map(k => {
          const m = bySubj[k];
          const pct = totalMins ? Math.round((m / totalMins) * 100) : 0;
          return `
            <div style="margin-bottom:12px">
              <div class="row sp small" style="margin-bottom:4px">
                <span><span class="sdot" style="background:${SUBJ[k].color}"></span><b>${SUBJ[k].name}</b></span>
                <span class="muted">${(m / 60).toFixed(1)} 小时 (${pct}%)</span>
              </div>
              <div class="bar"><i style="width:${pct}%;background:${SUBJ[k].color}"></i></div>
            </div>
          `;
        }).join("")}
      </div>
    </div>
  `;
}

function viewSettings() {
  const s = S();
  return `
    <div class="page-head">
      <div><h1>设置与数据备份</h1><div class="sub">本机数据保存在浏览器 IndexedDB，换设备或清缓存前请先导出备份</div></div>
    </div>
    <div class="grid-2">
      <div class="card">
        <div class="card-head"><h2>考试目标与主题</h2></div>
        <label class="lbl">目标院校 / 方向</label>
        <input type="text" id="setSchool" value="${esc(s.targetSchool)}" />
        <div class="grid-2">
          <div>
            <label class="lbl">初试日期</label>
            <input type="date" id="setDate" value="${esc(s.examDate)}" />
          </div>
          <div>
            <label class="lbl">每日目标分钟数</label>
            <input type="number" id="setDaily" value="${s.dailyMinutes}" min="30" max="900" />
          </div>
        </div>
        <div class="grid-4" style="margin-top:8px">
          ${SK.map(k => `
            <div>
              <label class="lbl">${SUBJ[k].name}目标</label>
              <input type="number" id="tg_${k}" value="${s.targets[k]}" min="0" max="${SUBJ[k].full}" />
            </div>
          `).join("")}
        </div>
        <label class="lbl" style="margin-top:14px">界面主题</label>
        <div class="chips">
          ${Object.entries(THEMES).map(([k, t]) =>
            `<button class="chip ${s.theme === k ? "on" : ""}" data-act="setTheme" data-k="${k}">${esc(t.name)}</button>`
          ).join("")}
        </div>
        <div style="margin-top:16px">
          <button class="btn pri" data-act="saveSettings">保存设置</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h2>云端多端同步（自建服务器）</h2></div>
        <p class="small muted">把工作台部署到你的腾讯云服务器后，填写你在服务器启动时设置的「同步口令」，即可实现手机、平板、电脑自动双向同步。</p>
        <label class="lbl">服务器地址（直接从服务器网址打开时可留空）</label>
        <input type="text" id="syncUrl" value="${esc(getSyncCfg().serverUrl)}" placeholder="例如：http://你的服务器IP:8080（留空则自动用当前网址）" />
        <label class="lbl">同步口令</label>
        <input type="text" id="syncToken" value="${esc(getSyncCfg().token)}" placeholder="与服务器启动命令 --token 一致" />
        <label class="row small" style="margin:10px 0;cursor:pointer">
          <input type="checkbox" id="syncAuto" ${getSyncCfg().autoSync ? "checked" : ""} /> 开启自动同步（修改记录后约 2 秒自动同步）
        </label>
        <div class="row sp" style="margin-bottom:14px">
          <button class="btn pri" data-act="saveSync">保存并立即同步</button>
          <span class="small muted">${esc(getSyncState().status)}${getSyncState().lastSyncAt ? ` · ${esc(getSyncState().lastSyncAt)}` : ""}${getSyncState().error ? ` (${esc(getSyncState().error)})` : ""}</span>
        </div>

        <div class="card-head" style="border-top:1px dashed var(--line);padding-top:12px"><h2>备份与迁移 (JSON)</h2></div>
        <p class="small muted">导出的 JSON 包含全部待办、知识点进度、错题照片、套卷成绩和专注记录，可在新设备或新浏览器一键恢复。</p>
        <div class="row" style="margin-bottom:14px">
          <button class="btn pri" data-act="exportJSON">⬇ 导出完整备份 (.json)</button>
          <label class="btn" style="cursor:pointer">
            ⬆ 导入恢复备份
            <input type="file" id="importFile" accept=".json,application/json" style="display:none" />
          </label>
        </div>
        <div style="border-top:1px dashed var(--line);padding-top:12px">
          <button class="btn danger" data-act="clearAll">清空本机全部数据</button>
        </div>
      </div>
    </div>
  `;
}

// ==================== 弹窗表单 ====================
function openModal(title, bodyHtml) {
  $("#modal").innerHTML = `
    <div class="modal-bg" data-act="closeModalBg">
      <div class="sheet">
        <div class="sheet-head"><h3>${esc(title)}</h3><button class="btn sm" data-act="closeModal">✕</button></div>
        ${bodyHtml}
      </div>
    </div>
  `;
}

function closeModal() {
  $("#modal").innerHTML = "";
}

function compressImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const maxSide = 1400;
        const r = Math.min(1, maxSide / Math.max(img.width, img.height));
        const cv = document.createElement("canvas");
        cv.width = Math.round(img.width * r);
        cv.height = Math.round(img.height * r);
        cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
        resolve(cv.toDataURL("image/jpeg", 0.8));
      };
      img.onerror = reject;
      img.src = reader.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// ==================== A4 PDF 导出 ====================
async function exportMistakesPDF() {
  const list = getFilteredMistakes();
  if (!list.length) { toast("当前筛选没有错题可导出"); return; }
  toast("正在排版 A4 PDF，请稍候...");
  try {
    if (!window.html2canvas) await loadScript("lib/html2canvas.min.js");
    if (!window.jspdf) await loadScript("lib/jspdf.umd.min.js");

    // 预加载照片
    for (const m of list) {
      if (m.photoId && !ui.photoCache.has(m.photoId)) {
        const url = await DB.photoGet(m.photoId);
        if (url) ui.photoCache.set(m.photoId, url);
      }
    }

    const stage = $("#pdfStage");
    stage.innerHTML = "";
    const perPage = 2;
    const pages = [];
    for (let i = 0; i < list.length; i += perPage) {
      const slice = list.slice(i, i + perPage);
      const pg = document.createElement("div");
      pg.className = "a4-page";
      pg.innerHTML = `
        <div class="a4-head">
          <b>085406 控制工程错题重做本</b>
          <span>导出日期：${today()} · 第 ${Math.floor(i / perPage) + 1} / ${Math.ceil(list.length / perPage)} 页</span>
        </div>
        ${slice.map((m, idx) => {
          const img = m.photoId ? ui.photoCache.get(m.photoId) : "";
          return `
            <div class="a4-item">
              <div class="a4-item-top">
                <span><b>#${i + idx + 1} [${SUBJ[m.subj]?.name || ""}] ${esc(m.title)}</b></span>
                <span>${m.tag ? esc(m.tag) + " · " : ""}${esc(m.reason || "")}</span>
              </div>
              ${img ? `<img src="${img}" />` : ""}
              ${m.note ? `<div style="font-size:12px;color:#334155;margin-top:4px">提示：${esc(m.note)}</div>` : ""}
              <div class="a4-redo">
                <span>重做手写区：</span>
                <span>二刷 □对 □错 &nbsp;&nbsp; 三刷 □对 □错</span>
              </div>
            </div>
          `;
        }).join("")}
      `;
      stage.appendChild(pg);
      pages.push(pg);
    }

    const pdf = new window.jspdf.jsPDF({ unit: "pt", format: "a4" });
    const W = pdf.internal.pageSize.getWidth();
    const H = pdf.internal.pageSize.getHeight();
    for (let i = 0; i < pages.length; i++) {
      const canvas = await window.html2canvas(pages[i], { scale: 2, backgroundColor: "#ffffff" });
      if (i > 0) pdf.addPage();
      pdf.addImage(canvas.toDataURL("image/jpeg", 0.92), "JPEG", 0, 0, W, H);
    }
    pdf.save(`085406控制工程错题本_${today()}.pdf`);
    stage.innerHTML = "";
    toast("PDF 导出成功！");
  } catch (err) {
    console.error(err);
    toast("导出 PDF 失败：" + (err.message || err));
  }
}

// ==================== 主渲染与事件代理 ====================
async function preloadPhotos() {
  for (const m of DB.all("mistakes")) {
    if (m.photoId && !ui.photoCache.has(m.photoId)) {
      const url = await DB.photoGet(m.photoId);
      if (url) ui.photoCache.set(m.photoId, url);
    }
  }
}

function render() {
  applyTheme();
  renderNav();
  const views = { home: viewHome, today: viewToday, kb: viewKB, mistakes: viewMistakes, exams: viewExams, stats: viewStats, settings: viewSettings };
  $("#main").innerHTML = (views[ui.view] || viewHome)();
  if (ui.view === "mistakes") {
    preloadPhotos().then(() => {
      // 如果有新加载的图片则轻刷新缩略图
      document.querySelectorAll(".mcard div.thumb").forEach(el => render());
    });
  }
}

document.addEventListener("click", async e => {
  const navBtn = e.target.closest("[data-nav]");
  if (navBtn) {
    e.preventDefault();
    ui.view = navBtn.dataset.nav;
    render();
    return;
  }

  const el = e.target.closest("[data-act]");
  if (!el) return;
  const act = el.dataset.act;

  if (act === "closeModal" || (act === "closeModalBg" && e.target === el)) {
    closeModal();
  } else if (act === "qaSubj") {
    ui.qaSubj = el.dataset.s; render();
  } else if (act === "quickTodo") {
    DB.put("todos", { title: el.dataset.t, subj: ui.qaSubj, date: today(), done: false });
    toast("已添加到今日待办"); render();
  } else if (act === "quickStartTimer") {
    DB.put("meta", { id: "timer", mode: 25, subj: ui.qaSubj, running: true, acc: 0, startedAt: Date.now(), todoId: "" });
    ui.view = "today"; render();
  } else if (act === "tmMode") {
    const t = tState();
    DB.put("meta", { ...t, mode: Number(el.dataset.m), running: false, acc: 0, startedAt: 0 });
    render();
  } else if (act === "tmSubj") {
    const t = tState();
    DB.put("meta", { ...t, subj: el.dataset.s });
    render();
  } else if (act === "tmStart") {
    const t = tState();
    DB.put("meta", { ...t, running: true, startedAt: Date.now() });
    render();
  } else if (act === "tmPause") {
    const t = tState();
    DB.put("meta", { ...t, running: false, acc: tElapsed(t), startedAt: 0 });
    render();
  } else if (act === "tmFinish") {
    finishTimer();
  } else if (act === "tmReset") {
    const t = tState();
    DB.put("meta", { ...t, running: false, acc: 0, startedAt: 0 });
    render();
  } else if (act === "manAdd") {
    const m = Number($("#manMin").value);
    if (!(m > 0)) { toast("请输入有效的分钟数"); return; }
    DB.put("sessions", { subj: tState().subj, date: today(), minutes: m });
    toast(`已补录 ${m} 分钟`); render();
  } else if (act === "todoAdd") {
    const title = $("#todoText").value.trim();
    if (!title) { toast("请填写待办内容"); return; }
    DB.put("todos", { title, subj: $("#todoSubj").value, date: today(), done: false });
    render();
  } else if (act === "todoToggle") {
    const o = DB.get("todos", el.dataset.id);
    if (o) { DB.put("todos", { ...o, done: !o.done }); render(); }
  } else if (act === "todoPlay") {
    const o = DB.get("todos", el.dataset.id);
    if (o) {
      DB.put("meta", { id: "timer", mode: 25, subj: o.subj, running: true, acc: 0, startedAt: Date.now(), todoId: o.id });
      render();
    }
  } else if (act === "todoDel") {
    DB.del("todos", el.dataset.id); render();
  } else if (act === "kbSubj") {
    ui.kbSubj = el.dataset.s; render();
  } else if (act === "kbFilter") {
    ui.kbFilter = el.dataset.v; render();
  } else if (act === "kpSet") {
    setKpStatus(el.dataset.id, Number(el.dataset.st));
    render();
  } else if (act === "newKp") {
    openModal("添加自定义考点", `
      <label class="lbl">科目</label>
      <select id="nkSubj">${SK.map(k => `<option value="${k}" ${ui.kbSubj === k ? "selected" : ""}>${SUBJ[k].name}</option>`).join("")}</select>
      <label class="lbl">考点名称</label>
      <input type="text" id="nkName" placeholder="例如：非线性系统相平面奇点判别" />
      <div style="margin-top:14px;text-align:right"><button class="btn pri" data-act="saveKp">保存</button></div>
    `);
  } else if (act === "saveKp") {
    const name = $("#nkName").value.trim();
    if (!name) { toast("请填写考点名称"); return; }
    DB.put("customKp", { subj: $("#nkSubj").value, ch: "个人补充考点", part: "自定义", name, hf: true });
    closeModal(); toast("已添加考点"); render();
  } else if (act === "mSubj") {
    ui.mSubj = el.dataset.s;
    if (ui.mTag !== "all" && !tagsForSubj(ui.mSubj).includes(ui.mTag)) ui.mTag = "all";
    render();
  } else if (act === "newMistake") {
    const defSubj = ui.mSubj !== "all" ? ui.mSubj : "ctrl";
    openModal("录入错题", `
      <label class="lbl">科目</label>
      <select id="mkSubj">${SK.map(k => `<option value="${k}" ${k === defSubj ? "selected" : ""}>${SUBJ[k].name}</option>`).join("")}</select>
      <label class="lbl">题目标题 / 考点简述</label>
      <input type="text" id="mkTitle" placeholder="例如：839 含虚轴极点奈奎斯特判据判断闭环稳定性" />
      <div class="grid-2">
        <div>
          <label class="lbl">题型标签（按科目切换）</label>
          <select id="mkTag"><option value="">无</option>${tagsForSubj(defSubj).map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join("")}</select>
        </div>
        <div>
          <label class="lbl">主要错因</label>
          <select id="mkReason">${REASONS.map(r => `<option value="${esc(r)}">${esc(r)}</option>`).join("")}</select>
        </div>
      </div>
      <label class="lbl">或自定义题型标签（可选，填写则优先使用）</label>
      <input type="text" id="mkCustomTag" placeholder="例如：839 综合大题 / 物理应用旋转体" />
      <label class="lbl">目标重做次数</label>
      <select id="mkRedo"><option value="2">二刷（2次）</option><option value="3">三刷（3次）</option></select>
      <label class="lbl">题目照片（可选，自动压缩存储）</label>
      <input type="file" id="mkPhoto" accept="image/*" />
      <label class="lbl">关键思路 / 坑点备注</label>
      <textarea id="mkNote" rows="2" placeholder="只记录关键卡点，打印重做时可对照"></textarea>
      <div style="margin-top:14px;text-align:right"><button class="btn pri" data-act="saveMistake">保存到错题本</button></div>
    `);
  } else if (act === "saveMistake") {
    const title = $("#mkTitle").value.trim();
    if (!title) { toast("请填写题目标题或简述"); return; }
    let photoId = "";
    const file = $("#mkPhoto").files[0];
    if (file) {
      const dataUrl = await compressImage(file);
      photoId = "p_" + Date.now().toString(36);
      await DB.photoPut(photoId, dataUrl);
      ui.photoCache.set(photoId, dataUrl);
    }
    const customTag = ($("#mkCustomTag")?.value || "").trim();
    DB.put("mistakes", {
      subj: $("#mkSubj").value,
      title,
      tag: customTag || $("#mkTag").value,
      reason: $("#mkReason").value,
      redoTarget: Number($("#mkRedo").value) || 2,
      doneCount: 0,
      mastered: false,
      nextReview: addDays(today(), 1),
      note: $("#mkNote").value.trim(),
      photoId
    });
    closeModal(); toast("已保存到错题本"); render();
  } else if (act === "mRedo") {
    const m = DB.get("mistakes", el.dataset.id);
    if (m) {
      const doneCount = (m.doneCount || 0) + 1;
      const mastered = doneCount >= (m.redoTarget || 2);
      const iv = INTERVALS[Math.min(doneCount, INTERVALS.length - 1)];
      DB.put("mistakes", { ...m, doneCount, mastered, nextReview: mastered ? "" : addDays(today(), iv) });
      toast(mastered ? "已达成重做目标，标记为掌握！" : `已完成第 ${doneCount} 刷`);
      render();
    }
  } else if (act === "mDel") {
    DB.del("mistakes", el.dataset.id); render();
  } else if (act === "zoomImg") {
    const src = ui.photoCache.get(el.dataset.pid);
    if (src) openModal("错题原图", `<img src="${src}" style="width:100%;border-radius:8px" />`);
  } else if (act === "exportPDF") {
    await exportMistakesPDF();
  } else if (act === "newExam") {
    openModal("记录套卷成绩", `
      <label class="lbl">科目</label>
      <select id="exSubj">${SK.map(k => `<option value="${k}" ${k === "ctrl" ? "selected" : ""}>${SUBJ[k].name}</option>`).join("")}</select>
      <label class="lbl">试卷名称</label>
      <input type="text" id="exName" placeholder="例如：东北大学 839 2023 真题" />
      <div class="grid-2">
        <div><label class="lbl">得分</label><input type="number" id="exScore" min="0" max="150" /></div>
        <div><label class="lbl">日期</label><input type="date" id="exDate" value="${today()}" /></div>
      </div>
      <label class="lbl">复盘备注</label>
      <input type="text" id="exNote" placeholder="例如：Bode 图与滞后校正计算耗时偏长" />
      <div style="margin-top:14px;text-align:right"><button class="btn pri" data-act="saveExam">保存</button></div>
    `);
  } else if (act === "saveExam") {
    const name = $("#exName").value.trim();
    const score = Number($("#exScore").value);
    if (!name || isNaN(score)) { toast("请填写试卷名称和分数"); return; }
    DB.put("exams", { subj: $("#exSubj").value, name, score, date: $("#exDate").value || today(), note: $("#exNote").value.trim() });
    closeModal(); toast("套卷成绩已记录"); render();
  } else if (act === "delExam") {
    DB.del("exams", el.dataset.id); render();
  } else if (act === "newLine") {
    openModal("添加目标院校分数线", `
      <label class="lbl">院校与专业</label>
      <input type="text" id="lnSchool" placeholder="例如：东北大学 (839 控制工程)" />
      <div class="grid-2">
        <div><label class="lbl">年份</label><input type="text" id="lnYear" value="2026" /></div>
        <div><label class="lbl">复试线</label><input type="number" id="lnScore" min="200" max="500" /></div>
      </div>
      <label class="lbl">备注</label>
      <input type="text" id="lnNote" placeholder="例如：专硕复试线 / 官网公布" />
      <div style="margin-top:14px;text-align:right"><button class="btn pri" data-act="saveLine">保存</button></div>
    `);
  } else if (act === "saveLine") {
    const school = $("#lnSchool").value.trim();
    const line = Number($("#lnScore").value);
    if (!school || !(line > 0)) { toast("请填写院校名称和分数线"); return; }
    DB.put("schools", { school, year: $("#lnYear").value.trim(), line, note: $("#lnNote").value.trim() });
    closeModal(); render();
  } else if (act === "delLine") {
    DB.del("schools", el.dataset.id); render();
  } else if (act === "exportReport") {
    const wMins = weekMinutes();
    const md = [
      `# 085406 控制工程考研周报 (${today()})`,
      `- 目标院校：${S().targetSchool}`,
      `- 本周累计专注：${(wMins / 60).toFixed(1)} 小时 (${wMins} 分钟)`,
      `- 错题本总数：${DB.all("mistakes").length} 道（已掌握 ${DB.all("mistakes").filter(m => m.mastered).length} 道）`,
      `## 各科掌握度`,
      ...SK.map(k => `- ${SUBJ[k].name}：${subjMastery(k).pct}%`)
    ].join("\n");
    const blob = new Blob([md], { type: "text/markdown;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `控制工程考研周报_${today()}.md`;
    a.click();
    toast("周报已导出");
  } else if (act === "setTheme") {
    saveS({ theme: el.dataset.k });
    render();
  } else if (act === "saveSettings") {
    const targets = {};
    SK.forEach(k => (targets[k] = Number($(`#tg_${k}`).value) || 0));
    saveS({
      targetSchool: $("#setSchool").value.trim() || DEFAULT_SETTINGS.targetSchool,
      examDate: $("#setDate").value || DEFAULT_SETTINGS.examDate,
      dailyMinutes: Number($("#setDaily").value) || 360,
      targets
    });
    toast("设置已保存"); render();
  } else if (act === "saveSync") {
    saveSyncCfg({
      serverUrl: $("#syncUrl").value.trim(),
      token: $("#syncToken").value.trim(),
      autoSync: $("#syncAuto").checked
    });
    try {
      await syncNow({ manual: true, onDone: changed => { if (changed) ui.photoCache.clear(); } });
      toast("同步成功！");
    } catch (err) {
      toast("同步失败：" + err.message);
    }
    render();
  } else if (act === "syncNowBtn") {
    try {
      await syncNow({ manual: true, onDone: changed => { if (changed) ui.photoCache.clear(); } });
      toast("同步完成！");
    } catch (err) {
      toast("同步失败：" + err.message);
    }
    render();
  } else if (act === "exportJSON") {
    const data = await DB.exportAll();
    const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `085406_控制工程备份_${today()}.json`;
    a.click();
    toast("备份已导出");
  } else if (act === "clearAll") {
    if (confirm("确定要清空本机全部学习记录和错题照片吗？建议先导出备份！")) {
      await DB.clearAll();
      toast("已清空"); render();
    }
  }
});

document.addEventListener("input", e => {
  if (e.target.id === "kbSearch") {
    ui.kbSearch = e.target.value;
    render();
    const inp = $("#kbSearch");
    if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
  }
});

document.addEventListener("change", async e => {
  if (e.target.id === "mkSubj") {
    const sel = $("#mkTag");
    if (sel) {
      sel.innerHTML = `<option value="">无</option>` + tagsForSubj(e.target.value).map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
    }
  }
  if (e.target.id === "mTagSel") { ui.mTag = e.target.value; render(); }
  if (e.target.id === "mOnlyTodo") { ui.mOnlyTodo = e.target.checked; render(); }
  if (e.target.id === "importFile" && e.target.files[0]) {
    try {
      const txt = await e.target.files[0].text();
      await DB.importAll(JSON.parse(txt));
      ui.photoCache.clear();
      toast("备份恢复成功！");
      render();
    } catch (err) {
      toast("导入失败：" + (err.message || "文件格式错误"));
    }
  }
});

// ==================== 初始化与每日一句 ====================
async function boot() {
  await DB.init();
  if (!DB.get("meta", "seededSchools")) {
    DEFAULT_SCHOOL_LINES.forEach(x => DB.put("schools", x));
    DB.put("meta", { id: "seededSchools", v: true });
  }
  applyTheme();

  // 每日一句启动页（每次新打开显示一次）
  const q = QUOTES[Math.floor(Math.random() * QUOTES.length)];
  const splash = $("#splash");
  splash.style.display = "flex";
  splash.innerHTML = `
    <div style="opacity:.8;font-size:.9rem">085406 控制工程考研工作台 · ${today()}</div>
    <div>
      <div class="qtext">“${esc(q.text)}”</div>
      <div class="qby">—— ${esc(q.by)}</div>
    </div>
    <div style="opacity:.85;font-size:.95rem">点击任意处进入工作台 →</div>
  `;
  splash.onclick = () => { splash.style.display = "none"; };

  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
  initAutoSync(changed => {
    if (changed) {
      ui.photoCache.clear();
      render();
    }
  });
  if (getSyncCfg().autoSync) {
    syncNow({ manual: false, onDone: changed => { if (changed) { ui.photoCache.clear(); render(); } } }).catch(() => {});
  }
  render();
  startTimerTick();
}

boot();
