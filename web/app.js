"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const PREFETCH_PX = 1600;
const LOAD_BATCH = 3;

const state = {
  tid: localStorage.getItem("tid") || "47288722",
  topic: null,
  authorid: null,
  // chat：最新在下（默认，往上加载更早）；desc：最新在上；asc：从头看
  order: "chat",
  atBottom: true,
  from: null,
  to: null,
  cursor: 1,
  done: false,
  loading: false,
  gen: 0,
  latestLou: -1,
  rendered: new Set(),
  users: {},
  smiles: {},
  count: 0,
  pendingNew: 0,
  autoTimer: null,
  view: "thread",
};

// ---------- 工具 ----------
async function api(path, params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined && v !== "") q.set(k, v);
  let r;
  try {
    r = await fetch(`/api/${path}?${q}`);
  } catch (e) {
    throw new Error("本地服务未运行（可能已被关闭），请双击 启动.bat 后点「重试」");
  }
  const d = await r.json();
  if (!r.ok || d.error) throw Object.assign(new Error(d.error || `HTTP ${r.status}`), { retry: d.retry });
  return d;
}
const fmtTime = (ts) => { const d = new Date(ts * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmtDateInput = (ts) => { const d = new Date(ts * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const nowTs = () => Math.floor(Date.now() / 1000);
const startOfDay = (offsetDays = 0) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + offsetDays); return Math.floor(d / 1000); };

function toast(msg, ms = 2200) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), ms);
}

function parseTid(raw) {
  raw = raw.trim();
  const m = raw.match(/tid=(\d+)/) || raw.match(/^(\d+)$/);
  return m ? m[1] : null;
}

// ---------- 楼层卡片 ----------
function money(m) {
  const g = Math.floor(m / 10000), s = Math.floor((m % 10000) / 100), c = m % 100;
  return (g ? `${g}金` : "") + (s ? `${s}银` : "") + (!g && !s ? `${c}铜` : "");
}
function regDate(ts) {
  if (!ts) return "-";
  const d = new Date(ts * 1000);
  return `${String(d.getFullYear()).slice(2)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// 只看楼主时 NGA 返回的 lou 是楼主自己的第几帖，不是全帖楼层
function floorLabel(lou) {
  if (!state.authorid) return `#${lou}`;
  return lou === 0 ? "主楼" : `第${lou}帖`;
}

// alterinfo 形如 "[E1785486496 0 0]"，E 表示编辑时间
function alterText(a) {
  if (!a) return "";
  const m = String(a).match(/\[E(\d{9,})/);
  return m ? `最后编辑于 ${fmtTime(+m[1])}` : "";
}

function postHtml(p, isNew) {
  const u = state.users[p.authorid];
  const name = (u && u.name) || `UID:${p.authorid}`;
  const isOp = state.topic && p.authorid === state.topic.authorid;
  const tip = u ? `声望 ${u.rep ?? "-"}　威望 ${u.prestige}　发帖 ${u.postnum}　注册 ${regDate(u.regdate)}　财富 ${money(u.money)}` : "";
  const inContent = p.content || "";
  const extra = (p.attachs || []).filter((a) => !inContent.includes(a.replace(/^\.\//, "")));
  return `
  <div class="post${isNew ? " new" : ""}${isOp ? " op" : ""}" id="l${p.lou}" data-lou="${p.lou}" data-pid="${esc(p.pid)}">
    <div class="poster" title="${esc(tip)}">
      <div class="utop">
        <span class="uname" data-uid="${esc(p.authorid)}" title="点击只看此人在本帖的发言，右键进入个人主页">${esc(name)}</span>
        ${isOp ? '<span class="tag op">楼主</span>' : ""}
        ${u && u.muted ? '<span class="tag muted">禁言</span>' : ""}
      </div>
      ${u ? `<div class="ustat">
        <span>声望: <b>${u.rep ?? "-"}</b></span><span>威望: <b>${u.prestige}</b></span>
        <span>注册: <b>${regDate(u.regdate)}</b></span><span>财富: <b>${money(u.money)}</b></span>
      </div>` : ""}
    </div>
    <div class="pbody">
      <div class="phead">
        ${p.score ? `<span class="score">赞 ${p.score}</span>` : ""}
        ${isNew ? '<span class="tag newtag">新</span>' : ""}
        <span class="ptime">${esc(p.time || fmtTime(p.ts))}</span>
        <a class="floor" href="https://bbs.nga.cn/read.php?pid=${p.pid}" target="_blank" title="在 NGA 打开这一楼">${floorLabel(p.lou)}</a>
      </div>
      ${p.lou === 0 && p.subject ? `<h3 class="subject">${esc(p.subject)}</h3>` : ""}
      <div class="content">${renderContent(p.content)}</div>
      ${extra.length ? `<div class="attachs">${extra.map(imgTag).join("")}</div>` : ""}
      ${alterText(p.alterinfo) ? `<div class="alter">${esc(alterText(p.alterinfo))}</div>` : ""}
    </div>
  </div>`;
}

function inRange(p) {
  return (!state.from || p.ts >= state.from) && (!state.to || p.ts <= state.to);
}
function renderPosts(posts, where, isNew = false) {
  const fresh = posts.filter((p) => inRange(p) && !state.rendered.has(p.lou));
  if (!fresh.length) return 0;
  fresh.forEach((p) => state.rendered.add(p.lou));
  const html = fresh.map((p) => postHtml(p, isNew)).join("");
  $("#feed").insertAdjacentHTML(where === "top" ? "afterbegin" : "beforeend", html);
  state.count += fresh.length;
  scheduleNameFill();
  return fresh.length;
}

// 游客拿不到昵称，后端会边看边从回复里学；这里把页面上仍显示 UID 的补上
function scheduleNameFill() {
  clearTimeout(scheduleNameFill._t);
  scheduleNameFill._t = setTimeout(fillUnknownNames, 1500);
}
async function fillUnknownNames() {
  const els = $$(".uname[data-uid]").filter((el) => el.textContent.startsWith("UID:"));
  const uids = [...new Set(els.map((el) => el.dataset.uid))].slice(0, 300);
  if (!uids.length) return;
  let names;
  try { names = await api("names", { uids: uids.join(",") }); } catch (e) { return; }
  for (const el of els) {
    const n = names[el.dataset.uid];
    if (n) el.textContent = n;
  }
  for (const [uid, n] of Object.entries(names)) if (state.users[uid]) state.users[uid].name = n;
}
setInterval(fillUnknownNames, 15000);

// ---------- 视图与加载 ----------
function applyMeta(d) {
  state.topic = { title: d.title, author: d.author, authorid: d.authorid, forum: d.forum, lastpost: d.lastpost, rows: d.rows_total, pages: d.pages, perPage: d.per_page };
  if (d.fid) state.fid = String(d.fid);
  Object.assign(state.users, d.users);
  document.title = d.title ? `${d.title} - NGA 阅读器` : "NGA 阅读器";
  if (d.title && !recentThreads().some((t) => t.tid === state.tid && t.title === d.title)) rememberThread(state.tid, d.title);
  $("#tidSelect").title = d.title ? `${d.title}（点击切换帖子）` : "切换帖子";
  $("#topicAuthor").textContent = d.author || d.authorid;
  $("#topicForum").textContent = d.forum || "-";
  $("#topicLast").textContent = d.lastpost ? fmtTime(d.lastpost) : "-";
  if (!state.authorid) $("#topicRows").textContent = `${d.rows_total} 楼 / ${d.pages} 页`;
}

// 当前只看的是谁：null=全部，op=楼主，user=指定用户
function viewKind() {
  if (!state.authorid) return null;
  return state.topic && state.authorid === state.topic.authorid ? "op" : "user";
}
function viewWho() {
  const k = viewKind();
  return k === "op" ? "楼主" : k === "user" ? (state.viewUser && state.viewUser.name) || `UID:${state.authorid}` : "";
}
function setRowsText(rows) {
  if (state.authorid) $("#topicRows").textContent = `${viewWho()}共 ${rows} 楼`;
}

function describeView() {
  const who = state.authorid ? `只看${viewWho()}` : "全部发言";
  const ord = { chat: "最新在下", desc: "最新在上", asc: "从头看" }[state.order];
  let range = "不限时间";
  if (state.from || state.to) range = `${state.from ? fmtTime(state.from) : "最早"} ~ ${state.to ? fmtTime(state.to) : "现在"}`;
  $("#viewDesc").textContent = `${who} · ${ord} · ${range}`;
}
function updateFooter(text) {
  $("#loadedInfo").textContent = `已加载 ${state.count} 楼`;
  const chat = state.order === "chat";
  const f = chat ? $("#topText") : $("#footerText");
  const other = chat ? $("#footerText") : $("#topText");
  other.textContent = chat && state.count && !state.to ? "已是最新 · 点「刷新」获取新回复"
    : !chat && !state.upDone ? "继续上滑加载更早的发言" : "";
  if (text) f.innerHTML = text;
  else if (state.loading) f.innerHTML = '<span class="spinner"></span>加载中…';
  else if (state.done) f.textContent = state.count ? (state.order === "asc" && !state.to ? "已经到最新了，点「刷新」获取新回复" : "没有更早的了") : "这个范围内没有发言";
  else f.textContent = chat ? "继续上滑加载更早的发言" : "继续下滑加载更多";
}

function isAtBottom() {
  const m = $("#main");
  return m.scrollHeight - m.scrollTop - m.clientHeight < 80;
}
function scrollToBottom() {
  const m = $("#main");
  m.scrollTop = m.scrollHeight;
  state.atBottom = true;
}

async function startView(opts = {}) {
  const gen = ++state.gen;
  if (!opts.jump) setJumpBack(null);
  $("#feed").innerHTML = "";
  $("#topText").textContent = "";
  $("#footerText").textContent = "";
  $("#main").scrollTop = 0;
  Object.assign(state, { rendered: new Set(), count: 0, done: false, upDone: true, loPage: 1, loading: true, pendingNew: 0, atBottom: true });
  $("#newBanner").classList.add("hidden");
  describeView();
  updateFooter('<span class="spinner"></span>正在读取帖子…');
  try {
    const last = await api("page", { tid: state.tid, page: "e", authorid: state.authorid, fresh: 1 });
    if (gen !== state.gen) return;
    applyMeta(last);
    setRowsText(last.rows_total);
    state.latestLou = Math.max(-1, ...last.posts.map((p) => p.lou));

    let start;
    if (opts.page) start = Math.min(opts.page, last.pages);
    else if (state.order !== "asc") start = state.to && state.to < nowTs() ? await locate(state.to, gen) : last.page;
    else start = state.from ? await locate(state.from, gen) : 1;
    if (gen !== state.gen) return;
    state.cursor = start;
    // 跳到中间某页时，上面还有更早的楼：往上翻要继续加载
    state.loPage = start;
    state.upDone = start <= 1 || state.order === "chat";
    state.loading = false;
    await loadMore();
    if (state.order === "chat" && gen === state.gen) scrollToBottom();
    if (opts.scrollTo && gen === state.gen) {
      const el = findPost(opts.scrollTo);
      if (el) flashPost(el); else toast("这一页里没找到这层楼（可能已被删除）", 3000);
    }
    $("#refreshInfo").textContent = `最近刷新 ${new Date().toLocaleTimeString()}`;
  } catch (e) {
    if (gen !== state.gen) return;
    state.loading = false;
    if (state.authorid && /找不到内容|没有更多页/.test(e.message)) {
      return updateFooter(`<span class="err">${esc(viewWho() || "这个用户")}在本帖没有发言</span>　<a href="#" onclick="$('#allBtn').click();return false">查看全部</a>`);
    }
    updateFooter(`<span class="err">读取失败：${esc(e.message)}</span>　<a href="#" onclick="startView();return false">重试</a>`);
  }
}

async function locate(ts, gen) {
  updateFooter('<span class="spinner"></span>正在按时间定位页码（约需几秒）…');
  const d = await api("locate", { tid: state.tid, ts, authorid: state.authorid });
  return d.page;
}

function topNear() {
  if (!$("#main").clientHeight) return false;
  const box = $("#main").getBoundingClientRect();
  return $("#topSentinel").getBoundingClientRect().bottom > box.top - PREFETCH_PX;
}
function sentinelNear() {
  // 切到 A股量能时帖子区被隐藏，位置全是 0，会被误判为一直在顶部而无限往前加载
  if (!$("#main").clientHeight) return false;
  const box = $("#main").getBoundingClientRect();
  if (state.order === "chat") return $("#topSentinel").getBoundingClientRect().bottom > box.top - PREFETCH_PX;
  return $("#sentinel").getBoundingClientRect().top < box.bottom + PREFETCH_PX;
}

// 往顶部插入内容时保持视口内容不跳动（在底部时就继续贴底）
function prependKeepingView(posts) {
  const m = $("#main");
  const fromBottom = m.scrollHeight - m.scrollTop;
  const added = renderPosts(posts, "top");
  if (added) m.scrollTop = m.scrollHeight - fromBottom;
  return added;
}

async function loadMore() {
  if (state.loading || state.done) return;
  state.loading = true;
  const gen = state.gen;
  updateFooter();
  try {
    let emptyPages = 0;
    const step = state.order === "asc" ? 1 : -1;
    const chat = state.order === "chat";
    while (!state.done && gen === state.gen) {
      const maxPage = (state.topic && state.topic.pages) || state.cursor;
      const batch = [];
      for (let p = state.cursor; batch.length < LOAD_BATCH && p >= 1 && p <= maxPage; p += step) batch.push(p);
      const pages = await Promise.all(batch.map((p) => api("page", { tid: state.tid, page: p, authorid: state.authorid })));
      if (gen !== state.gen) return;
      for (const d of pages) {
        Object.assign(state.users, d.users);
        const posts = d.posts;
        const added = chat ? prependKeepingView(posts)
          : renderPosts(step < 0 ? [...posts].reverse() : posts, "bottom");
        emptyPages = added ? 0 : emptyPages + 1;
        if (step < 0) {
          if (d.page <= 1 || (state.from && posts.length && posts[0].ts < state.from)) { state.done = true; break; }
        } else if (d.page >= d.pages || (state.to && posts.length && posts[posts.length - 1].ts > state.to)) { state.done = true; break; }
        state.cursor = d.page + step;
      }
      if (!sentinelNear() && emptyPages === 0) break;
      if (emptyPages > 60) break;
    }
  } catch (e) {
    updateFooter(`<span class="err">加载失败：${esc(e.message)}</span>　<a href="#" onclick="loadMore();return false">重试</a>`);
    state.loading = false;
    return;
  }
  state.loading = false;
  updateFooter();
  if (!state.upDone && topNear()) loadOlder();
}

// 跳到中间后往上翻：按页往前加载，插到顶部且不带动当前阅读位置
async function loadOlder() {
  if (state.order === "chat" || state.loading || state.upDone) return;
  state.loading = true;
  const gen = state.gen;
  updateFooter();
  try {
    while (!state.upDone && gen === state.gen && topNear()) {
      const batch = [];
      for (let p = state.loPage - 1; batch.length < LOAD_BATCH && p >= 1; p--) batch.push(p);
      if (!batch.length) { state.upDone = true; break; }
      const pages = (await Promise.all(batch.map((p) => api("page", { tid: state.tid, page: p, authorid: state.authorid }))))
        .sort((a, b) => a.page - b.page);
      if (gen !== state.gen) return;
      const posts = [];
      for (const d of pages) { Object.assign(state.users, d.users); posts.push(...d.posts); }
      prependKeepingView(posts);
      state.loPage = pages[0].page;
      if (state.loPage <= 1) state.upDone = true;
    }
  } catch (e) {
    updateFooter(`<span class="err">加载失败：${esc(e.message)}</span>　<a href="#" onclick="loadOlder();return false">重试</a>`);
    state.loading = false;
    return;
  }
  state.loading = false;
  updateFooter();
}

async function refresh() {
  if (state.loading) return;
  const btn = $("#refreshBtn");
  btn.disabled = true;
  btn.textContent = "刷新中…";
  try {
    const last = await api("page", { tid: state.tid, page: "e", authorid: state.authorid, fresh: 1 });
    applyMeta(last);
    setRowsText(last.rows_total);
    let collected = last.posts.filter((p) => p.lou > state.latestLou);
    let pagePosts = last.posts;
    let pg = last.page;
    while (pg > 1 && pg > last.page - 10 && pagePosts.length && pagePosts.every((p) => p.lou > state.latestLou)) {
      pg--;
      const d = await api("page", { tid: state.tid, page: pg, authorid: state.authorid, fresh: 1 });
      Object.assign(state.users, d.users);
      pagePosts = d.posts;
      collected = pagePosts.filter((p) => p.lou > state.latestLou).concat(collected);
    }
    if (collected.length) state.latestLou = Math.max(state.latestLou, ...collected.map((p) => p.lou));

    let shown = 0;
    if (state.order === "chat" && (!state.to || state.to >= nowTs())) {
      // 在看帖子列表时帖子在后台刷新，不能动列表的滚动位置
      const inList = state.view !== "thread";
      const stick = !inList && isAtBottom();
      shown = renderPosts(collected, "bottom", true);
      if (stick) scrollToBottom();
      else if (shown && !inList) showBanner(shown, "bottom");
    } else if (state.order === "desc" && (!state.to || state.to >= nowTs())) {
      const main = $("#main");
      const keep = main.scrollTop > 40;
      const h0 = main.scrollHeight;
      shown = renderPosts([...collected].reverse(), "top", true);
      if (keep) main.scrollTop += main.scrollHeight - h0;
      if (keep && shown && state.view === "thread") showBanner(shown, "top");
    } else if (state.order === "asc" && state.done && !state.to) {
      shown = renderPosts(collected, "bottom", true);
    } else if (collected.length) {
      showBanner(collected.length, "switch");
    }
    updateFooter();
    $("#refreshInfo").textContent = `最近刷新 ${new Date().toLocaleTimeString()}，新增 ${collected.length} 楼`;
    toast(collected.length ? `新增 ${collected.length} 楼` : "暂无新回复");
  } catch (e) {
    toast(`刷新失败：${e.message}`, 4000);
  } finally {
    btn.disabled = false;
    btn.textContent = "刷新";
  }
}

function showBanner(n, mode) {
  state.pendingNew += n;
  const b = $("#newBanner");
  b.textContent = {
    switch: `有 ${state.pendingNew} 条新回复，点此切到「最新在下」查看`,
    top: `↑ 顶部新增 ${state.pendingNew} 楼，点此回到顶部`,
    bottom: `↓ 底部新增 ${state.pendingNew} 楼，点此查看`,
  }[mode];
  b.dataset.mode = mode;
  b.classList.toggle("bottom", mode === "bottom");
  b.classList.remove("hidden");
}
function hideBanner() {
  $("#newBanner").classList.add("hidden");
  state.pendingNew = 0;
}

function scrollToFloor(lou) {
  const el = document.getElementById(`l${lou}`);
  if (el) { el.scrollIntoView({ block: "start" }); el.classList.add("new"); setTimeout(() => el.classList.remove("new"), 2500); }
}

// ---------- 楼层跳转 / 引用跳转 ----------
// target：{ pid, page }（引用）或 { lou }（全帖楼号）。只看某人时 DOM 里的 lou 是此人的第几帖，不能按楼号找
function findPost(t) {
  if (t.pid) return document.querySelector(`#feed .post[data-pid="${t.pid}"]`);
  return document.getElementById(`l${t.lou}`);
}
function flashPost(el) {
  el.scrollIntoView({ block: "start" });
  el.classList.remove("hit");
  void el.offsetWidth;
  el.classList.add("hit");
  // 上方图片陆续加载会把目标挤下去，短时间内跟住它；用户自己滚动就放手
  state.anchor = { el, until: Date.now() + 4000 };
}
// 返回栈：view 项是跳转前的整个视图（只记最初那个），其余是页内位置，「返回」逐层退回
function setJumpBack(b) {
  if (!b) state.jumpStack = [];
  else if (!(b.view && (state.jumpStack || []).some((x) => x.view))) (state.jumpStack = state.jumpStack || []).push(b);
  $("#jumpBackBtn").classList.toggle("hidden", !(state.jumpStack || []).length);
}
// 记住视口最上面那条楼层和它的位置，上方插入更早的楼层后也能回到原处
function viewSpot() {
  const m = $("#main"), box = m.getBoundingClientRect();
  const el = document.elementFromPoint(box.left + box.width / 2, box.top + 8);
  const post = el && el.closest("#feed .post");
  return post ? { pid: post.dataset.pid, off: post.getBoundingClientRect().top } : { top: m.scrollTop };
}
function currentRangeKey() {
  const b = document.querySelector("[data-range].active");
  return b ? b.dataset.range : null;
}

async function jumpTo(t) {
  showThreadView();
  const inDom = (t.pid || !state.authorid) && findPost(t);
  if (inDom) {
    setJumpBack(viewSpot());
    return flashPost(inDom);
  }
  // 只看楼主时别人的楼不在页面上：先切回「全部」，再按 pid 定位页码
  if (!t.page && t.pid) {
    try { t = { ...t, page: (await api("pidpage", { pid: t.pid })).page }; }
    catch (e) { return toast("没找到这条回复所在的页（可能已被删除）"); }
  }
  const back = { view: true, authorid: state.authorid, viewUser: state.viewUser, order: state.order,
    from: state.from, to: state.to, range: currentRangeKey() };
  if (state.authorid) { state.authorid = null; setMode(); }
  setRange(null, null);
  $$("[data-range]").forEach((x) => x.classList.remove("active"));
  state.order = "asc";
  $$(".order").forEach((x) => x.classList.toggle("active", x.dataset.order === "asc"));
  const per = (state.topic && state.topic.perPage) || 20;
  setJumpBack(back);
  startView({ page: t.page || Math.floor(t.lou / per) + 1, scrollTo: t, jump: true });
}

function jumpBack() {
  state.anchor = null;
  const b = (state.jumpStack || []).pop();
  $("#jumpBackBtn").classList.toggle("hidden", !state.jumpStack || !state.jumpStack.length);
  if (!b) return;
  if (b.user) { setJumpBack(null); return openUserHome(b.user, b.kind); }
  if (!b.view) {
    const m = $("#main");
    const el = b.pid && document.querySelector(`#feed .post[data-pid="${b.pid}"]`);
    m.scrollTop = el ? m.scrollTop + el.getBoundingClientRect().top - b.off : b.top || 0;
    return;
  }
  setJumpBack(null);
  state.authorid = b.authorid;
  state.viewUser = b.viewUser;
  setMode();
  setRange(b.from, b.to);
  $$("[data-range]").forEach((x) => x.classList.toggle("active", x.dataset.range === b.range && b.range !== "all"));
  state.order = b.order;
  $$(".order").forEach((x) => x.classList.toggle("active", x.dataset.order === b.order));
  startView();
}

// ---------- 事件 ----------
function setRange(from, to) {
  state.from = from || null;
  state.to = to || null;
  $("#fromInput").value = from ? fmtDateInput(from) : "";
  $("#toInput").value = to ? fmtDateInput(to) : "";
}

// ---------- 帖子列表：预设 + 最近打开 ----------
const PRESET_THREADS = [
  { tid: "47288722", title: "自立自强，科学技术打头阵----救赎版" },
];
const MAX_RECENT = 10;

function recentThreads() {
  try { return JSON.parse(localStorage.getItem("recentThreads") || "[]"); } catch (e) { return []; }
}

function rememberThread(tid, title) {
  if (!tid || !title) return;
  const list = recentThreads().filter((t) => t.tid !== tid);
  list.unshift({ tid, title });
  localStorage.setItem("recentThreads", JSON.stringify(list.slice(0, MAX_RECENT)));
  renderThreadSelect();
}

function renderThreadSelect() {
  const presetIds = new Set(PRESET_THREADS.map((t) => t.tid));
  const recent = recentThreads().filter((t) => !presetIds.has(t.tid));
  const opt = (t) => `<option value="${esc(t.tid)}">${esc(t.title)}（${esc(t.tid)}）</option>`;
  let html = `<optgroup label="预设">${PRESET_THREADS.map(opt).join("")}</optgroup>`;
  if (recent.length) html += `<optgroup label="最近打开">${recent.map(opt).join("")}</optgroup>`;
  const known = presetIds.has(state.tid) || recent.some((t) => t.tid === state.tid);
  if (!known) html = `<option value="${esc(state.tid)}">帖子 ${esc(state.tid)}</option>` + html;
  $("#tidSelect").innerHTML = html;
  $("#tidSelect").value = state.tid;
}

function openThread(tid, keepBack = false) {
  showThreadView();
  state.tid = tid;
  localStorage.setItem("tid", tid);
  state.authorid = null;
  setMode();
  renderThreadSelect();
  startView({ jump: keepBack });
}

// ---------- 版面帖子列表 ----------
// 子版面在接口里返回的是上级版面名（如「杂谈」），常用的写死显示名
const FORUM_NAMES = { "510567": "[股市]技术分析" };
const LIST_REFRESH_SEC = 30;
const lst = { fid: "510567", forum: "", topics: new Map(), page: 0, pages: 1, loading: false, loaded: false,
  scroll: 0, refreshedAt: 0 };

function agoText(ts) {
  const s = nowTs() - ts;
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return fmtTime(ts).slice(5);
}

function topicRow(t, updated) {
  const pages = Math.ceil((t.replies + 1) / 20);
  const cur = t.tid === state.tid;
  return `<div class="trow${updated ? " updated" : ""}${cur ? " current" : ""}" data-tid="${esc(t.tid)}">
    <div class="t-replies">${t.replies}</div>
    <div class="t-main">
      <div class="t-subject">${cur ? '<span class="t-tag">正在看</span>' : ""}${esc(t.subject)}${pages > 1 ? `<span class="t-pages">[${pages} 页]</span>` : ""}</div>
      <div class="t-author">${esc(t.author)} · 发表于 ${fmtTime(t.postdate).slice(5)}</div>
    </div>
    <div class="t-last"><b>${esc(t.lastposter)}</b>${agoText(t.lastpost)}</div>
  </div>`;
}

function renderList(updated) {
  const list = [...lst.topics.values()].sort((a, b) => b.lastpost - a.lastpost);
  $("#listFeed").innerHTML = list.map((t) => topicRow(t, updated && updated.has(t.tid))).join("")
    || `<div class="list-more">${lst.loading ? "加载中…" : "没有帖子"}</div>`;
  const forum = FORUM_NAMES[lst.fid] || lst.forum;
  $("#listTitle").textContent = forum ? `${forum} · 帖子列表` : "帖子列表";
  const t = lst.refreshedAt ? new Date(lst.refreshedAt).toLocaleTimeString() : "--";
  $("#listMeta").innerHTML = `<span class="live">● 实时</span> · 按最后回复排序 · 已加载 ${list.length} 帖`
    + ` · 刷新于 ${t}（每 ${LIST_REFRESH_SEC} 秒自动） · 点帖子打开`;
  $("#listMore").textContent = lst.loading ? "加载中…" : lst.page >= lst.pages ? "没有更多了" : "继续下滑加载更多";
}

async function loadListPage() {
  if (lst.loading || lst.page >= lst.pages) return;
  lst.loading = true;
  renderList();
  try {
    const d = await api("forum", { fid: lst.fid, page: lst.page + 1 });
    lst.forum = d.forum || lst.forum;
    lst.pages = d.pages;
    lst.page += 1;
    for (const t of d.topics) if (!lst.topics.has(t.tid)) lst.topics.set(t.tid, t);
    lst.refreshedAt = lst.refreshedAt || Date.now();
  } catch (e) {
    toast(`加载帖子列表失败：${e.message}`, 4000);
  } finally {
    lst.loading = false;
    renderList();
  }
}

async function refreshList(manual) {
  if (lst.loading) return;
  if (manual) { $("#listReload").disabled = true; $("#listReload").textContent = "刷新中…"; }
  try {
    const d = await api("forum", { fid: lst.fid, page: 1 });
    lst.pages = d.pages;
    const updated = new Set();
    for (const t of d.topics) {
      const old = lst.topics.get(t.tid);
      if (!old || t.lastpost > old.lastpost) updated.add(t.tid);
      lst.topics.set(t.tid, t);
    }
    lst.refreshedAt = Date.now();
    renderList(updated);
  } catch (e) {
    if (manual) toast(`刷新失败：${e.message}`, 4000);
  } finally {
    if (manual) { $("#listReload").disabled = false; $("#listReload").textContent = "刷新"; }
  }
}

// view：thread=帖子，list=版面帖子列表，user=个人主页；离开时记住各自的滚动位置
function setView(view) {
  const prev = state.view;
  const top = $("#main").scrollTop;
  if (prev === "thread") state.threadScroll = top;
  else if (prev === "list") lst.scroll = top;
  else if (prev === "user") uh.scroll = top;
  state.view = view;
  const thread = view === "thread";
  $("#listView").classList.toggle("hidden", view !== "list");
  $("#userView").classList.toggle("hidden", view !== "user");
  ["#feed", "#topSentinel", "#sentinel"].forEach((s) => $(s).classList.toggle("hidden", !thread));
  if (!thread) { $("#newBanner").classList.add("hidden"); $("#posInfo").classList.add("hidden"); }
  $("#backBtn").textContent = thread ? "‹ 返回帖子列表" : "‹ 回到正在看的帖子";
}

async function showListView() {
  const fid = state.fid || lst.fid;
  if (fid !== lst.fid) Object.assign(lst, { fid, forum: "", topics: new Map(), page: 0, pages: 1, loaded: false, scroll: 0 });
  setView("list");
  if (!lst.loaded) {
    lst.loaded = true;
    $("#main").scrollTop = 0;
    await loadListPage();
    $("#main").scrollTop = 0;
  } else {
    renderList();
    $("#main").scrollTop = lst.scroll;
    refreshList(false);
  }
}

function showThreadView() {
  if (state.view === "thread") return;
  setView("thread");
}

function bindList() {
  $("#backBtn").onclick = () => {
    if (state.view === "thread") return showListView();
    showThreadView();
    $("#main").scrollTop = state.threadScroll || 0;
  };
  $("#listReload").onclick = () => refreshList(true);
  $("#listFeed").addEventListener("click", (e) => {
    const row = e.target.closest(".trow[data-tid]");
    if (!row) return;
    if (row.dataset.tid === state.tid) {
      showThreadView();
      $("#main").scrollTop = state.threadScroll || 0;
      return;
    }
    openThread(row.dataset.tid);
  });
  $("#main").addEventListener("scroll", () => {
    if (state.view !== "list") return;
    const m = $("#main");
    if (m.scrollHeight - m.scrollTop - m.clientHeight < 600) loadListPage();
  });
  setInterval(() => { if (state.view === "list" && !document.hidden) refreshList(false); }, LIST_REFRESH_SEC * 1000);
}

// ---------- 个人主页：他发的帖 / 他的回复 ----------
const uh = { uid: null, name: "", kind: "topics", items: [], page: 0, hidden: 0, more: true, loading: false, error: "",
  info: null, scroll: 0, gen: 0, saved: {}, from: "thread" };
const UH_LIST_KEYS = ["items", "page", "hidden", "more", "scroll"];

// 发帖 / 回复各自保留已加载的列表，来回切换不重新请求（NGA 对这类查询限流很紧）
function openUserHome(u, kind = "topics") {
  if (state.view !== "user") uh.from = state.view;
  else if (uh.uid === u.uid && uh.kind !== kind && !uh.error && uh.items.length)
    uh.saved[uh.kind] = Object.fromEntries(UH_LIST_KEYS.map((k) => [k, k === "scroll" ? $("#main").scrollTop : uh[k]]));
  setView("user");
  if (uh.uid === u.uid && uh.kind === kind && uh.items.length && !uh.error) {
    renderUserHome();
    $("#main").scrollTop = uh.scroll;
    return;
  }
  if (uh.uid !== u.uid) Object.assign(uh, { info: null, saved: {} });
  const saved = uh.saved[kind];
  Object.assign(uh, { uid: u.uid, name: u.name || (uh.uid === u.uid ? uh.name : ""), kind, items: [], page: 0,
    hidden: 0, more: true, loading: false, error: "", scroll: 0, gen: uh.gen + 1 }, saved || {});
  renderUserHome();
  $("#main").scrollTop = uh.scroll;
  if (saved) uhFillIfShort(); else loadUserHome();
}

// 没权限的条目会被过滤掉，一页可能显示不了几条，内容不满一屏就接着翻
function uhFillIfShort() {
  const m = $("#main");
  if (state.view === "user" && uh.more && m.scrollHeight - m.scrollTop - m.clientHeight < 600) loadUserHome();
}

function retryUserHome() {
  clearInterval(uh.retryTimer);
  uh.retryAt = 0;
  uh.error = "";
  uh.more = true;
  loadUserHome();
}

function leaveUserHomeBack() {
  if (uh.from === "list") return showListView();
  showThreadView();
  $("#main").scrollTop = state.threadScroll || 0;
}

async function loadUserHome() {
  if (uh.loading || !uh.more) return;
  uh.loading = true;
  const gen = uh.gen;
  renderUserHome();
  try {
    const d = await api("userhome", { uid: uh.uid, kind: uh.kind, page: uh.page + 1 });
    if (gen !== uh.gen) return;
    if (d.user) uh.info = d.user;
    uh.page = d.page;
    uh.more = d.more;
    uh.items.push(...d.items);
    uh.hidden += d.hidden || 0;
  } catch (e) {
    if (gen !== uh.gen) return;
    uh.error = e.message;
    uh.more = false;
    if (e.retry) uhScheduleRetry(e.retry, gen);
  }
  uh.loading = false;
  renderUserHome();
  uhFillIfShort();
}

// 被 NGA 限流时倒计时，到点自动重试（离开主页就不再自动请求）
function uhScheduleRetry(sec, gen) {
  clearInterval(uh.retryTimer);
  uh.retryAt = Date.now() + sec * 1000;
  uh.retryTimer = setInterval(() => {
    if (gen !== uh.gen || state.view !== "user") return clearInterval(uh.retryTimer);
    if (Date.now() < uh.retryAt) return renderUhMore();
    clearInterval(uh.retryTimer);
    retryUserHome();
  }, 1000);
}

function userTopicRow(t) {
  const pages = Math.ceil((t.replies + 1) / 20);
  return `<div class="trow" data-tid="${esc(t.tid)}">
    <div class="t-replies">${t.replies}</div>
    <div class="t-main">
      <div class="t-subject">${t.forum ? `<span class="t-forum">${esc(t.forum)}</span>` : ""}${esc(t.subject)}${pages > 1 ? `<span class="t-pages">[${pages} 页]</span>` : ""}</div>
      <div class="t-author">发表于 ${fmtTime(t.postdate)}</div>
    </div>
    <div class="t-last"><b>${esc(t.lastposter)}</b>${t.lastpost ? agoText(t.lastpost) : ""}</div>
  </div>`;
}

function userReplyRow(r) {
  return `<div class="urow" data-tid="${esc(r.tid)}" data-pid="${esc(r.pid)}" data-ts="${r.ts}" title="点击跳到这条回复所在的楼层">
    <div class="u-head">${r.forum ? `<span class="t-forum">${esc(r.forum)}</span>` : ""}<b>${esc(r.subject)}</b><span class="u-time">${fmtTime(r.ts)}</span></div>
    <div class="content">${renderContent(r.content)}</div>
  </div>`;
}

function renderUserHome() {
  const i = uh.info || {};
  const name = i.name || uh.name || `UID:${uh.uid}`;
  $("#uhName").textContent = `${name} 的主页`;
  const meta = [`UID ${uh.uid}`];
  if (i.regdate) meta.push(`注册于 ${fmtTime(i.regdate).slice(0, 10)}`);
  if (i.ipLoc) meta.push(`属地 ${i.ipLoc}`);
  if (i.group) meta.push(i.group);
  if (i.fans) meta.push(`${i.fans} 人关注`);
  $("#uhMeta").textContent = meta.join(" · ");
  $("#uhAvatar").classList.toggle("hidden", !i.avatar);
  if (i.avatar) $("#uhAvatar").src = i.avatar;
  $("#uhNga").href = `https://bbs.nga.cn/nuke.php?func=ucp&uid=${encodeURIComponent(uh.uid)}`;
  $$("[data-uhkind]").forEach((b) => b.classList.toggle("active", b.dataset.uhkind === uh.kind));
  $("#uhTip").textContent = uh.kind === "topics" ? "他作为楼主发的帖子，按发帖时间从新到旧，点击打开"
    : "他在各帖里的回复，按回复时间从新到旧，点击跳到那一楼";
  const row = uh.kind === "topics" ? userTopicRow : userReplyRow;
  $("#uhFeed").innerHTML = uh.items.map(row).join("");
  $("#uhBack").textContent = uh.from === "list" ? "‹ 返回帖子列表" : "‹ 返回帖子";
  renderUhMore();
  scheduleNameFill();
}

function renderUhMore() {
  const none = uh.kind === "topics" ? "没有发过帖子" : "没有可查看的回复";
  const hidden = uh.hidden ? ` · 另有 ${uh.hidden} 条 NGA 不开放查看（太久远或版面无权限），已隐藏` : "";
  const left = Math.ceil(((uh.retryAt || 0) - Date.now()) / 1000);
  const retry = '<a href="#" onclick="retryUserHome();return false">立即重试</a>';
  $("#uhMore").innerHTML = uh.error && left > 0
    ? `<span class="err">NGA 限制了你账号按用户查询的频率（防刷），${left >= 60 ? `${Math.floor(left / 60)} 分 ${left % 60} 秒` : `${left} 秒`}后自动重试</span>　${retry}`
    : uh.error ? `<span class="err">读取失败：${esc(uh.error)}</span>　${retry}`
    : uh.loading ? '<span class="spinner"></span>加载中…'
    : uh.more ? `继续下滑加载更多${hidden}` : (uh.items.length ? `没有更多了 · 共 ${uh.items.length} 条` : none) + hidden;
}

// 从主页打开帖子后，「↩ 返回」回到主页原来的位置
function leaveUserHome() {
  setJumpBack(null);
  setJumpBack({ user: { uid: uh.uid, name: uh.name || (uh.info && uh.info.name) }, kind: uh.kind });
}

async function openPostAt(tid, pid, ts) {
  setView("thread");
  state.gen++;
  state.tid = tid;
  localStorage.setItem("tid", tid);
  state.authorid = null;
  setMode();
  renderThreadSelect();
  setRange(null, null);
  $$("[data-range]").forEach((x) => x.classList.remove("active"));
  state.order = "asc";
  $$(".order").forEach((x) => x.classList.toggle("active", x.dataset.order === "asc"));
  // 定位页码期间楼层区是空的，不锁住的话「滚到边自动加载」会按旧视图的页码去拉
  state.loading = true;
  $("#feed").innerHTML = "";
  updateFooter('<span class="spinner"></span>正在定位这条回复所在的页…');
  let page = 1;
  try {
    page = pid && pid !== "0" ? (await api("pidpage", { pid })).page : 1;
  } catch (e) {
    try { page = (await api("locate", { tid, ts })).page; } catch (e2) { /* 定位失败就从第一页看 */ }
  }
  startView({ page, scrollTo: pid && pid !== "0" ? { pid } : { lou: 0 }, jump: true });
}

function bindUserHome() {
  $$("[data-uhkind]").forEach((b) => b.onclick = () => openUserHome({ uid: uh.uid, name: uh.name }, b.dataset.uhkind));
  $("#uhBack").onclick = leaveUserHomeBack;
  $("#uhFeed").addEventListener("click", (e) => {
    const at = e.target.closest(".at[data-uid]");
    if (at) return openUserHome({ uid: at.dataset.uid, name: at.textContent.replace(/^@/, "").trim() });
    if (e.target.closest("a, .pimg, summary")) return;
    const row = e.target.closest("[data-tid]");
    if (!row) return;
    leaveUserHome();
    if (row.dataset.ts) openPostAt(row.dataset.tid, row.dataset.pid, +row.dataset.ts);
    else openThread(row.dataset.tid, true);
  });
  $("#uhFeed").addEventListener("click", (e) => {
    const img = e.target.closest(".pimg");
    if (!img) return;
    $("#lightbox").querySelector("img").src = img.currentSrc || img.src;
    $("#lightbox").classList.remove("hidden");
  });
  $("#main").addEventListener("scroll", () => {
    if (state.view !== "user") return;
    const m = $("#main");
    if (m.scrollHeight - m.scrollTop - m.clientHeight < 600) loadUserHome();
  });

  // 右键用户名：进入主页 / 只看他在本帖的发言
  const menu = $("#ctxMenu");
  const hide = () => menu.classList.add("hidden");
  document.addEventListener("contextmenu", (e) => {
    const el = e.target.closest && e.target.closest("#feed .uname[data-uid], #feed .at[data-uid], #uhFeed .at[data-uid]");
    if (!el) return hide();
    e.preventDefault();
    const u = { uid: el.dataset.uid, name: el.textContent.replace(/^@/, "").trim() };
    const inThread = !!el.closest("#feed");
    menu.innerHTML = `<div class="ctx-title">${esc(u.name)}</div>
      <a data-act="home">进入个人主页</a>
      ${inThread ? '<a data-act="only">只看他在本帖的发言</a>' : ""}
      <a data-act="nga">在 NGA 打开他的主页</a>`;
    menu.onclick = (ev) => {
      const act = ev.target.dataset.act;
      if (!act) return;
      hide();
      if (act === "home") openUserHome(u);
      else if (act === "only") viewUser(u);
      else window.open(`https://bbs.nga.cn/nuke.php?func=ucp&uid=${encodeURIComponent(u.uid)}`, "_blank");
    };
    menu.classList.remove("hidden");
    const w = menu.offsetWidth, h = menu.offsetHeight;
    menu.style.left = `${Math.min(e.clientX, innerWidth - w - 4)}px`;
    menu.style.top = `${Math.min(e.clientY, innerHeight - h - 4)}px`;
  });
  document.addEventListener("click", (e) => { if (!e.target.closest("#ctxMenu")) hide(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hide(); });
  $("#main").addEventListener("scroll", hide, { passive: true });
}

function bind() {
  $("#themeSel").value = document.documentElement.dataset.theme;
  $("#themeSel").onchange = () => {
    document.documentElement.dataset.theme = $("#themeSel").value;
    localStorage.setItem("theme", $("#themeSel").value);
  };
  renderThreadSelect();
  $("#tidSelect").onchange = () => openThread($("#tidSelect").value);
  $("#openBtn").onclick = () => {
    const tid = parseTid($("#tidInput").value);
    if (!tid) return toast("无法识别 tid，请输入帖子链接或数字");
    $("#tidInput").value = "";
    openThread(tid);
  };
  $("#tidInput").addEventListener("keydown", (e) => e.key === "Enter" && $("#openBtn").click());
  $("#refreshBtn").onclick = refresh;
  $("#allBtn").onclick = () => { state.authorid = null; setMode(); startView(); };
  $("#opBtn").onclick = () => {
    if (!state.topic) return;
    state.authorid = state.topic.authorid;
    setMode();
    startView();
  };
  $("#userBtn").onclick = () => {
    $("#userRow").classList.toggle("hidden");
    if (!$("#userRow").classList.contains("hidden")) $("#userInput").focus();
  };
  $("#userGo").onclick = async () => {
    const name = $("#userInput").value.trim();
    if (!name) return toast("请输入昵称");
    $("#userGo").disabled = true;
    try {
      viewUser(await api("user", { name }));
    } catch (e) {
      toast(e.message, 5000);
    } finally {
      $("#userGo").disabled = false;
    }
  };
  $("#userInput").addEventListener("keydown", (e) => e.key === "Enter" && $("#userGo").click());
  // 点引用框/回复条：在本页跳到原楼（引用别的帖子时链接仍在 NGA 打开）
  $("#feed").addEventListener("click", (e) => {
    const t = jumpTargetOf(e, state.tid);
    if (!t) return;
    e.preventDefault();
    jumpTo(t);
  });
  // 点任何位置的用户名（楼层左栏、引用框、回复条、正文 @）：只看这个人
  $("#feed").addEventListener("click", (e) => {
    const el = e.target.closest(".uname[data-uid], .at[data-uid]");
    if (!el) return;
    viewUser({ uid: el.dataset.uid, name: el.textContent.replace(/^@/, "").trim() });
  });
  $$(".order").forEach((b) => b.onclick = () => {
    state.order = b.dataset.order;
    $$(".order").forEach((x) => x.classList.toggle("active", x === b));
    startView();
  });
  $$("[data-range]").forEach((b) => b.onclick = () => {
    const n = nowTs();
    const map = {
      "1h": [n - 3600, null], "3h": [n - 3 * 3600, null], today: [startOfDay(0), null],
      yesterday: [startOfDay(-1), startOfDay(0) - 1], "7d": [n - 7 * 86400, null], all: [null, null],
    };
    setRange(...map[b.dataset.range]);
    $$("[data-range]").forEach((x) => x.classList.toggle("active", x === b && b.dataset.range !== "all"));
    startView();
  });
  $("#applyRange").onclick = () => {
    const f = $("#fromInput").value, t = $("#toInput").value;
    const from = f ? Math.floor(new Date(f) / 1000) : null;
    const to = t ? Math.floor(new Date(t) / 1000) + 59 : null;
    if (from && to && from > to) return toast("开始时间不能晚于结束时间");
    setRange(from, to);
    $$("[data-range]").forEach((x) => x.classList.remove("active"));
    startView();
  };
  $("#jumpBtn").onclick = () => {
    const lou = parseInt($("#jumpInput").value, 10);
    if (isNaN(lou) || lou < 0) return toast("请输入楼层号");
    if (!state.authorid && state.topic && lou >= state.topic.rows) return toast(`本帖目前只有 #0 ~ #${state.topic.rows - 1}`);
    jumpTo({ lou });
  };
  $("#jumpBackBtn").onclick = jumpBack;
  $("#jumpInput").addEventListener("keydown", (e) => e.key === "Enter" && $("#jumpBtn").click());

  $("#autoChk").onchange = $("#autoSec").onchange = () => {
    clearInterval(state.autoTimer);
    if ($("#autoChk").checked) state.autoTimer = setInterval(refresh, +$("#autoSec").value * 1000);
  };

  $("#newBanner").onclick = () => {
    const mode = $("#newBanner").dataset.mode;
    hideBanner();
    if (mode === "switch") {
      state.order = "chat";
      setRange(null, null);
      $$(".order").forEach((x) => x.classList.toggle("active", x.dataset.order === "chat"));
      startView();
    } else if (mode === "bottom") scrollToBottom();
    else $("#main").scrollTop = 0;
  };
  const toTop = () => { $("#main").scrollTop = 0; };
  // 「底部」= 回到最新。最新在下且不限结束时间时最新楼层就在底部；从头看、跳转浏览或限定了结束时间时，
  // 已加载的内容到不了今天，改回最新在下重新加载（保留只看楼主 / 指定用户）
  const toBottom = () => {
    if (state.view !== "thread" || (state.order === "chat" && !state.to)) return scrollToBottom();
    state.order = "chat";
    $$(".order").forEach((x) => x.classList.toggle("active", x.dataset.order === "chat"));
    setRange(null, null);
    $$("[data-range]").forEach((x) => x.classList.remove("active"));
    startView();
  };
  $("#topBtn").onclick = toTop;
  $("#bottomBtn").onclick = toBottom;
  let posPending = false;
  $("#main").addEventListener("scroll", () => {
    state.atBottom = isAtBottom();
    const mode = $("#newBanner").dataset.mode;
    if ((mode === "top" && $("#main").scrollTop < 40) || (mode === "bottom" && state.atBottom)) hideBanner();
    if (!posPending) { posPending = true; requestAnimationFrame(() => { posPending = false; updatePos(); }); }
    // 停在顶部时继续往上滑，交叉监听不会再触发，这里主动补一次
    if (state.order !== "chat" && !state.upDone && !state.loading && topNear()) loadOlder();
  });
  $("#main").addEventListener("wheel", (e) => {
    if (e.deltaY < 0 && state.order !== "chat" && !state.upDone && !state.loading && topNear()) loadOlder();
  }, { passive: true });
  // 图片/表情加载会撑高内容，停在底部时继续贴底
  document.addEventListener("load", (e) => {
    if (!(e.target instanceof HTMLImageElement) || state.view !== "thread") return;
    const a = state.anchor;
    if (a && Date.now() < a.until && a.el.isConnected) return a.el.scrollIntoView({ block: "start" });
    if (state.order === "chat" && state.atBottom) scrollToBottom();
  }, true);
  ["wheel", "mousedown", "keydown"].forEach((ev) => $("#main").addEventListener(ev, () => { state.anchor = null; }, { passive: true }));
  document.addEventListener("keydown", (e) => {
    if (e.target.closest && e.target.closest("input, select, textarea")) return;
    if (document.body.classList.contains("vol-mode")) return;
    if (e.key === "Home") { e.preventDefault(); toTop(); }
    if (e.key === "End") { e.preventDefault(); toBottom(); }
  });
  window.addEventListener("pagehide", () => navigator.sendBeacon("/api/bye"));
  setInterval(() => fetch("/api/ping").catch(() => {}), 15000);

  $("#feed").addEventListener("click", (e) => {
    const img = e.target.closest(".pimg");
    if (!img) return;
    const lb = $("#lightbox");
    lb.querySelector("img").src = img.currentSrc || img.src;
    lb.classList.remove("hidden");
  });
  $("#lightbox").onclick = () => $("#lightbox").classList.add("hidden");
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") $("#lightbox").classList.add("hidden");
    if (e.key === "F5") { e.preventDefault(); if (document.body.classList.contains("vol-mode")) window.volRefresh(); else refresh(); }
  });

  document.addEventListener("error", (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.dataset.orig || img.dataset.proxied) return;
    img.dataset.proxied = "1";
    img.src = `/img?u=${encodeURIComponent(img.dataset.orig)}`;
  }, true);

  new IntersectionObserver((ents) => { if (state.order !== "chat" && ents.some((x) => x.isIntersecting)) loadMore(); },
    { root: $("#main"), rootMargin: `0px 0px ${PREFETCH_PX}px 0px` }).observe($("#sentinel"));
  new IntersectionObserver((ents) => {
    if (!ents.some((x) => x.isIntersecting)) return;
    if (state.order === "chat") loadMore(); else loadOlder();
  }, { root: $("#main"), rootMargin: `${PREFETCH_PX}px 0px 0px 0px` }).observe($("#topSentinel"));
}

function updatePos() {
  const main = $("#main");
  const box = main.getBoundingClientRect();
  const el = document.elementFromPoint(box.left + box.width / 2, box.top + 30);
  const post = el && el.closest(".post");
  const info = $("#posInfo");
  if (!post || main.scrollTop < 40) { info.classList.add("hidden"); return; }
  const time = post.querySelector(".ptime");
  info.textContent = `当前 ${floorLabel(+post.dataset.lou)}${time ? " · " + time.textContent : ""}`;
  info.classList.remove("hidden");
}

// ---------- NGA 账号 ----------
async function postApi(path, body) {
  const r = await fetch(`/api/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}

async function refreshAccount() {
  let s;
  try { s = await api("nga/status", {}); } catch (e) { return null; }
  state.account = s;
  $(".account").classList.toggle("out", !s.logged_in);
  $("#acctText").textContent = s.logged_in ? `已登录：${s.name}` : "NGA 账号：未登录";
  $("#loginBtn").textContent = s.logged_in ? "退出" : s.login.state === "waiting" ? "登录中…" : "登录 NGA";
  $("#acctHint").classList.toggle("hidden", s.logged_in);
  return s;
}

async function afterLoginChange(msg) {
  toast(msg, 3000);
  await refreshAccount();
  startView();
}

function pollLogin() {
  clearInterval(pollLogin._t);
  pollLogin._t = setInterval(async () => {
    const s = await refreshAccount();
    if (!s || s.login.state === "waiting") return;
    clearInterval(pollLogin._t);
    if (s.login.state === "success") afterLoginChange(`${s.login.message}，正在重新加载帖子`);
    else if (s.login.state === "failed") toast(s.login.message, 5000);
  }, 2000);
}

function bindAccount() {
  $("#loginBtn").onclick = async () => {
    if (state.account && state.account.logged_in) {
      if (!confirm("确定退出 NGA 登录？退出后部分昵称会显示为 UID。")) return;
      await postApi("nga/logout");
      return afterLoginChange("已退出登录");
    }
    try {
      const d = await postApi("nga/login");
      toast("已打开 NGA 登录窗口，请在那个窗口里登录，完成后会自动关闭", 6000);
      $("#loginBtn").textContent = "登录中…";
      pollLogin();
    } catch (e) {
      toast(e.message, 5000);
    }
  };
  $("#cookieLink").onclick = async (e) => {
    e.preventDefault();
    const cookie = prompt("粘贴 NGA 的 Cookie（浏览器登录 NGA 后按 F12 → 网络 → 任意请求的 Cookie 请求头），需包含 ngaPassportUid 和 ngaPassportCid：");
    if (!cookie) return;
    try {
      const d = await postApi("nga/cookie", { cookie });
      afterLoginChange(`登录成功：${d.name}，正在重新加载帖子`);
    } catch (err) {
      toast(err.message, 5000);
    }
  };
}

function viewUser(u) {
  if (state.topic && u.uid === state.topic.authorid) return $("#opBtn").click();
  state.authorid = u.uid;
  state.viewUser = u;
  $("#userInput").value = u.name;
  setMode();
  startView();
}

function setMode() {
  const k = viewKind();
  $("#allBtn").classList.toggle("active", !k);
  $("#opBtn").classList.toggle("active", k === "op");
  $("#userBtn").classList.toggle("active", k === "user");
  $("#userRow").classList.toggle("hidden", k !== "user" && !$("#userInput").matches(":focus"));
}

(async function init() {
  const qs = new URLSearchParams(location.search);
  if (parseTid(qs.get("tid") || "")) state.tid = parseTid(qs.get("tid"));
  if (["asc", "desc", "chat"].includes(qs.get("order"))) state.order = qs.get("order");
  $$(".order").forEach((x) => x.classList.toggle("active", x.dataset.order === state.order));
  bind();
  bindList();
  bindUserHome();
  bindAccount();
  refreshAccount().then((s) => { if (s && s.login.state === "waiting") pollLogin(); });
  try { state.smiles = window.SMILES = await api("smiles", {}); } catch (e) { console.warn("表情表加载失败", e); }
  const range = qs.get("range");
  if (qs.get("op") === "1") {
    const last = await api("page", { tid: state.tid, page: "e" });
    state.authorid = last.authorid;
    setMode();
  }
  if (qs.get("user")) {
    try {
      const u = await api("user", { name: qs.get("user") });
      state.authorid = u.uid;
      state.viewUser = u;
      $("#userInput").value = u.name;
      setMode();
    } catch (e) { toast(e.message, 5000); }
  }
  if (range) document.querySelector(`[data-range="${range}"]`)?.click();
  else await startView();
  if (qs.get("view") === "list") showListView();
})();
