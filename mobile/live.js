"use strict";
// NGA 实时版：页面以 https://bbs.nga.cn/ 为源运行（Scriptable WebView 的 baseURL），直接同源请求 NGA。

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const PRESETS = [
  { tid: "47288722", title: "自立自强，科学技术打头阵----救赎版" },
];
const BATCH_PAGES = 2;
const MAX_AUTO_PAGES = 40;
const PREFETCH_PX = 900;
const DEFAULT_FID = "510567";
// 接口里子版面返回的是上级版面名（如「杂谈」），常用的这里写死显示名
const FORUM_NAMES = { "510567": "[股市]技术分析" };
// 每次打开都回到这帖。上次点进别的帖会写进 live_tid，下次启动就会离开默认帖，返回也跟着去了那个帖的版面。
const HOME_TID = PRESETS[0].tid;
const THREAD_BOARDS = { [HOME_TID]: DEFAULT_FID };

const st = {
  tid: HOME_TID,
  mode: "all",
  authorid: null,
  user: null,
  topic: null,
  lastPage: 1,
  loPage: 1,
  hiPage: 1,
  posts: new Map(),
  users: {},
  loading: false,
  done: false,
  gen: 0,
  atBottom: true,
  refreshedAt: 0,
  autoTimer: null,
  view: "thread",
  fid: DEFAULT_FID,
  backs: [],
};
let names = {};
try { names = JSON.parse(localStorage.getItem("live_names") || "{}"); } catch (e) { names = {}; }

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const nowTs = () => Math.floor(Date.now() / 1000);
const fmt = (ts) => { const d = new Date(ts * 1000); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const hms = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const shortTime = (ts) => {
  const d = new Date(ts * 1000);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
};
const pageBottom = () => document.documentElement.scrollHeight - window.innerHeight;
// 只有真的停在最底下才跟随新楼层贴底，快看到底时不被拉下去
const isAtBottom = () => pageBottom() - window.scrollY < 40;
const scrollToBottom = () => { window.scrollTo(0, pageBottom()); st.atBottom = true; };

// ---------- 取数据（同源请求 NGA） ----------
// iOS WebView 里请求偶尔挂住不返回，没有超时的话 st.loading 永远是 true，上拉刷新和翻页都会失效
const FETCH_TIMEOUT = 15000;
function fetchT(url, opt = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), FETCH_TIMEOUT);
  return fetch(url, { ...opt, signal: ac.signal })
    .catch((e) => { throw e.name === "AbortError" ? new Error("NGA 响应超时") : e; })
    .finally(() => clearTimeout(t));
}
async function ngaFetch(path) {
  let r = await fetchT(path, { credentials: "include", cache: "no-store" });
  if (r.status === 403) {
    // 游客校验：拦截页里给出 guestJs 令牌，写入 Cookie 后重试（与 NGA 网页的做法一致）
    const html = await r.text();
    const m = html.match(/guestJs=([^;']+)/);
    if (!m) throw new Error("NGA 拒绝访问（403）");
    document.cookie = `guestJs=${m[1]}; path=/; max-age=3000`;
    await sleep(500);
    r = await fetchT(`${path}${path.includes("?") ? "&" : "?"}rand=${Math.floor(Math.random() * 1000)}`,
      { credentials: "include", cache: "no-store" });
  }
  if (!r.ok) {
    // NGA 的业务错误也走非 200，正文里带原因（如「帖子审核未通过」「需要登录」）
    const body = await r.text().catch(() => "");
    const m = body.match(/"error"\s*:\s*\[\s*"((?:[^"\\]|\\.)*)"/);
    let why = "";
    try { why = m ? JSON.parse(`"${m[1]}"`).replace(/^\d+:/, "") : ""; } catch (e) { why = ""; }
    throw new Error(why ? `NGA：${why}` : `NGA 返回 HTTP ${r.status}`);
  }
  return r;
}

// NGA 的 JSON 偶尔夹带原始控制字符（浏览器 JSON.parse 不认），也会偶发在中途截断
function parseNgaJson(text) {
  const body = text.replace(/^\s*window\.script_muti_get_var_store\s*=\s*/, "");
  try { return JSON.parse(body); } catch (e) { /* 清掉控制字符再试 */ }
  try { return JSON.parse(body.replace(/[\u0000-\u001f]/g, " ")); } catch (e) { return null; }
}

// 2026-11-29 起，登录状态下 NGA 的 read.php 会随机返回别的新帖；12-02 起 App 接口 app_api.php 也会，
// 实测 15%~45% 的请求串帖，另有偶发的「帖子被删除」等错误码，但每次独立，重试即可。
// 游客 read.php 不串帖，但部分帖子（如默认帖）已不允许访客访问。登录时走 App 接口并重试，两边都核对帖号。
const WRONG_THREAD = "NGA 返回了别的帖子（NGA 服务器的问题）";
const BOARD_CLOSED = "这个帖子所在的版面已关闭，NGA 不允许查看";
const NEED_LOGIN = "这个帖子需要登录 NGA 才能看：点右上角头像 → 登录 NGA";
const IN_REVIEW = "这个帖子正在 NGA 审核中，暂时看不了（帖主编辑后常会重新审核，过一会儿再点重试）";
const DELETED = "这个帖子已被删除或暂时隐藏，暂时看不了";
// 上午串帖 15%~45%、每次独立，重试即可；下午变成 100%（游客也被拒），重试只会加重。
// 所以只少量重试，连续串帖就熔断一段时间不再请求，冷却时间逐次翻倍（60 秒起，最长 10 分钟）
const APP_RETRY_MS = [0, 800, 2000];
const garble = { until: 0, cool: 60 };
const garbledMsg = (sec) => `NGA 正在给这个账号返回错乱的帖子（疑似请求太频繁被反爬），暂停读取 ${sec} 秒后自动恢复`;
// 帖子本身不可用的几种状态。NGA 串帖时也会随机返回别的帖子的这些状态，所以要看是否多数请求都一样
const statusKind = (m) => (/版面关闭/.test(m) ? BOARD_CLOSED : /审核/.test(m) ? IN_REVIEW : /删除/.test(m) ? DELETED : "");
function appFailure(errs) {
  const kinds = errs.map(statusKind);
  for (const k of [BOARD_CLOSED, IN_REVIEW, DELETED]) if (kinds.filter((x) => x === k).length * 2 >= kinds.length) return k;
  return `NGA 服务器不稳定，连续 ${errs.length} 次没读到这个帖子（最后一次：${errs[errs.length - 1]}），稍后再试`;
}
async function fetchPageApp(tid, page, authorid) {
  const body = new URLSearchParams({ tid: String(tid), page: String(page) });
  if (authorid) body.set("authorid", String(authorid));
  const r = await fetchT("/app_api.php?__lib=post&__act=list", { method: "POST", credentials: "include", cache: "no-store", body });
  const d = parseNgaJson(await r.text());
  if (!d) throw new Error(`NGA App 接口返回内容无法解析（HTTP ${r.status}）`);
  if (d.code !== 0) throw new Error(d.msg || `NGA App 接口错误 ${d.code}`);
  const rows = Array.isArray(d.result) ? d.result : [];
  if (rows.some((x) => String(x.tid) !== String(tid))) throw new Error(WRONG_THREAD);
  const users = {};
  for (const x of rows) if (x.author && x.author.uid) users[x.author.uid] = { uid: x.author.uid, username: x.author.username };
  return normalize({
    __T: { subject: d.tsubject, author: d.tauthor, authorid: d.tauthorid, fid: d.fid },
    __R: rows.map((x) => ({ lou: x.lou, pid: x.pid, authorid: x.author ? x.author.uid : x.authorid, postdatetimestamp: x.postdatetimestamp,
      postdate: x.postdate, subject: x.subject, content: x.content, score: x.vote_good || 0, alterinfo: x.alterinfo })),
    __U: users, __PAGE: d.currentPage, __R__ROWS_PAGE: d.perPage, __ROWS: d.vrows,
  });
}

// 游客读帖要带 guestJs Cookie，而页面里的请求没法只去掉登录 Cookie，所以游客请求交给 Scriptable 启动脚本：
// 页面把地址放进队列，脚本轮询取走，用原生 Request（不带 WebView 的登录 Cookie）读完再交回。旧版启动脚本没有这座桥
const nativeQ = { seq: 0, pending: [], wait: new Map() };
window.__nativeTake = () => JSON.stringify(nativeQ.pending.splice(0));
window.__nativeDone = (id, status, b64, err) => {
  const w = nativeQ.wait.get(id);
  if (!w) return;
  nativeQ.wait.delete(id);
  if (err) return w.fail(new Error(err));
  const bytes = Uint8Array.from(atob(b64 || ""), (c) => c.charCodeAt(0));
  w.ok({ status, text: new TextDecoder("gbk").decode(bytes) });
};
function nativeGuestGet(url) {
  return new Promise((ok, fail) => {
    const id = ++nativeQ.seq;
    nativeQ.wait.set(id, { ok, fail });
    nativeQ.pending.push({ id, url });
    setTimeout(() => { if (nativeQ.wait.delete(id)) fail(new Error("启动脚本没有响应")); }, 20000);
  });
}
async function guestOrThrow(tid, page, authorid, loginErr) {
  if (!window.__nativeBridge) {
    throw new Error(`${loginErr}。这是 NGA 登录状态读帖的 bug（官网登录也一样）。更新 Scriptable 启动脚本后会自动改用游客身份读；或者在 NGA 官网退出登录`);
  }
  try {
    const q = `tid=${tid}&page=${page}${authorid ? `&authorid=${authorid}` : ""}`;
    const r = await nativeGuestGet(`https://bbs.nga.cn/read.php?${q}&__output=11`);
    const d = parseNgaJson(r.text);
    if (!d) throw new Error(`HTTP ${r.status}，返回内容无法解析`);
    if (d.error) throw new Error(String(Array.isArray(d.error) ? d.error[0] : d.error[0]).replace(/^\d+:/, ""));
    const data = d.data || d;
    if (data.__T && data.__T.tid && String(data.__T.tid) !== String(tid)) throw new Error(WRONG_THREAD);
    return normalize(data);
  } catch (e) {
    throw new Error(`${loginErr}；游客身份也读不到（${e.message}）`);
  }
}

async function fetchPage(tid, page, authorid) {
  if (loggedUid()) {
    const wait = garble.until - Date.now();
    if (wait > 0) return guestOrThrow(tid, page, authorid, garbledMsg(Math.ceil(wait / 1000)));
    const errs = [];
    for (const ms of APP_RETRY_MS) {
      if (ms) await sleep(ms);
      try {
        const d = await fetchPageApp(tid, page, authorid);
        garble.cool = 60;
        return d;
      } catch (e) {
        // 「访客不能直接访问」说明登录已失效，退回 read.php
        if (/访客/.test(e.message)) { errs.length = 0; break; }
        errs.push(e.message);
        // 连续 3 次是同一种「帖子不可用」状态就是真的，不用再试
        const last = errs.slice(-3).map(statusKind);
        if (last.length === 3 && last[0] && last.every((k) => k === last[0])) break;
      }
    }
    if (errs.length && errs.every((m) => m === WRONG_THREAD)) {
      const cool = garble.cool;
      garble.until = Date.now() + cool * 1000;
      garble.cool = Math.min(cool * 2, 600);
      return guestOrThrow(tid, page, authorid, garbledMsg(cool));
    }
    if (errs.length) throw new Error(appFailure(errs));
  }
  try {
    return await fetchPageWeb(tid, page, authorid);
  } catch (e) {
    if (/访客不能/.test(e.message)) throw new Error(NEED_LOGIN);
    if (statusKind(e.message)) throw new Error(statusKind(e.message));
    throw e;
  }
}

async function fetchPageWeb(tid, page, authorid) {
  const q = `tid=${tid}&page=${page}${authorid ? `&authorid=${authorid}` : ""}`;
  let r = await ngaFetch(`/read.php?${q}&__output=11`);
  let text = await r.text();
  let d = parseNgaJson(text);
  if (!d) {
    r = await ngaFetch(`/read.php?${q}&__output=11&rand=${Math.floor(Math.random() * 1000)}`);
    text = await r.text();
    d = parseNgaJson(text);
  }
  if (!d) {
    // 两次都解析不了就退回解析 HTML 版
    try {
      const h = await fetchPageHtml(tid, page, authorid);
      if (h.posts.length) return h;
    } catch (e) { /* 用下面的报错 */ }
    const head = text.replace(/\s+/g, " ").slice(0, 60);
    throw new Error(`NGA 返回内容无法解析（HTTP ${r.status}，${text.length} 字，开头：${head}）`);
  }
  if (d.error) {
    const msg = Array.isArray(d.error) ? d.error[0] : (d.error[0] || JSON.stringify(d.error));
    throw new Error(String(msg).replace(/^\d+:/, ""));
  }
  const data = d.data || d;
  if (data.__T && data.__T.tid && String(data.__T.tid) !== String(tid)) throw new Error(WRONG_THREAD);
  return normalize(data);
}

function learnName(uid, name) {
  uid = String(uid);
  name = String(name || "").trim();
  if (!name || /^UID:?\d+$/.test(name) || name.startsWith("#anony")) return;
  names[uid] = name;
}
function saveNames() {
  try { localStorage.setItem("live_names", JSON.stringify(names)); } catch (e) { /* 存满时忽略 */ }
}

function normalize(d) {
  const topic = d.__T || {};
  if (topic.authorid && topic.author) learnName(topic.authorid, topic.author);
  let rows = d.__R || [];
  rows = Array.isArray(rows) ? rows : Object.values(rows);
  const posts = [];
  for (const r of rows) {
    if (!r || r.lou === undefined) continue;
    const content = String(r.content || "");
    for (const m of content.matchAll(/\[uid=(\d+)\]([^\[]{1,40})\[\/uid\]/g)) learnName(m[1], m[2]);
    posts.push({
      pid: r.pid || 0, lou: Number(r.lou), authorid: String(r.authorid || ""), ts: r.postdatetimestamp || 0,
      time: r.postdate || "", subject: r.subject || "", content, score: r.score || 0, alterinfo: r.alterinfo || "",
    });
  }
  const users = {};
  for (const [k, u] of Object.entries(d.__U || {})) {
    if (!u || typeof u !== "object" || u.uid === undefined) continue;
    learnName(u.uid, u.username);
    users[String(u.uid)] = { name: u.username || "" };
  }
  const per = d.__R__ROWS_PAGE || 20;
  const total = d.__ROWS || posts.length;
  saveNames();
  return {
    title: topic.subject || "", author: topic.author || "", authorid: String(topic.authorid || ""),
    fid: String(topic.fid || (d.__F && d.__F.fid) || ""),
    page: d.__PAGE || 1, pages: Math.max(1, Math.ceil(total / per)), rows: total, per, posts, users,
  };
}

// ---------- 版面帖子列表 ----------
// [股市]技术分析是杂谈（fid 510567）里的合集，不是整版杂谈。返回默认帖时进这个合集。
const STOCK = { fid: DEFAULT_FID, stid: "47206901", name: "[股市]技术分析" };
const lst = { board: { ...STOCK }, fid: STOCK.fid, stid: STOCK.stid, forum: STOCK.name, topics: new Map(), page: 0,
  pages: 1, loading: false, scrollY: 0, refreshedAt: 0, loaded: false, picked: false };
const brd = { cats: [], recent: [], scrollY: 0, loaded: false, loading: false, error: "", query: "",
  sel: localStorage.getItem("live_board_sel") || "recent" };

function asBoard(x) {
  if (x && typeof x === "object") {
    const b = { fid: String(x.fid || ""), stid: String(x.stid || ""), name: x.name || "", info: x.info || "" };
    if (b.stid === STOCK.stid || (b.fid === STOCK.fid && !b.stid)) return { ...STOCK, info: b.info || "" };
    if (!b.name && FORUM_NAMES[b.fid]) b.name = FORUM_NAMES[b.fid];
    return b;
  }
  const fid = String(x || DEFAULT_FID);
  if (fid === STOCK.fid) return { ...STOCK };
  return { fid, stid: "", name: FORUM_NAMES[fid] || "", info: "" };
}
function boardKey(b) { return `${b.stid || ""}#${b.fid}`; }

function decodeEntities(s) {
  const t = document.createElement("textarea");
  t.innerHTML = String(s || "");
  return t.value;
}

// key 必须按 UTF-8 编码：GBK 编码的中文关键词 NGA 会直接忽略，返回全站帖子
async function fetchList(page, key) {
  const q = (lst.stid ? `stid=${encodeURIComponent(lst.stid)}` : `fid=${encodeURIComponent(lst.fid)}`) + (key ? `&key=${encodeURIComponent(key)}` : "");
  const r = await ngaFetch(`/thread.php?${q}&page=${page}&__output=11`);
  const d = JSON.parse((await r.text()).replace(/^\s*window\.script_muti_get_var_store\s*=\s*/, ""));
  if (d.error) throw new Error(String(Array.isArray(d.error) ? d.error[0] : d.error[0]).replace(/^\d+:/, ""));
  const data = d.data || d;
  let rows = data.__T || [];
  rows = Array.isArray(rows) ? rows : Object.values(rows);
  const per = data.__T__ROWS_PAGE || 35;
  const f = data.__F || {};
  return {
    forum: f.set_topic_subject || f.name || "",
    pages: Math.max(1, Math.ceil((data.__ROWS || rows.length) / per)),
    topics: rows.filter((t) => t && t.tid).map((t) => ({
      tid: String(t.tid), subject: decodeEntities(t.subject), author: t.author || "", authorid: String(t.authorid || ""),
      postdate: t.postdate || 0, lastpost: t.lastpost || 0, lastposter: t.lastposter || "", replies: t.replies || 0,
      locked: Boolean((t.type || 0) & 1024),
    })),
  };
}

const ago = (ts) => {
  const s = nowTs() - ts;
  if (s < 60) return "刚刚";
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return fmt(ts);
};

function topicHtml(t, updated, mark) {
  const pages = Math.ceil((t.replies + 1) / 20);
  const title = mark ? esc(t.subject).replace(new RegExp(reEsc(esc(mark)), "gi"), (m) => `<mark>${m}</mark>`) : esc(t.subject);
  return `<article class="topic${updated ? " updated" : ""}${t.tid === st.tid ? " current" : ""}" data-tid="${esc(t.tid)}">
    <div class="t-title">${t.tid === st.tid ? '<span class="t-tag">正在看</span>' : ""}${title}</div>
    <div class="t-meta">
      <span>${esc(t.author)}</span>
      <span class="replies">回复 ${t.replies}${pages > 1 ? `（${pages} 页）` : ""}</span>
      <span>最后：${esc(t.lastposter)} ${ago(t.lastpost)}</span>
    </div>
  </article>`;
}

// 版面标题搜索：NGA thread.php 的 key 参数，只匹配标题，多个词时 NGA 返回「没有符合条件的结果」
const lsr = { q: "", topics: [], page: 0, pages: 1, rows: 0, loading: false, error: "", gen: 0, listScroll: 0 };
function lsUi() {
  const focused = document.activeElement === $("#lsInput");
  $("#lsCancel").classList.toggle("hidden", !lsr.q && !focused);
  $("#lsClear").classList.toggle("hidden", !$("#lsInput").value);
}
async function lsSearch() {
  const q = $("#lsInput").value.trim();
  $("#lsInput").blur();
  if (!q) return lsCancel();
  if (!lsr.q) lsr.listScroll = window.scrollY;
  Object.assign(lsr, { q, topics: [], page: 0, pages: 1, rows: 0, error: "", gen: lsr.gen + 1, loading: false });
  lsUi();
  window.scrollTo(0, 0);
  await lsLoadMore();
}
async function lsLoadMore() {
  if (!lsr.q || lsr.loading || lsr.page >= lsr.pages) return;
  const gen = lsr.gen;
  lsr.loading = true;
  renderList();
  try {
    const d = await fetchList(lsr.page + 1, lsr.q);
    if (gen !== lsr.gen) return;
    lsr.pages = d.pages;
    lsr.page += 1;
    const have = new Set(lsr.topics.map((t) => t.tid));
    lsr.topics.push(...d.topics.filter((t) => !have.has(t.tid)));
  } catch (e) {
    if (gen !== lsr.gen) return;
    if (/没有符合条件/.test(e.message)) lsr.pages = lsr.page;
    else lsr.error = e.message;
  } finally {
    if (gen === lsr.gen) { lsr.loading = false; renderList(); }
  }
}
function lsCancel() {
  $("#lsInput").value = "";
  $("#lsInput").blur();
  const was = !!lsr.q;
  Object.assign(lsr, { q: "", topics: [], error: "", gen: lsr.gen + 1, loading: false });
  lsUi();
  renderList();
  if (was) window.scrollTo(0, lsr.listScroll);
}
function renderSearchList() {
  const sub = /\s/.test(lsr.q) ? "（NGA 只支持单个词，多个词请去掉空格）" : "";
  $("#listFeed").innerHTML = (lsr.topics.length ? `<div class="ls-info">标题含「${esc(lsr.q)}」的帖子 · 已显示 ${lsr.topics.length} 个</div>` : "")
    + (lsr.topics.map((t) => topicHtml(t, false, lsr.q)).join("")
    || (lsr.loading ? "" : `<div class="empty">${lsr.error ? `搜索失败：${esc(lsr.error)}` : `本版没有标题含「${esc(lsr.q)}」的帖子${sub}`}</div>`));
  $("#listMore").textContent = lsr.loading ? "搜索中…" : lsr.error && lsr.topics.length ? `加载失败：${lsr.error}`
    : !lsr.topics.length ? "" : lsr.page >= lsr.pages ? "没有更多了" : "继续下滑加载更多";
}

function renderList(updated) {
  if (lsr.q) return renderSearchList();
  const list = [...lst.topics.values()].sort((a, b) => b.lastpost - a.lastpost);
  $("#listFeed").innerHTML = list.map((t) => topicHtml(t, updated && updated.has(t.tid))).join("")
    || `<div class="empty">${lst.loading ? "加载中…" : "没有帖子"}</div>`;
  const forum = lst.forum || (lst.board && lst.board.name) || FORUM_NAMES[lst.fid] || "";
  $("#listTitle").textContent = forum || "帖子列表";
  $("#listMore").textContent = lst.loading ? "加载中…" : lst.page >= lst.pages ? "没有更多了" : "继续下滑加载更多";
}

async function loadListPage() {
  if (lsr.q) return lsLoadMore();
  if (lst.loading || lst.page >= lst.pages) return;
  lst.loading = true;
  renderList();
  try {
    const d = await fetchList(lst.page + 1);
    if (!lst.forum) lst.forum = d.forum;
    lst.pages = d.pages;
    lst.page += 1;
    for (const t of d.topics) if (!lst.topics.has(t.tid)) lst.topics.set(t.tid, t);
    lst.refreshedAt = lst.refreshedAt || Date.now();
  } catch (e) {
    $("#listMore").textContent = `加载失败：${e.message}`;
  } finally {
    lst.loading = false;
    renderList();
  }
}

async function refreshList() {
  if (lst.loading || lsr.q) return -1;
  try {
    const d = await fetchList(1);
    if (!lst.forum) lst.forum = d.forum;
    lst.pages = d.pages;
    const updated = new Set();
    for (const t of d.topics) {
      const old = lst.topics.get(t.tid);
      if (!old || t.lastpost > old.lastpost) updated.add(t.tid);
      lst.topics.set(t.tid, t);
    }
    lst.refreshedAt = Date.now();
    const keepTop = window.scrollY < 40;
    renderList(lst.loaded ? updated : null);
    if (keepTop) window.scrollTo(0, 0);
    return updated.size;
  } catch (e) {
    return -1;
  }
}

async function showList(boardOrFid) {
  const b = asBoard(boardOrFid);
  if (boardKey(b) !== boardKey(lst.board)) {
    Object.assign(lst, { board: b, fid: b.fid, stid: b.stid, forum: b.name || "", topics: new Map(), page: 0, pages: 1, loaded: false, scrollY: 0 });
    $("#lsInput").value = "";
    Object.assign(lsr, { q: "", topics: [], error: "", gen: lsr.gen + 1, loading: false });
    lsUi();
  } else if (b.name) lst.forum = b.name;
  if (st.view === "thread") st.threadScroll = window.scrollY;
  showView("list");
  if (!lst.loaded) {
    lst.loaded = true;
    await loadListPage();
  } else {
    renderList();
    window.scrollTo(0, lst.scrollY);
    refreshList(false);
  }
}

// view：thread=帖子，list=版面帖子列表，boards=全部版面，user=个人主页
function showView(v) {
  if (sr.open) srClose();
  if (st.view === "user") uh.scrollY = window.scrollY;
  if (st.view === "list") lst.scrollY = window.scrollY;
  if (st.view === "boards") brd.scrollY = window.scrollY;
  st.view = v;
  const thread = v === "thread";
  ["#boardTop", "#boardFeed"].forEach((s) => $(s).classList.toggle("hidden", v !== "boards"));
  ["#listTop", "#listFeed", "#listMore"].forEach((s) => $(s).classList.toggle("hidden", v !== "list"));
  ["#userTop", "#uhFeed", "#uhMore"].forEach((s) => $(s).classList.toggle("hidden", v !== "user"));
  ["#top", "#feed", "#topMore", "#more", "#newTip"].forEach((s) => $(s).classList.toggle("hidden", !thread || (s === "#newTip")));
  $("#jumpBtn").classList.toggle("hidden", !thread);
  $("#jumpBack").classList.toggle("hidden", !thread || !st.backs.length);
}

async function fetchPageHtml(tid, page, authorid) {
  const r = await ngaFetch(`/read.php?tid=${tid}&page=${page}${authorid ? `&authorid=${authorid}` : ""}`);
  const html = new TextDecoder("gbk").decode(await r.arrayBuffer());
  const ct = html.match(/__CURRENT_TID\s*=\s*['"]?(\d+)/);
  if (ct && ct[1] !== String(tid)) throw new Error(WRONG_THREAD);
  const tm = html.match(/<title>([^<]*)<\/title>/);
  const title = tm ? decodeEntities(tm[1]).replace(/\s*NGA玩家社区.*$/, "").trim() : "";
  // setDefault(版面, 合集, 帖子号, 楼主 uid, ...)
  const dm = html.match(/commonui\.postArg\.setDefault\(\s*(\d+)\s*,\s*\d+\s*,\s*\d+\s*,\s*(\d+)/);
  const fm = html.match(/__CURRENT_FID\s*=\s*(\d+)/);
  const procRe = /commonui\.postArg\.proc\(\s*(\d+)\s*,(?:\s*\$\('[^']*'\)\s*,){7}\s*[^,]*,[^,]*,\s*(\d+)\s*,\s*(\d+)\s*,\s*[^,]*,\s*'(-?\d+)'\s*,\s*(\d+)\s*,\s*'([^']*)'\s*,\s*'(\d*)'\s*,\s*'([^']*)'/g;
  const rows = [];
  for (const m of html.matchAll(procRe)) {
    const [, lou, pid, , uid, ts, score, , alter] = m;
    const date = html.match(new RegExp(`id='postdate${lou}'[^>]*>([^<]+)<`));
    const content = html.match(new RegExp(`id='postcontent${lou}'[^>]*>([\\s\\S]*?)</(?:span|p)>`));
    rows.push({ lou, pid, authorid: uid, postdatetimestamp: Number(ts), postdate: date ? date[1].trim() : "",
      content: content ? content[1] : "", score: Number(score.split(",")[1] || 0), alterinfo: alter });
  }
  const um = html.match(/commonui\.userInfo\.setAll\(\s*(\{[\s\S]*?\})\s*\)\s*\n/);
  let users = {};
  try { users = um ? JSON.parse(um[1]) : {}; } catch (e) { users = {}; }
  const pm = html.match(/__PAGE\s*=\s*\{0:'[^']*',1:(\d+),2:(\d+),3:(\d+)\}/);
  const [pages, cur, per] = pm ? pm.slice(1).map(Number) : [1, 1, 20];
  return normalize({
    __T: st.topic && st.topic.tid === String(tid) ? { subject: st.topic.title || title, author: st.topic.author, authorid: st.topic.authorid }
      : { subject: title, authorid: dm ? dm[2] : "", fid: dm ? dm[1] : fm ? fm[1] : "" },
    __R: rows, __U: users, __PAGE: cur, __R__ROWS_PAGE: per,
    __ROWS: cur >= pages ? (pages - 1) * per + rows.length : pages * per,
  });
}

// ---------- 视图 ----------
function sortedPosts() {
  return [...st.posts.values()].sort((a, b) => a.lou - b.lou);
}
function nameOf(uid) {
  const u = st.users[uid];
  return names[uid] || (u && u.name && !/^UID:?\d+$/.test(u.name) ? u.name : "") || `UID:${uid}`;
}
function floorLabel(lou) {
  if (!st.authorid) return `#${lou}`;
  return lou === 0 ? "主楼" : `第${lou}帖`;
}
function postHtml(p, isNew) {
  const isOp = st.topic && p.authorid === st.topic.authorid;
  const alter = (p.alterinfo || "").match(/\[E(\d{9,})/);
  const hit = st.hit && String(p.pid) === st.hit.pid && Date.now() < st.hit.until;
  return `<article class="post${isOp ? " op" : ""}${isNew ? " new" : ""}${hit ? " hit" : ""}" data-lou="${p.lou}" data-pid="${esc(p.pid)}">
    <div class="phead">
      <span class="uname" data-uid="${esc(p.authorid)}">${esc(nameOf(p.authorid))}</span>
      ${isOp ? '<span class="tag">楼主</span>' : ""}
      ${p.score ? `<span class="score">赞 ${p.score}</span>` : ""}
      <span class="ptime">${shortTime(p.ts)}</span>
      <a class="floor" href="https://bbs.nga.cn/read.php?pid=${p.pid}" target="_blank">${floorLabel(p.lou)}</a>
    </div>
    ${p.lou === 0 && p.subject ? `<h3 class="subject">${esc(p.subject)}</h3>` : ""}
    <div class="content">${renderContent(p.content)}</div>
    ${alter ? `<div class="alter">最后编辑于 ${fmt(+alter[1])}</div>` : ""}
  </article>`;
}

function renderAll(newLous) {
  const list = sortedPosts();
  $("#feed").innerHTML = list.length ? list.map((p) => postHtml(p, newLous && newLous.has(p.lou))).join("")
    : `<div class="empty">${st.loading ? "加载中…" : "还没有发言"}</div>`;
  updateEdges();
}

// 刷新、往前翻、往后翻都只把新楼层插到顶部或底部，不重画整页：
// 重画会让所有图片重新加载、高度先塌再撑开，正在看的位置就被推来推去
function syncFeed(newLous) {
  const feed = $("#feed");
  const shown = new Set([...feed.querySelectorAll(".post")].map((x) => +x.dataset.lou));
  if (!shown.size) return renderAll(newLous);
  const max = Math.max(...shown), min = Math.min(...shown);
  const add = sortedPosts().filter((p) => !shown.has(p.lou));
  const above = add.filter((p) => p.lou < min), below = add.filter((p) => p.lou > max);
  // 中间插楼（极少见）只能整页重画
  if (above.length + below.length !== add.length) return renderAll(newLous);
  const html = (list) => list.map((p) => postHtml(p, newLous && newLous.has(p.lou))).join("");
  saveAnchor();
  if (above.length) feed.insertAdjacentHTML("afterbegin", html(above));
  if (below.length) feed.insertAdjacentHTML("beforeend", html(below));
  keepReading();
  updateEdges();
}

// 阅读位置锚点：屏幕顶部那一楼和它离屏幕顶的距离。上方插了楼、图片加载撑高时按它把位置拉回来；
// 变化发生在锚点下方时它的位置不变，也就不会滚动。iOS Safari 不支持 CSS overflow-anchor，只能自己做。
const reading = { pid: null, off: 0 };
function saveAnchor() {
  if (st.view !== "thread" || sr.open) return;
  const top = $("#top").offsetHeight;
  // 楼与楼之间有间隙，点不中就往下多试几处
  for (const dy of [6, 24, 48, 96]) {
    const el = document.elementFromPoint(window.innerWidth / 2, top + dy);
    const post = el && el.closest("#feed .post");
    if (post) { reading.pid = post.dataset.pid; reading.off = post.getBoundingClientRect().top; return; }
  }
}
function keepReading() {
  if (st.view !== "thread" || sr.open) return;
  const a = st.anchor;
  const flash = a && Date.now() < a.until && postByPid(a.pid);
  if (flash) return scrollToEl(flash);
  if (st.atBottom && !st.jump) return scrollToBottom();
  const el = reading.pid && postByPid(reading.pid);
  if (!el) return;
  const d = el.getBoundingClientRect().top - reading.off;
  if (Math.abs(d) >= 1) window.scrollBy(0, d);
}

function updateEdges() {
  $("#topMore").textContent = st.done ? "没有更早的了" : st.loading ? "加载中…" : "继续上滑加载更早的";
  if (st.pulling) return;
  const t = st.refreshedAt ? hms(new Date(st.refreshedAt)) : "--";
  if (st.jump) $("#more").textContent = st.loading ? "加载中…" : "继续下滑加载更新的楼层（接上最新后恢复实时刷新）";
  else $("#more").textContent = `${t} 刷新 · 继续上拉立即刷新`;
}

function addPosts(d) {
  Object.assign(st.users, d.users);
  for (const p of d.posts) st.posts.set(p.lou, p);
}

async function start() {
  const gen = ++st.gen;
  st.posts = new Map();
  st.users = {};
  st.done = false;
  st.jump = false;
  setBack(null);
  st.loading = true;
  renderAll();
  try {
    const d = await fetchPage(st.tid, "e", st.authorid);
    if (gen !== st.gen) return;
    const same = st.topic && st.topic.tid === st.tid;
    st.topic = { tid: st.tid, title: d.title || (same ? st.topic.title : ""), author: d.author || (same ? st.topic.author : ""),
      authorid: d.authorid || (same ? st.topic.authorid : ""), rows: d.rows };
    st.per = d.per;
    st.fid = THREAD_BOARDS[String(st.tid)] || d.fid || st.fid;
    rememberThread(st.tid, d.title);
    st.lastPage = st.loPage = st.hiPage = d.page;
    addPosts(d);
    st.done = d.page <= 1;
    st.refreshedAt = Date.now();
    st.loading = false;
    await fillOlder(gen);
    if (gen !== st.gen) return;
    renderAll();
    scrollToBottom();
  } catch (e) {
    if (gen !== st.gen) return;
    st.loading = false;
    const msg = st.authorid && /找不到内容|没有更多页/.test(e.message) ? "这个用户在本帖没有发言" : `读取失败：${e.message}`;
    $("#feed").innerHTML = `<div class="empty err">${esc(msg)}</div>`;
    $("#topMore").textContent = "";
    $("#more").textContent = "";
  }
}

// 首屏楼层太少时（最后一页刚翻页、只看某人）自动往前补页
async function fillOlder(gen) {
  let n = 0;
  while (!st.done && n < MAX_AUTO_PAGES && gen === st.gen && st.posts.size < 30) {
    await loadOlder(gen, true);
    n++;
  }
}

async function loadOlder(gen, silent) {
  if (st.loading || st.done) return;
  st.loading = true;
  if (!silent) updateEdges();
  try {
    const pages = [];
    for (let p = st.loPage - 1; p >= 1 && pages.length < BATCH_PAGES; p--) pages.push(p);
    const ds = await Promise.all(pages.map((p) => fetchPage(st.tid, p, st.authorid)));
    if (gen !== st.gen) return;
    ds.forEach(addPosts);
    st.loPage = Math.min(...pages);
    st.done = st.loPage <= 1;
    st.loading = false;
    if (!silent) syncFeed();
  } catch (e) {
    st.loading = false;
    if (!silent) $("#topMore").textContent = `加载失败：${e.message}`;
  }
}

async function refresh(manual) {
  // 加载失败（没有楼层或还停在上一个帖子的信息）时，手动刷新就是重新加载
  if (manual && !st.loading && (!st.topic || st.topic.tid !== st.tid || !st.posts.size)) {
    await start();
    return st.posts.size ? 0 : -1;
  }
  // 跳转浏览时页面和最新楼层之间隔着很多页：自动刷新跳过，手动刷新直接回到最新
  if (st.jump && st.topic) {
    if (manual) await start();
    return manual ? 0 : undefined;
  }
  if (st.loading || !st.topic) return;
  try {
    const before = new Set(st.posts.keys());
    const last = await fetchPage(st.tid, "e", st.authorid);
    st.topic.rows = last.rows;
    const pages = [];
    for (let p = st.hiPage; p < last.page; p++) pages.push(p);
    const ds = await Promise.all(pages.map((p) => fetchPage(st.tid, p, st.authorid)));
    ds.forEach(addPosts);
    addPosts(last);
    st.hiPage = st.lastPage = last.page;
    st.refreshedAt = Date.now();
    const fresh = new Set([...st.posts.keys()].filter((k) => !before.has(k)));
    const stick = isAtBottom();
    // 新楼层只追加在下方；停在中间看时位置不动，只提示有新楼
    syncFeed(fresh);
    if (stick) scrollToBottom();
    else if (fresh.size) showTip(`↓ 新增 ${fresh.size} 楼`);
    return fresh.size;
  } catch (e) {
    return -1;
  }
}

function showTip(text) {
  const t = $("#newTip");
  t.textContent = text;
  t.classList.remove("hidden");
  clearTimeout(showTip._t);
  showTip._t = setTimeout(() => t.classList.add("hidden"), 6000);
}

// ---------- 楼层跳转 / 引用跳转 ----------
// target：{ pid, page }（引用）或 { lou }（全帖楼号）。只看某人时页面上的 lou 是此人的第几帖，不能按楼号找
function findPost(t) {
  if (t.pid) return document.querySelector(`#feed .post[data-pid="${t.pid}"]`);
  return document.querySelector(`#feed .post[data-lou="${t.lou}"]`);
}
// 顶栏是 sticky 的，滚到元素后再让出顶栏高度
function scrollToEl(el) {
  window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - $("#top").offsetHeight - 6);
}
// 整页重绘会重建楼层元素，高亮和跟随都按 pid 记
function flashPost(el) {
  scrollToEl(el);
  el.classList.remove("hit");
  void el.offsetWidth;
  el.classList.add("hit");
  st.hit = { pid: el.dataset.pid, until: Date.now() + 2600 };
  // 上方图片陆续加载会把目标挤下去，短时间内跟住它；手指一碰就放手
  st.anchor = { pid: el.dataset.pid, until: Date.now() + 4000 };
}
const postByPid = (pid) => document.querySelector(`#feed .post[data-pid="${pid}"]`);
// 返回栈：view 项是跳转前的整个视图（只记最初那个），其余是页内位置，「返回」逐层退回
function setBack(b) {
  if (!b) st.backs = [];
  else if (!(b.view && st.backs.some((x) => x.view))) st.backs.push(b);
  $("#jumpBack").classList.toggle("hidden", !st.backs.length || st.view !== "thread");
}
// 记住屏幕最上面那条楼层和它的位置，上方插入内容后也能回到原处
function viewSpot() {
  const y = $("#top").offsetHeight + 8;
  const el = document.elementFromPoint(window.innerWidth / 2, y);
  const post = el && el.closest("#feed .post");
  return post ? { pid: post.dataset.pid, off: post.getBoundingClientRect().top } : { y: window.scrollY };
}
async function jumpTo(t) {
  const inDom = (t.pid || st.mode === "all") && findPost(t);
  if (inDom) {
    setBack(viewSpot());
    return flashPost(inDom);
  }
  const back = { view: true, mode: st.mode, user: st.user };
  const page = t.page || Math.floor(t.lou / (st.per || 20)) + 1;
  if (st.mode !== "all") setMode("all");
  const gen = ++st.gen;
  st.posts = new Map();
  st.loading = true;
  st.done = false;
  renderAll();
  try {
    const d = await fetchPage(st.tid, page, null);
    if (gen !== st.gen) return;
    addPosts(d);
    st.loPage = st.hiPage = d.page;
    st.lastPage = d.pages;
    st.done = d.page <= 1;
    st.jump = d.page < d.pages;
    st.loading = false;
    setBack(back);
    renderAll();
    const el = findPost(t);
    if (el) flashPost(el);
    else { window.scrollTo(0, 0); showTip("这一页里没找到这层楼（可能已被删除）"); }
  } catch (e) {
    if (gen !== st.gen) return;
    st.loading = false;
    setBack(back);
    $("#feed").innerHTML = `<div class="empty err">跳转失败：${esc(e.message)}</div>`;
  }
}

// 跳转浏览时往下加载更新的楼层；接上最后一页后恢复成实时刷新
async function loadNewer(gen) {
  if (st.loading || !st.jump) return;
  st.loading = true;
  updateEdges();
  try {
    const pages = [];
    for (let p = st.hiPage + 1; p <= st.lastPage && pages.length < BATCH_PAGES; p++) pages.push(p);
    const ds = await Promise.all(pages.map((p) => fetchPage(st.tid, p, null)));
    if (gen !== st.gen) return;
    ds.forEach(addPosts);
    if (pages.length) st.hiPage = Math.max(...pages);
    st.lastPage = Math.max(st.lastPage, ...ds.map((d) => d.pages));
    if (st.hiPage >= st.lastPage) st.jump = false;
    st.loading = false;
    syncFeed();
  } catch (e) {
    st.loading = false;
    $("#more").textContent = `加载失败：${e.message}`;
  }
}

function goBack() {
  st.anchor = null;
  const b = st.backs.pop();
  $("#jumpBack").classList.toggle("hidden", !st.backs.length);
  if (!b) return;
  if (b.home) { setBack(null); return openUserHome(b.home, b.kind); }
  if (!b.view) {
    const el = b.pid && postByPid(b.pid);
    return window.scrollTo(0, el ? el.getBoundingClientRect().top + window.scrollY - b.off : b.y || 0);
  }
  // 从主页进来的帖子：退回整页视图后仍保留「回到主页」那一项
  const home = st.backs.find((x) => x.home);
  if (b.mode === "user") setMode("user", b.user); else setMode(b.mode);
  start();
  if (home) setBack(home);
}

function refreshCurrent() {
  if (sr.open) return;
  if (st.view === "list") refreshList(false); else if (st.view === "thread") refresh(false);
}

function setAuto() {
  clearInterval(st.autoTimer);
  const sec = Number($("#autoSel").value);
  localStorage.setItem("live_auto", String(sec));
  if (sec) st.autoTimer = setInterval(() => { if (!document.hidden) refreshCurrent(); }, sec * 1000);
  if (st.view === "list") renderList(); else updateEdges();
}

// ---------- 帖子与用户 ----------
function knownTitle(tid) {
  const t = lst.topics.get(tid) || PRESETS.find((x) => x.tid === tid) || fav.threads.find((x) => x.tid === tid);
  return t ? (t.subject || t.title) : "";
}
function setTitle(title) {
  $("#threadTitle").textContent = title || knownTitle(st.tid) || `帖子 ${st.tid}`;
  updateFavStar();
}
function rememberThread(tid, title) {
  if (title && tid === st.tid) setTitle(title);
}
// 清掉上次误入的帖子号和版面号，下次打开仍是默认帖和它所在的版
function resetHome() {
  try {
    localStorage.setItem("live_tid", HOME_TID);
    localStorage.setItem("live_fid", DEFAULT_FID);
  } catch (e) { /* 隐私模式写不了时忽略 */ }
}
// 帖子 → 当前版的帖子列表（默认帖固定是股市合集）；帖子列表 → 全部版面
function backFromThread() {
  if (st.fromFav) return showBoards();
  if (String(st.tid) === HOME_TID) return showList(STOCK);
  if (lst.picked) return showList(lst.board);
  if (st.fid && String(st.fid) !== STOCK.fid) return showList(String(st.fid));
  return showList(STOCK);
}
function backFromList() {
  showBoards();
}

function loadRecent() {
  try {
    const a = JSON.parse(localStorage.getItem("live_recent_boards") || "[]");
    if (Array.isArray(a) && a.length) return a.map(asBoard).filter((x) => x.fid && x.name);
  } catch (e) { /* 坏数据就当没有 */ }
  return [{ ...STOCK }];
}
function rememberRecent(board) {
  const cur = asBoard(board);
  if (!cur.name) return;
  brd.recent = [cur, ...loadRecent().filter((x) => boardKey(x) !== boardKey(cur))].slice(0, 12);
  try { localStorage.setItem("live_recent_boards", JSON.stringify(brd.recent)); } catch (e) { /* 忽略 */ }
}
function openBoard(board) {
  lst.picked = true;
  rememberRecent(board);
  showList(board);
}

function iconHtml(fid, name) {
  const letter = esc((name || "?").trim().slice(0, 1) || "?");
  const src = `https://img4.nga.cn/ngabbs/nga_classic/f/app/${encodeURIComponent(fid)}.png`;
  return `<span class="bico"><span>${letter}</span><img alt="" loading="lazy" src="${src}"></span>`;
}
function boardButton(f, cls) {
  const info = f.info ? `<small>${esc(f.info)}</small>` : "";
  return `<button class="${cls}" data-fid="${esc(f.fid)}" data-stid="${esc(f.stid || "")}" data-name="${esc(f.name)}">
    ${iconHtml(f.fid, f.name)}${cls === "brow" ? `<span class="btext"><b>${esc(f.name)}</b>${info}</span>` : `<span class="name">${esc(f.name)}</span>`}
  </button>`;
}
function matchBoard(f, q) {
  if (!q) return true;
  return (f.name || "").toLowerCase().includes(q) || (f.info || "").toLowerCase().includes(q);
}
// 左侧分类导航：「最近访问」+ 每个分区下的小组（分区只有一个小组时直接显示一个按钮）；右侧只列选中小组的版面。
// 搜索时右侧改为全部分区里的匹配结果。
function boardNav() {
  let html = `<button class="bnav-item fav${brd.sel === "fav" ? " on" : ""}" data-sel="fav" type="button">★ 我的收藏</button>`
    + `<button class="bnav-item${brd.sel === "recent" ? " on" : ""}" data-sel="recent" type="button">最近访问</button>`;
  brd.cats.forEach((c, ci) => {
    if (c.groups.length > 1) html += `<div class="bnav-cat">${esc(c.name)}</div>`;
    c.groups.forEach((g, gi) => {
      const key = `${ci}-${gi}`;
      const label = c.groups.length > 1 ? g.name || c.name : c.name || g.name;
      html += `<button class="bnav-item${brd.sel === key ? " on" : ""}${c.groups.length > 1 ? " sub" : ""}" data-sel="${key}" type="button">${esc(label)}</button>`;
    });
  });
  return `<nav class="bnav">${html}</nav>`;
}
function boardList() {
  const q = brd.query.toLowerCase();
  const recent = brd.recent.length ? brd.recent : loadRecent();
  if (brd.loading && !brd.cats.length) return `<div class="empty">正在读取版面…</div>`;
  if (brd.error && !brd.cats.length) return `<div class="empty">${esc(brd.error)}<br><button data-retry="1" type="button">重试</button></div>`;
  if (q) {
    let html = "";
    const r = recent.filter((f) => matchBoard(f, q));
    if (r.length) html += `<h4 class="bsec">最近访问</h4>${r.map((f) => boardButton(f, "brow")).join("")}`;
    for (const c of brd.cats) {
      for (const g of c.groups) {
        const forums = g.forums.filter((f) => matchBoard(f, q));
        if (forums.length) html += `<h4 class="bsec">${esc(g.name || c.name)}</h4>${forums.map((f) => boardButton(f, "brow")).join("")}`;
      }
    }
    return html || `<div class="empty">没有叫「${esc(brd.query)}」的版面</div>`;
  }
  if (brd.sel === "fav") return favListHtml();
  if (brd.sel === "recent") return `<h4 class="bsec">最近访问</h4>${recent.map((f) => boardButton(f, "brow")).join("") || '<div class="empty">还没有访问过版面</div>'}`;
  const [ci, gi] = brd.sel.split("-").map(Number);
  const c = brd.cats[ci], g = c && c.groups[gi];
  if (!g) return `<div class="empty">没有版面</div>`;
  return `<h4 class="bsec">${esc(c.groups.length > 1 ? `${c.name} · ${g.name}` : c.name || g.name)}（${g.forums.length}）</h4>${g.forums.map((f) => boardButton(f, "brow")).join("")}`;
}
function renderBoards() {
  // 上次选的分类不存在了（版面目录变了）就回到「最近访问」
  if (brd.sel !== "recent" && brd.sel !== "fav") {
    const [ci, gi] = brd.sel.split("-").map(Number);
    if (brd.cats.length && !(brd.cats[ci] && brd.cats[ci].groups[gi])) brd.sel = "recent";
  }
  const oldNav = $("#boardFeed .bnav");
  if (oldNav) brd.navTop = oldNav.scrollTop;
  $("#boardFeed").innerHTML = `<div class="bwrap${brd.query ? " searching" : ""}">${boardNav()}<div class="blist">${boardList()}</div></div>`;
  document.documentElement.style.setProperty("--btop", `${$("#boardTop").offsetHeight}px`);
  $("#boardFeed .bnav").scrollTop = brd.navTop || 0;
}
function selectBoardGroup(sel) {
  brd.sel = sel;
  try { localStorage.setItem("live_board_sel", sel); } catch (e) { /* 忽略 */ }
  brd.query = "";
  $("#boardSearch").value = "";
  renderBoards();
  window.scrollTo(0, 0);
  if (sel === "fav") favRefresh();
}
function pinStock(cats) {
  const stock = { ...STOCK, info: "" };
  for (const c of cats) {
    for (const g of c.groups) {
      if (g.forums.some((f) => f.fid === "-7" || f.name === "网事杂谈")) {
        if (!g.forums.some((f) => f.stid === STOCK.stid)) g.forums.unshift(stock);
        return cats;
      }
    }
  }
  cats.unshift({ name: "常用", groups: [{ name: "常用", forums: [stock] }] });
  return cats;
}
async function loadBoards() {
  brd.loading = true;
  brd.error = "";
  brd.recent = loadRecent();
  renderBoards();
  try {
    const r = await ngaFetch("/app_api.php?__lib=home&__act=category&__output=11");
    const d = parseNgaJson(await r.text());
    if (!d || d.error) {
      const msg = d && d.error ? String(Array.isArray(d.error) ? d.error[0] : d.error) : "版面列表无法解析";
      throw new Error(msg.replace(/^\d+:/, ""));
    }
    const cats = (Array.isArray(d.data) ? d.data : []).map((c) => ({
      name: c.name || "",
      groups: (c.groups || []).map((g) => {
        const seen = new Set();
        const forums = [];
        for (const f of g.forums || []) {
          const b = asBoard({ fid: f.fid, stid: f.stid || "", name: f.name || "", info: f.info || "" });
          if (!b.fid || !b.name || seen.has(boardKey(b))) continue;
          seen.add(boardKey(b));
          forums.push(b);
        }
        return { name: g.name || "", forums };
      }).filter((g) => g.forums.length),
    })).filter((c) => c.groups.length);
    brd.cats = pinStock(cats);
  } catch (e) {
    brd.error = `读取版面失败：${e.message}`;
    if (!brd.cats.length) brd.cats = pinStock([]);
  } finally {
    brd.loading = false;
    renderBoards();
  }
}
async function showBoards() {
  showView("boards");
  window.scrollTo(0, brd.scrollY || 0);
  if (brd.sel === "fav") favRefresh();
  if (!brd.loaded) {
    brd.loaded = true;
    await loadBoards();
  } else renderBoards();
}
function openThread(tid) {
  st.tid = String(tid);
  st.fromFav = false;
  if (st.tid === HOME_TID) {
    st.fid = DEFAULT_FID;
    resetHome();
  }
  showView("thread");
  setMode("all");
  setTitle();
  start();
}

function setMode(mode, user) {
  st.mode = mode;
  st.user = mode === "user" ? user : null;
  st.authorid = mode === "op" ? (st.topic && st.topic.authorid) : mode === "user" ? user.uid : null;
  $$("[data-mode]").forEach((x) => x.classList.toggle("on", x.dataset.mode === mode));
  $("[data-mode=user]").textContent = mode === "user" ? user.name : "指定用户";
  $("#homeBtn").classList.toggle("hidden", mode === "all");
}

function resolveUser(name) {
  name = name.trim();
  if (/^\d+$/.test(name)) return { uid: name, name: names[name] || `UID:${name}` };
  const low = name.toLowerCase();
  const all = Object.entries(names).map(([uid, n]) => ({ uid, name: n }));
  const exact = all.find((u) => u.name.toLowerCase() === low);
  if (exact) return exact;
  const part = all.filter((u) => u.name.toLowerCase().includes(low));
  return part.length === 1 ? part[0] : part.length ? { many: part.slice(0, 8) } : null;
}

function toast(msg, ms = 3500) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), ms);
}

// ---------- 个人主页：他发的帖 / 他的回复 ----------
// NGA 对按用户查询限流很紧（按账号算，实测连续 3 次就 503，之后至少 2 分钟才解封，期间再请求会封得更久），
// 所以请求之间留间隔、结果缓存，被封后冷却期内不再请求
const UQ_GAP = 5000, UQ_COOLDOWN = 60, UQ_COOLDOWN_MAX = 600, UH_TTL = 300000;
const uq = { at: 0, block: 0, fails: 0, chain: Promise.resolve(), cache: new Map(), info: new Map() };
const uh = { uid: null, name: "", kind: "topics", items: [], page: 0, hidden: 0, more: true, loading: false, error: "",
  retryAt: 0, retryTimer: null, scrollY: 0, gen: 0, saved: {}, from: "thread" };

const rateLimited = (sec) => Object.assign(new Error("NGA 限制了按用户查询的频率，稍后再试"), { retry: Math.max(1, Math.ceil(sec)) });

async function fetchUserInfo(uid) {
  if (uq.info.has(uid)) return uq.info.get(uid);
  try {
    const r = await ngaFetch(`/nuke.php?__lib=ucp&__act=get&uid=${uid}&__output=11`);
    const d = parseNgaJson(await r.text());
    const data = d && (d.data || d);
    const row = (Array.isArray(data) ? data[0] : data && data[0]) || {};
    if (row.username && !/^UID:?\d+$/.test(row.username)) { learnName(uid, row.username); saveNames(); }
    const av = typeof row.avatar === "string" && /^https?:\/\//.test(row.avatar) ? row.avatar.replace(/^http:/, "https:") : "";
    const info = { regdate: row.regdate || 0, ipLoc: row.ipLoc || "", group: row.group || "", fans: row.follow_by_num || 0, avatar: av };
    uq.info.set(uid, info);
    return info;
  } catch (e) {
    return null;
  }
}

async function fetchUserHome(uid, kind, page) {
  const key = `${uid}|${kind}|${page}`;
  const hit = uq.cache.get(key);
  if (hit && Date.now() - hit.at < UH_TTL) return hit.data;
  const run = async () => {
    const wait = uq.block - Date.now();
    if (wait > 0) throw rateLimited(wait / 1000);
    const gap = uq.at + UQ_GAP - Date.now();
    if (gap > 0) await sleep(gap);
    uq.at = Date.now();
    const out = { items: [], more: false, hidden: 0 };
    let d;
    try {
      const r = await ngaFetch(`/thread.php?authorid=${uid}${kind === "replies" ? "&searchpost=1" : ""}&page=${page}&__output=11`);
      d = parseNgaJson(await r.text());
      if (!d) throw new Error("NGA 返回内容无法解析");
      if (d.error) throw new Error(String(Array.isArray(d.error) ? d.error[0] : d.error[0]).replace(/^\d+:/, ""));
    } catch (e) {
      // 翻过最后一页时 NGA 报「没有符合条件的结果」
      if (/没有符合条件/.test(e.message)) return out;
      if (/HTTP 503/.test(e.message)) {
        const cool = Math.min(UQ_COOLDOWN_MAX, UQ_COOLDOWN * 2 ** uq.fails);
        uq.fails++;
        uq.block = Date.now() + cool * 1000;
        throw rateLimited(cool);
      }
      if (/登录/.test(e.message)) throw new Error("需要先登录 NGA 才能看个人主页（右上角 ⋯ → 登录 NGA）");
      throw e;
    }
    uq.fails = 0;
    const data = d.data || d;
    let rows = data.__T || [];
    rows = Array.isArray(rows) ? rows : Object.values(rows);
    for (const t of rows) {
      if (!t || !t.tid) continue;
      const forum = String((t.parent && t.parent["2"]) || "");
      if (kind !== "replies") {
        // 没权限看的老帖只给占位标题「帖子发布或回复时间超过限制」，时间为 0
        if (!t.postdate) { out.hidden++; continue; }
        if (t.authorid && t.author) learnName(t.authorid, t.author);
        out.items.push({ tid: String(t.tid), subject: decodeEntities(t.subject), forum, postdate: t.postdate,
          lastpost: t.lastpost || 0, lastposter: t.lastposter || "", replies: t.replies || 0 });
        continue;
      }
      const p = t.__P || {};
      if (p.denied || typeof p.postdate !== "number") { out.hidden++; continue; }
      out.items.push({ tid: String(t.tid), pid: String(p.pid || 0), ts: p.postdate, forum,
        subject: decodeEntities(t.subject), content: String(p.content || "") });
    }
    out.more = kind === "replies" ? rows.length > 0 : page * Number(data.__T__ROWS_PAGE || 35) < Number(data.__ROWS || 0);
    saveNames();
    uq.cache.set(key, { at: Date.now(), data: out });
    return out;
  };
  // 串行执行，切换标签时不会同时打出多个请求
  const p = uq.chain.then(run, run);
  uq.chain = p.catch(() => {});
  return p;
}

// 发帖 / 回复各自保留已加载的列表，来回切换不重新请求
const UH_LIST_KEYS = ["items", "page", "hidden", "more", "scrollY"];
function openUserHome(u, kind = "topics") {
  if (st.view !== "user") {
    uh.from = st.view;
    if (st.view === "thread") st.threadScroll = window.scrollY;
    else if (st.view === "list") lst.scrollY = window.scrollY;
  } else if (uh.uid === u.uid && uh.kind !== kind && !uh.error && uh.items.length) {
    uh.saved[uh.kind] = Object.fromEntries(UH_LIST_KEYS.map((k) => [k, k === "scrollY" ? window.scrollY : uh[k]]));
  }
  showView("user");
  if (uh.uid === u.uid && uh.kind === kind && uh.items.length && !uh.error) {
    renderUserHome();
    return window.scrollTo(0, uh.scrollY);
  }
  if (uh.uid !== u.uid) uh.saved = {};
  const saved = uh.saved[kind];
  clearInterval(uh.retryTimer);
  Object.assign(uh, { uid: u.uid, name: u.name || (uh.uid === u.uid ? uh.name : ""), kind, items: [], page: 0,
    hidden: 0, more: true, loading: false, error: "", retryAt: 0, scrollY: 0, gen: uh.gen + 1 }, saved || {});
  renderUserHome();
  window.scrollTo(0, uh.scrollY);
  if (!uq.info.has(u.uid)) fetchUserInfo(u.uid).then(() => st.view === "user" && uh.uid === u.uid && renderUserHome());
  if (saved) uhFillIfShort(); else loadUserHome();
}

function leaveUserHome() {
  if (uh.from === "list") return showList(lst.board);
  if (uh.from === "boards") return showBoards();
  showView("thread");
  window.scrollTo(0, st.threadScroll || 0);
}

function uhFillIfShort() {
  if (st.view === "user" && uh.more && pageBottom() - window.scrollY < PREFETCH_PX) loadUserHome();
}

async function loadUserHome() {
  if (uh.loading || !uh.more) return;
  uh.loading = true;
  const gen = uh.gen;
  renderUhMore();
  try {
    const d = await fetchUserHome(uh.uid, uh.kind, uh.page + 1);
    if (gen !== uh.gen) return;
    uh.page += 1;
    uh.more = d.more;
    uh.items.push(...d.items);
    uh.hidden += d.hidden;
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

// 被限流时倒计时，到点自动重试（离开主页就不再自动请求）
function uhScheduleRetry(sec, gen) {
  clearInterval(uh.retryTimer);
  uh.retryAt = Date.now() + sec * 1000;
  uh.retryTimer = setInterval(() => {
    if (gen !== uh.gen || st.view !== "user") return clearInterval(uh.retryTimer);
    if (Date.now() < uh.retryAt) return renderUhMore();
    retryUserHome();
  }, 1000);
}
function retryUserHome() {
  clearInterval(uh.retryTimer);
  Object.assign(uh, { retryAt: 0, error: "", more: true });
  loadUserHome();
}

function userTopicHtml(t) {
  const pages = Math.ceil((t.replies + 1) / 20);
  return `<article class="topic" data-tid="${esc(t.tid)}">
    <div class="t-title">${t.forum ? `<span class="t-forum">${esc(t.forum)}</span>` : ""}${esc(t.subject)}</div>
    <div class="t-meta">
      <span>发表于 ${fmt(t.postdate)}</span>
      <span class="replies">回复 ${t.replies}${pages > 1 ? `（${pages} 页）` : ""}</span>
      ${t.lastpost ? `<span>最后：${esc(t.lastposter)} ${ago(t.lastpost)}</span>` : ""}
    </div>
  </article>`;
}
function userReplyHtml(r) {
  return `<article class="topic urow" data-tid="${esc(r.tid)}" data-pid="${esc(r.pid)}">
    <div class="u-head">${r.forum ? `<span class="t-forum">${esc(r.forum)}</span>` : ""}<b>${esc(r.subject)}</b><span>${shortTime(r.ts)}</span></div>
    <div class="content">${renderContent(r.content)}</div>
  </article>`;
}

function renderUserHome() {
  const i = uq.info.get(uh.uid) || {};
  const name = names[uh.uid] || uh.name || `UID:${uh.uid}`;
  $("#uhName").textContent = `${name} 的主页`;
  const meta = [`UID ${uh.uid}`];
  if (i.regdate) { const d = new Date(i.regdate * 1000); meta.push(`注册于 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`); }
  if (i.ipLoc) meta.push(i.ipLoc);
  if (i.group) meta.push(i.group);
  if (i.fans) meta.push(`${i.fans} 人关注`);
  $("#uhMeta").textContent = meta.join(" · ");
  $("#uhNga").href = `https://bbs.nga.cn/nuke.php?func=ucp&uid=${encodeURIComponent(uh.uid)}`;
  $$("[data-uhkind]").forEach((b) => b.classList.toggle("on", b.dataset.uhkind === uh.kind));
  $("#uhFeed").innerHTML = uh.items.map(uh.kind === "topics" ? userTopicHtml : userReplyHtml).join("");
  renderUhMore();
}

function renderUhMore() {
  const none = uh.kind === "topics" ? "没有发过帖子" : "没有可查看的回复";
  const hidden = uh.hidden ? `<br>另有 ${uh.hidden} 条 NGA 不开放查看（太久远或版面无权限），已隐藏` : "";
  const left = Math.ceil((uh.retryAt - Date.now()) / 1000);
  const retry = '<a href="#" onclick="retryUserHome();return false">立即重试</a>';
  const leftText = left >= 60 ? `${Math.floor(left / 60)} 分 ${left % 60} 秒` : `${left} 秒`;
  $("#uhMore").innerHTML = uh.error && left > 0
    ? `<span class="err">NGA 限制了你账号按用户查询的频率（防刷），${leftText}后自动重试</span><br>${retry}`
    : uh.error ? `<span class="err">读取失败：${esc(uh.error)}</span><br>${retry}`
    : uh.loading ? "加载中…"
    : uh.more ? `继续下滑加载更多${hidden}` : (uh.items.length ? `没有更多了 · 共 ${uh.items.length} 条` : none) + hidden;
}

const homeBack = () => ({ home: { uid: uh.uid, name: names[uh.uid] || uh.name }, kind: uh.kind });

// 回复所在页：NGA 的 read.php?pid=&to=1 会重定向到 read.php?tid=..&page=..
// 登录状态下 read.php?pid 不再跳到所在页（和 read.php 串帖是同一个问题），游客身份仍会 302 到 page=N，所以先不带 Cookie 查
async function pidPage(pid) {
  for (const credentials of ["omit", "include"]) {
    try {
      const r = await fetch(`/read.php?pid=${pid}&to=1`, { credentials, cache: "no-store" });
      const m = r.url.match(/[?&]page=(\d+)/);
      try { if (r.body) r.body.cancel(); } catch (e) { /* 忽略 */ }
      if (m) return Number(m[1]);
    } catch (e) { /* 换一种再试 */ }
  }
  return null;
}

async function openPostAt(tid, pid) {
  const back = homeBack();
  st.tid = String(tid);
  st.fromFav = false;
  if (st.tid === HOME_TID) st.fid = DEFAULT_FID;
  showView("thread");
  setMode("all");
  setTitle();
  const gen = ++st.gen;
  Object.assign(st, { posts: new Map(), users: {}, loading: true, done: false, jump: false });
  setBack(null);
  renderAll();
  $("#more").textContent = "正在定位这条回复所在的页…";
  try {
    let page = pid === "0" ? 1 : null;
    if (!page) { try { page = await pidPage(pid); } catch (e) { page = null; } }
    const d = await fetchPage(tid, page || "e", null);
    if (gen !== st.gen) return;
    st.topic = { tid, title: d.title, author: d.author, authorid: d.authorid, rows: d.rows };
    st.per = d.per;
    st.fid = THREAD_BOARDS[String(tid)] || d.fid || st.fid;
    rememberThread(tid, d.title);
    addPosts(d);
    Object.assign(st, { loPage: d.page, hiPage: d.page, lastPage: d.pages, done: d.page <= 1, jump: d.page < d.pages,
      refreshedAt: Date.now(), loading: false });
    renderAll();
    setBack(back);
    const el = findPost(pid === "0" ? { lou: 0 } : { pid });
    if (el) flashPost(el);
    else { scrollToBottom(); showTip("没找到这条回复（可能已被删除）"); }
  } catch (e) {
    if (gen !== st.gen) return;
    st.loading = false;
    setBack(back);
    $("#feed").innerHTML = `<div class="empty err">读取失败：${esc(e.message)}</div>`;
  }
}

// 长按用户名：弹出菜单（进入主页 / 只看他在本帖的发言）
const userOf = (el) => ({ uid: el.dataset.uid, name: el.textContent.replace(/^@/, "").trim() });
function onlyUser(u) {
  if (st.topic && u.uid === st.topic.authorid) setMode("op"); else setMode("user", u);
  start();
}
function openUserSheet(u, inThread) {
  $("#sheetName").textContent = u.name;
  $("#sheetOnly").classList.toggle("hidden", !inThread);
  $("#sheetHome").onclick = () => { $("#userSheet").classList.add("hidden"); openUserHome(u); };
  $("#sheetOnly").onclick = () => { $("#userSheet").classList.add("hidden"); onlyUser(u); };
  $("#sheetFollow").textContent = favHasUser(u.uid) ? "★ 已关注（点此取消）" : "☆ 关注此人";
  $("#sheetFollow").onclick = () => { $("#userSheet").classList.add("hidden"); favToggleUser(u); };
  $("#userSheet").classList.remove("hidden");
}
function bindLongPress() {
  const SEL = "#feed .uname[data-uid], #feed .at[data-uid], #uhFeed .at[data-uid]";
  let timer = null, x0 = 0, y0 = 0, el = null, fired = false;
  const cancel = () => { clearTimeout(timer); timer = null; if (el) el.classList.remove("pressing"); el = null; };
  window.addEventListener("touchstart", (e) => {
    fired = false;
    cancel();
    const t = e.target.closest && e.target.closest(SEL);
    if (!t || e.touches.length !== 1) return;
    el = t;
    x0 = e.touches[0].clientX;
    y0 = e.touches[0].clientY;
    el.classList.add("pressing");
    timer = setTimeout(() => {
      fired = true;
      const u = userOf(el);
      const inThread = !!el.closest("#feed");
      cancel();
      if (navigator.vibrate) navigator.vibrate(15);
      openUserSheet(u, inThread);
    }, 450);
  }, { passive: true });
  window.addEventListener("touchmove", (e) => {
    if (timer && Math.hypot(e.touches[0].clientX - x0, e.touches[0].clientY - y0) > 10) cancel();
  }, { passive: true });
  window.addEventListener("touchend", cancel, { passive: true });
  window.addEventListener("touchcancel", cancel, { passive: true });
  // 长按松手后浏览器可能补发一次点击，吞掉它，免得同时触发「只看此人」
  document.addEventListener("click", (e) => {
    if (!fired) return;
    fired = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  document.addEventListener("contextmenu", (e) => { if (e.target.closest && e.target.closest(SEL)) e.preventDefault(); });
}

function bindUserHome() {
  bindLongPress();
  $("#sheetCancel").onclick = () => $("#userSheet").classList.add("hidden");
  $("#userSheet").addEventListener("click", (e) => { if (e.target.id === "userSheet") $("#userSheet").classList.add("hidden"); });
  $("#uhBack").onclick = leaveUserHome;
  $("#homeBtn").onclick = () => {
    if (!st.authorid) return;
    const name = st.mode === "op" ? (st.topic && st.topic.author) : st.user && st.user.name;
    openUserHome({ uid: st.authorid, name: name || "" });
  };
  $$("[data-uhkind]").forEach((b) => b.onclick = () => openUserHome({ uid: uh.uid, name: uh.name }, b.dataset.uhkind));
  $("#uhFeed").addEventListener("click", (e) => {
    const at = e.target.closest(".at[data-uid]");
    if (at) { e.preventDefault(); return openUserHome(userOf(at)); }
    const img = e.target.closest(".pimg");
    if (img) { $("#lightbox img").src = img.src; return $("#lightbox").classList.remove("hidden"); }
    if (e.target.closest("a, summary")) return;
    const row = e.target.closest("[data-tid]");
    if (!row) return;
    uh.scrollY = window.scrollY;
    if (row.dataset.pid) return openPostAt(row.dataset.tid, row.dataset.pid);
    const back = homeBack();
    openThread(row.dataset.tid);
    setBack(back);
  });
  new IntersectionObserver((ents) => {
    if (st.view === "user" && ents.some((e) => e.isIntersecting)) loadUserHome();
  }, { rootMargin: `0px 0px ${PREFETCH_PX}px 0px` }).observe($("#uhMore"));
}

// ---------- 收藏：帖子和关注的人 ----------
// 存在 NGA 账号里（默认收藏夹 / 关注列表），NGA 网页、官方 App、电脑版都能看到；本机缓存一份，打开时先显示。
// 未登录时只存在本机。接口：topic_favor_v2 add/del（folder=0 即默认收藏夹）、thread.php?favor=0、follow_v2 follow（type 1 关注 / 8 取消）/ get_follow。
const FAV_STALE = 60000, FAV_USER_TTL = 10 * 60000, FAV_USER_MAX = 12;
const fav = { threads: [], users: [], userLast: {}, tab: "threads", loadedAt: 0, loading: false, error: "" };
try {
  const saved = JSON.parse(localStorage.getItem("live_fav") || "{}");
  for (const k of ["threads", "users", "userLast", "tab"]) if (saved[k]) fav[k] = saved[k];
} catch (e) { /* 坏缓存就当没有 */ }
function favSave() {
  try { localStorage.setItem("live_fav", JSON.stringify({ threads: fav.threads, users: fav.users, userLast: fav.userLast, tab: fav.tab })); } catch (e) { /* 存满时忽略 */ }
}
// 看过的时间点：帖子按最后回复时间、人按最新发言时间，用来标「新回复 / N 条新发言」
function favSeen() { try { return JSON.parse(localStorage.getItem("live_fav_seen") || "{}"); } catch (e) { return {}; } }
function favMarkSeen(key, ts) {
  if (!ts) return;
  const s = favSeen();
  s[key] = ts;
  try { localStorage.setItem("live_fav_seen", JSON.stringify(s)); } catch (e) { /* 忽略 */ }
}
const favHasThread = (tid) => fav.threads.some((t) => t.tid === String(tid));
const favHasUser = (uid) => fav.users.some((u) => u.uid === String(uid));

async function nukePost(lib, act, form) {
  const r = await fetch(`/nuke.php?__lib=${lib}&__act=${act}&__output=11`, { method: "POST", credentials: "include", cache: "no-store", body: new URLSearchParams(form) });
  const d = parseNgaJson(new TextDecoder("gbk").decode(await r.arrayBuffer()));
  if (!d) throw new Error(`NGA 返回内容无法解析（HTTP ${r.status}）`);
  if (d.error) throw new Error(String(Array.isArray(d.error) ? d.error[0] : d.error).replace(/^\d+:/, ""));
  return d.data;
}

async function favLoad() {
  if (!loggedUid() || fav.loading) return;
  fav.loading = true;
  fav.error = "";
  favRender();
  try {
    const [tr, us] = await Promise.all([
      ngaFetch("/thread.php?favor=0&__output=11").then(async (r) => parseNgaJson(await r.text())),
      nukePost("follow_v2", "get_follow", { page: 1 }),
    ]);
    if (!tr || tr.error) throw new Error(tr && tr.error ? String(Array.isArray(tr.error) ? tr.error[0] : tr.error).replace(/^\d+:/, "") : "收藏列表无法解析");
    const data = tr.data || tr;
    let rows = data.__T || [];
    rows = Array.isArray(rows) ? rows : Object.values(rows);
    fav.threads = rows.filter((t) => t && t.tid).map((t) => ({
      tid: String(t.tid), subject: decodeEntities(t.subject), author: t.author || "",
      forum: String((t.parent && t.parent["2"]) || ""), lastpost: t.lastpost || 0, replies: t.replies || 0,
    }));
    fav.users = (Array.isArray(us) && Array.isArray(us[0]) ? us[0] : []).filter((u) => u && u.uid)
      .map((u) => ({ uid: String(u.uid), name: u.username || "", avatar: u.avatar || "" }));
    fav.users.forEach((u) => learnName(u.uid, u.name));
    saveNames();
    fav.loadedAt = Date.now();
    favSave();
  } catch (e) {
    fav.error = e.message;
  } finally {
    fav.loading = false;
    updateFavStar();
    favRender();
    if (fav.tab === "users") favLoadUserLast();
  }
}
function favRefresh() {
  if (Date.now() - fav.loadedAt > FAV_STALE) favLoad();
  else if (fav.tab === "users") favLoadUserLast();
}
function favRender() {
  if (st.view === "boards" && brd.sel === "fav") renderBoards();
}
function updateFavStar() {
  const b = $("#favBtn");
  if (!b) return;
  const on = favHasThread(st.tid);
  b.textContent = on ? "★" : "☆";
  b.classList.toggle("on", on);
  b.title = on ? "取消收藏" : "收藏本帖";
}

// 先改界面，接口失败再撤回
async function favToggleThread(tid = st.tid) {
  tid = String(tid);
  const on = favHasThread(tid);
  const before = fav.threads.slice();
  const cur = st.topic && String(st.topic.tid) === tid ? st.topic : null;
  if (on) fav.threads = fav.threads.filter((t) => t.tid !== tid);
  else {
    fav.threads.unshift({ tid, subject: (cur && cur.title) || knownTitle(tid) || `帖子 ${tid}`, author: (cur && cur.author) || "",
      forum: "", lastpost: nowTs(), replies: (cur && cur.rows) || 0 });
    favMarkSeen(`t${tid}`, nowTs());
  }
  favSave();
  updateFavStar();
  favRender();
  if (!loggedUid()) return toast(on ? "已取消收藏（未登录，只存在这台手机上）" : "已收藏（未登录，只存在这台手机上）");
  try {
    if (on) await nukePost("topic_favor_v2", "del", { tidarray: tid, folder: 0, page: 1 });
    else await nukePost("topic_favor_v2", "add", { folder: 0, tid, pid: 0 });
    toast(on ? "已取消收藏" : "已收藏到你的 NGA 账号，电脑版和 NGA App 也能看到");
  } catch (e) {
    fav.threads = before;
    favSave();
    updateFavStar();
    favRender();
    toast(`${on ? "取消收藏" : "收藏"}失败：${e.message}`, 5000);
  }
}
async function favToggleUser(u) {
  const uid = String(u.uid), on = favHasUser(uid);
  const before = fav.users.slice();
  if (on) fav.users = fav.users.filter((x) => x.uid !== uid);
  else fav.users.unshift({ uid, name: u.name || names[uid] || `UID:${uid}`, avatar: "" });
  favSave();
  favRender();
  if (!loggedUid()) return toast(on ? `已取消关注 ${u.name}（只存在这台手机上）` : `已关注 ${u.name}（未登录，只存在这台手机上）`);
  try {
    await nukePost("follow_v2", "follow", { id: uid, type: on ? 8 : 1, raw: 3 });
    toast(on ? `已取消关注 ${u.name}` : `已关注 ${u.name}，NGA 账号同步`);
  } catch (e) {
    fav.users = before;
    favSave();
    favRender();
    toast(`${on ? "取消关注" : "关注"}失败：${e.message}`, 5000);
  }
}

// 关注的人的最新发言：用「他的回复」第一页（按用户查询，NGA 限流很紧，所以 10 分钟缓存、逐个串行、最多前 12 人、被限流就停）
const favPlain = (s) => String(s || "").replace(/\[quote\][\s\S]*?\[\/quote\]/g, "").replace(/\[b\]Reply to[\s\S]*?\[\/b\]/g, "")
  .replace(/\[[^\]]*\]/g, "").replace(/<br\s*\/?>/gi, " ").replace(/\s+/g, " ").trim();
let favUserBusy = false;
async function favLoadUserLast() {
  if (favUserBusy || !loggedUid()) return;
  favUserBusy = true;
  try {
    for (const u of fav.users.slice(0, FAV_USER_MAX)) {
      if (st.view !== "boards" || brd.sel !== "fav" || fav.tab !== "users") break;
      const c = fav.userLast[u.uid];
      if (c && Date.now() - c.at < FAV_USER_TTL) continue;
      try {
        const d = await fetchUserHome(u.uid, "replies", 1);
        const list = d.items.slice(0, 20).map((x) => ({ ts: x.ts, tid: x.tid, subject: x.subject, text: favPlain(x.content).slice(0, 60) }));
        fav.userLast[u.uid] = { at: Date.now(), list };
        // 第一次加载不标新发言，从现在开始算
        if (list[0] && !favSeen()[`u${u.uid}`]) favMarkSeen(`u${u.uid}`, list[0].ts);
        favSave();
        favRender();
      } catch (e) {
        if (e.retry) break;
      }
    }
  } finally {
    favUserBusy = false;
  }
}

function favListHtml() {
  const seen = favSeen();
  const tabs = `<div class="fav-tabs"><button data-favtab="threads" class="${fav.tab === "threads" ? "on" : ""}" type="button">帖子 ${fav.threads.length}</button>`
    + `<button data-favtab="users" class="${fav.tab === "users" ? "on" : ""}" type="button">关注的人 ${fav.users.length}</button></div>`;
  const note = !loggedUid() ? '<div class="fav-note">未登录：收藏只存在这台手机上。登录 NGA 后会存到账号里，各设备同步。</div>'
    : fav.error ? `<div class="fav-note err">和 NGA 同步失败：${esc(fav.error)}，下面是本机缓存 <button data-favreload type="button">重试</button></div>`
    : fav.loading ? '<div class="fav-note">正在从 NGA 同步…</div>' : "";
  if (fav.tab === "threads") {
    const list = fav.threads.map((t) => {
      const isNew = t.lastpost && seen[`t${t.tid}`] && t.lastpost > seen[`t${t.tid}`];
      return `<div class="fav-card" data-favtid="${esc(t.tid)}"><b>${esc(t.subject || `帖子 ${t.tid}`)}${isNew ? '<span class="fav-tag">新回复</span>' : ""}</b>
        <small>${esc([t.forum, t.author].filter(Boolean).join(" · "))}</small>
        <small>${t.replies ? `${t.replies} 回复` : ""}${t.lastpost ? ` · 最后回复 ${ago(t.lastpost)}` : ""}</small>
        <div class="act"><button data-favdel="${esc(t.tid)}" type="button">取消收藏</button></div></div>`;
    }).join("");
    return tabs + note + (list || '<div class="empty">还没有收藏帖子。在帖子页点右上角 ☆ 收藏</div>');
  }
  const list = fav.users.map((u) => {
    const last = fav.userLast[u.uid];
    const top = last && last.list[0];
    const seenTs = seen[`u${u.uid}`] || 0;
    const newN = last && seenTs ? last.list.filter((x) => x.ts > seenTs).length : 0;
    const name = u.name || names[u.uid] || `UID:${u.uid}`;
    const av = /^https:/.test(u.avatar) ? `<img alt="" src="${esc(u.avatar)}">` : "";
    return `<div class="fav-card"><div class="fav-person"><span class="av">${esc(name.replace(/^[-_]/, "").slice(0, 1))}${av}</span>
        <span><b>${esc(name)}</b><small>UID ${esc(u.uid)}</small></span>${newN ? `<span class="new">${newN} 条新发言</span>` : ""}</div>
      <small>${top ? `最新：${esc(top.text || "（图片或引用）")}` : loggedUid() ? "最新发言加载中…" : ""}</small>
      ${top ? `<small>${ago(top.ts)} · ${esc(top.subject)}</small>` : ""}
      <div class="act"><button data-favhome="${esc(u.uid)}" data-name="${esc(name)}" type="button">个人主页 ›</button>
        <button data-favonly="${esc(u.uid)}" data-name="${esc(name)}" type="button">只看他在「自立自强」</button>
        <button data-unfollow="${esc(u.uid)}" data-name="${esc(name)}" type="button">取消关注</button></div></div>`;
  }).join("");
  return tabs + note + (list || '<div class="empty">还没有关注的人。长按帖子里的用户名，选「关注此人」</div>')
    + (fav.users.length > FAV_USER_MAX ? `<div class="fav-note">只自动加载前 ${FAV_USER_MAX} 人的最新发言（NGA 对按用户查询限流）</div>` : "");
}

function favClick(e) {
  const tab = e.target.closest("[data-favtab]");
  if (tab) {
    fav.tab = tab.dataset.favtab;
    favSave();
    renderBoards();
    if (fav.tab === "users") favLoadUserLast();
    return true;
  }
  if (e.target.closest("[data-favreload]")) { favLoad(); return true; }
  const del = e.target.closest("[data-favdel]");
  if (del) {
    favToggleThread(del.dataset.favdel);
    return true;
  }
  const un = e.target.closest("[data-unfollow]");
  if (un) {
    if (confirm(`取消关注 ${un.dataset.name}？`)) favToggleUser({ uid: un.dataset.unfollow, name: un.dataset.name });
    return true;
  }
  const home = e.target.closest("[data-favhome]");
  if (home) {
    const last = fav.userLast[home.dataset.favhome];
    if (last && last.list[0]) favMarkSeen(`u${home.dataset.favhome}`, last.list[0].ts);
    openUserHome({ uid: home.dataset.favhome, name: home.dataset.name }, "replies");
    return true;
  }
  const only = e.target.closest("[data-favonly]");
  if (only) {
    openThread(HOME_TID);
    st.fromFav = true;
    onlyUser({ uid: only.dataset.favonly, name: only.dataset.name });
    return true;
  }
  const card = e.target.closest("[data-favtid]");
  if (card) {
    const t = fav.threads.find((x) => x.tid === card.dataset.favtid);
    if (t) favMarkSeen(`t${t.tid}`, t.lastpost);
    openThread(card.dataset.favtid);
    st.fromFav = true;
    return true;
  }
  return false;
}

// ---------- NGA 登录 ----------
// NGA 官方登录页 account_copy.html 放进同源 iframe：它通过 parent.__API 取参数、报告登录成功（与 NGA 网页版外层页面一致）。
// 它的所有提示都用 alert，App 内嵌的 WebView 常常不显示 alert，这里接管过来显示在面板里。
const LOGIN_FRAME_URL = "https://bbs.nga.cn/nuke/account_copy.html?login";
const loggedUid = () => { const m = document.cookie.match(/(?:^|;\s*)ngaPassportUid=(\d+)/); return m ? m[1] : ""; };

function loginMsg(text, isErr) {
  const el = $("#loginMsg");
  el.textContent = text;
  el.classList.toggle("err", !!isErr);
  el.classList.remove("hidden");
}

window.__API = {
  get(name, arg) {
    let a = {};
    if (arg) { try { a = new Function(`return (${arg})`)(); } catch (e) { a = {}; } }
    switch (name) {
      case "appid": return "5004";
      case "style": return "web";
      case "userAgent": return navigator.userAgent;
      case "loginSuccess": onNgaLogin(a); return "";
      default: return "";
    }
  },
  getAsync(name, arg, callback) {
    $("#loginFrame").contentWindow[callback](name, arg, this.get(name, arg));
  },
};

async function onNgaLogin(a) {
  if (!a || !a.uid || !a.token) return loginMsg("NGA 返回的登录信息不完整，请再试一次", true);
  loginMsg("登录成功，正在保存登录状态…");
  try {
    await fetch("/nuke.php?__lib=login&__act=login_set_cookie_quick&__output=11", {
      method: "POST", credentials: "include", body: new URLSearchParams({ uid: a.uid, cid: a.token }),
    });
  } catch (e) { /* 下面兜底 */ }
  if (loggedUid() !== String(a.uid)) {
    const opt = `; path=/; domain=.nga.cn; max-age=${3600 * 24 * 365}; secure`;
    document.cookie = `ngaPassportUid=${a.uid}${opt}`;
    document.cookie = `ngaPassportCid=${a.token}${opt}`;
  }
  if (loggedUid() !== String(a.uid)) return loginMsg("NGA 显示登录成功，但登录状态没能保存，请关闭后重新运行脚本再试", true);
  closeLogin();
  checkAccount();
  toast("登录成功，正在重新加载");
  if (st.view === "list") refreshList(true); else start();
}

function openLogin() {
  $("#menuPanel").classList.add("hidden");
  $("#loginMsg").classList.add("hidden");
  const f = $("#loginFrame");
  f.onload = () => {
    try {
      const w = f.contentWindow;
      w.alert = (m) => loginMsg(String(m), !/成功/.test(String(m)));
    } catch (e) { /* 非同源时接管不了，保持原样 */ }
  };
  f.src = LOGIN_FRAME_URL;
  $("#loginPanel").classList.remove("hidden");
}
function closeLogin() {
  $("#loginPanel").classList.add("hidden");
  $("#loginFrame").src = "about:blank";
}

async function checkAccount() {
  try {
    const uid = loggedUid();
    const name = uid && names[uid];
    $("#acctText").textContent = uid ? `已登录：${name || `UID ${uid}`}` : "NGA 账号：未登录";
    $("#loginBtn").textContent = uid ? "重新登录" : "登录 NGA";
    updateAvatarBtn();
    if (uid && (!name || localStorage.getItem("live_my_avatar_uid") !== uid)) {
      const info = await fetchUserInfo(uid);
      if (loggedUid() !== uid) return;
      if (info) {
        localStorage.setItem("live_my_avatar", info.avatar || "");
        localStorage.setItem("live_my_avatar_uid", uid);
      }
      if (names[uid]) $("#acctText").textContent = `已登录：${names[uid]}`;
      updateAvatarBtn();
    }
  } catch (e) { /* 忽略 */ }
}

const PERSON_SVG = '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="16" fill="#9aa0a6"/><circle cx="16" cy="12.5" r="5.5" fill="#fff"/><path d="M5.6 26.5C7.6 22 11.5 19.8 16 19.8s8.4 2.2 10.4 6.7A15.9 15.9 0 0 1 16 32a15.9 15.9 0 0 1-10.4-5.5z" fill="#fff"/></svg>';
function updateAvatarBtn() {
  const uid = loggedUid();
  const av = uid && localStorage.getItem("live_my_avatar_uid") === uid ? localStorage.getItem("live_my_avatar") : "";
  $$(".menuBtn").forEach((b) => {
    b.classList.toggle("guest", !uid);
    if (av) {
      b.innerHTML = `<img alt="" src="${esc(av)}">`;
      b.firstChild.onerror = () => { b.innerHTML = PERSON_SVG; };
    } else b.innerHTML = PERSON_SVG;
  });
}

// 安卓 App 的返回键：先关面板，再从帖子回到列表；返回 false 时 App 退出
window.__androidBack = () => {
  const open = ["#loginPanel", "#jumpPanel", "#userPanel", "#userSheet", "#menuPanel", "#lightbox"].find((s) => !$(s).classList.contains("hidden"));
  if (open) {
    if (open === "#loginPanel") closeLogin(); else $(open).classList.add("hidden");
    return true;
  }
  if (st.view === "user") { leaveUserHome(); return true; }
  if (sr.open) { srClose(); return true; }
  if (st.view === "thread") { backFromThread(); return true; }
  if (st.view === "list") { backFromList(); return true; }
  return false;
};

// ---------- 帖子内搜索 ----------
// NGA 没有帖内搜索接口（thread.php 的 key 只按版面搜标题，App 接口忽略关键词），只能从最新页往前逐页拉回来本地匹配。
// 拉过的整页按「帖号 + 只看谁」缓存，最后一页每次重拉（还在长）
const SR_GAP = 300, SR_CACHE_MAX = 400;
const sr = { open: false, running: false, gen: 0, tid: "", q: "", terms: [], results: [], seen: new Set(), done: 0, total: 0,
  minTs: 0, maxTs: 0, error: "", wait: 0, who: "", authorMode: false, cache: new Map(), cacheKey: "", scrollY: 0, atBottom: true };

function srPlain(s) {
  let t = String(s || "");
  for (let i = 0; i < 6 && /\[quote\]/i.test(t); i++) t = t.replace(/\[quote\](?:(?!\[quote\])[\s\S])*?\[\/quote\]/gi, " ");
  t = t.replace(/\[b\]Reply to \[pid=[\s\S]*?\[\/b\]/gi, " ")
    .replace(/\[img\][\s\S]*?\[\/img\]/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\[[^\]\n]{1,80}\]/g, "");
  return decodeEntities(t).replace(/\s+/g, " ").trim();
}
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function srSnippet(text, terms) {
  const low = text.toLowerCase();
  const at = Math.max(0, Math.min(...terms.map((w) => low.indexOf(w)).filter((i) => i >= 0)));
  const from = Math.max(0, at - 30);
  const cut = (from ? "…" : "") + text.slice(from, from + 120) + (from + 120 < text.length ? "…" : "");
  const re = new RegExp(terms.map((w) => reEsc(esc(w))).join("|"), "gi");
  return esc(cut).replace(re, (m) => `<mark>${m}</mark>`);
}

function srUi() {
  const on = sr.open;
  $("#top .bar.tabs").classList.toggle("hidden", on);
  $("#top .sbar").classList.toggle("hidden", !on);
  $("#sStatus").classList.toggle("hidden", !on);
  $("#sFeed").classList.toggle("hidden", !on);
  ["#feed", "#topMore", "#more"].forEach((s) => $(s).classList.toggle("hidden", on));
  $("#jumpBtn").classList.toggle("hidden", on);
  $("#jumpBack").classList.toggle("hidden", on || !st.backs.length);
  if (on) $("#newTip").classList.add("hidden");
}
function srOpen() {
  if (st.view !== "thread" || sr.open) return;
  sr.scrollY = window.scrollY;
  sr.atBottom = st.atBottom;
  sr.open = true;
  if (sr.tid !== st.tid) Object.assign(sr, { tid: st.tid, q: "", results: [], error: "", done: 0, total: 0 });
  srUi();
  srRender();
  window.scrollTo(0, 0);
  if (!sr.results.length) setTimeout(() => $("#sInput").focus(), 50);
}
function srClose() {
  if (!sr.open) return;
  sr.gen++;
  sr.running = false;
  sr.open = false;
  $("#sInput").blur();
  srUi();
  st.atBottom = sr.atBottom;
  if (sr.atBottom) scrollToBottom(); else window.scrollTo(0, sr.scrollY);
}

async function srPage(p, gen) {
  for (let i = 0; ; i++) {
    try {
      const d = await fetchPage(st.tid, p, st.authorid);
      Object.assign(st.users, d.users);
      if (p !== "e") {
        sr.cache.set(p, d);
        if (sr.cache.size > SR_CACHE_MAX) sr.cache.delete(sr.cache.keys().next().value);
      }
      return d;
    } catch (e) {
      if (i >= 3 || !/503|429|频繁|过快|限制/.test(e.message)) throw e;
      for (let s = 10 * (i + 1); s > 0; s--) {
        if (gen !== sr.gen) throw e;
        sr.wait = s;
        srRender();
        await sleep(1000);
      }
      sr.wait = 0;
    }
  }
}
function srCollect(posts) {
  for (const p of posts) {
    if (p.ts) {
      sr.minTs = sr.minTs ? Math.min(sr.minTs, p.ts) : p.ts;
      sr.maxTs = Math.max(sr.maxTs, p.ts);
    }
    if (sr.seen.has(String(p.pid))) continue;
    const text = srPlain(p.content);
    const low = text.toLowerCase();
    if (!sr.terms.every((w) => low.includes(w))) continue;
    sr.seen.add(String(p.pid));
    sr.results.push({ pid: String(p.pid), lou: p.lou, authorid: p.authorid, ts: p.ts, html: srSnippet(text, sr.terms) });
  }
  sr.results.sort((a, b) => b.lou - a.lou);
}
async function srRun() {
  if (sr.running) {
    sr.gen++;
    sr.running = false;
    return srRender();
  }
  const q = $("#sInput").value.trim();
  if (!q) return toast("输入要搜索的关键词");
  if (!st.topic) return toast("帖子还没加载完，稍后再搜");
  $("#sInput").blur();
  const gen = ++sr.gen;
  const key = `${st.tid}|${st.authorid || ""}`;
  if (sr.cacheKey !== key) { sr.cache = new Map(); sr.cacheKey = key; }
  const n = Number($("#sRange").value) || 20;
  Object.assign(sr, { running: true, tid: st.tid, q, terms: q.toLowerCase().split(/\s+/).filter(Boolean), results: [], seen: new Set(),
    done: 0, total: n, minTs: 0, maxTs: 0, error: "", wait: 0, authorMode: !!st.authorid,
    who: st.mode === "op" ? "楼主" : st.mode === "user" ? st.user.name : "" });
  srRender();
  try {
    const first = await srPage("e", gen);
    if (gen !== sr.gen) return;
    const from = Math.max(1, first.page - n + 1);
    sr.total = first.page - from + 1;
    srCollect(first.posts);
    sr.done = 1;
    srRender();
    for (let p = first.page - 1; p >= from; p--) {
      let d = sr.cache.get(p);
      if (!d) {
        await sleep(SR_GAP);
        if (gen !== sr.gen) return;
        d = await srPage(p, gen);
      }
      if (gen !== sr.gen) return;
      srCollect(d.posts);
      sr.done++;
      srRender();
    }
  } catch (e) {
    if (gen === sr.gen) sr.error = e.message;
  }
  if (gen !== sr.gen) return;
  sr.running = false;
  srRender();
}

function srRender() {
  if (!sr.open) return;
  $("#sGo").textContent = sr.running ? "停止" : "搜索";
  const s = $("#sStatus");
  const who = sr.who ? `，只搜「${sr.who}」的发言` : "";
  const range = sr.minTs ? `（${fmt(sr.minTs)} ~ ${fmt(sr.maxTs)}）` : "";
  s.classList.toggle("err", !!sr.error);
  if (!sr.q) s.textContent = `从最新一页往前搜正文（不含引用）${st.authorid ? `，只搜「${st.mode === "op" ? "楼主" : st.user.name}」的发言` : ""}。约 0.6 秒一页`;
  else if (sr.error) s.textContent = `搜索中断：${sr.error}（已搜 ${sr.done} 页，找到 ${sr.results.length} 条）`;
  else if (sr.running) s.textContent = sr.wait ? `NGA 限流，${sr.wait} 秒后继续… 已搜 ${sr.done}/${sr.total} 页，找到 ${sr.results.length} 条`
    : `正在搜索… 已搜 ${sr.done}/${sr.total} 页，找到 ${sr.results.length} 条${who}`;
  else s.textContent = `「${sr.q}」共 ${sr.results.length} 条 · 搜了最近 ${sr.done} 页${range}${who}`;
  const f = $("#sFeed");
  if (!sr.q) { f.innerHTML = ""; return; }
  if (!sr.results.length) {
    f.innerHTML = sr.running ? "" : `<div class="empty">没找到包含「${esc(sr.q)}」的发言${sr.error ? "" : "。可以把右边的范围调大再搜"}</div>`;
    return;
  }
  f.innerHTML = sr.results.map((r) => `<div class="s-item" data-pid="${esc(r.pid)}" data-lou="${r.lou}">
    <div class="phead"><span class="s-name">${esc(nameOf(r.authorid))}</span><span class="ptime">${shortTime(r.ts)}</span>
    <span class="floor">${sr.authorMode ? `第${r.lou}帖` : `#${r.lou}`}</span></div>
    <div class="s-text">${r.html}</div></div>`).join("");
}

async function srPick(el) {
  const pid = el.dataset.pid, lou = Number(el.dataset.lou);
  const authorMode = sr.authorMode;
  srClose();
  if (!authorMode) return jumpTo({ pid, page: Math.floor(lou / (st.per || 20)) + 1 });
  if (postByPid(pid)) return jumpTo({ pid });
  toast("正在定位这条发言…", 2000);
  let page = null;
  try { page = await pidPage(pid); } catch (e) { page = null; }
  if (!page) return toast("没能定位到这条发言所在的页，稍后再试");
  jumpTo({ pid, page });
}

// ---------- 拉动刷新 ----------
// 帖子页：已经在底部时继续往上拉；帖子列表：已经在顶部时继续往下拉。松手时超过 PULL_PX 就立即刷新
const PULL_PX = 70;
function bindPull() {
  let startY = null, dist = 0;
  const list = () => st.view === "list";
  const show = (text, ms) => (list() ? toast(text, ms || 1500) : ($("#more").textContent = text));
  const reset = () => { st.pulling = false; $("#more").classList.remove("pulling"); updateEdges(); };

  window.addEventListener("touchstart", (e) => {
    startY = null;
    dist = 0;
    if (e.touches.length !== 1 || st.pulling || sr.open || st.view === "user" || st.view === "boards" || (list() && lsr.q)) return;
    // 跳转浏览时一到底就会自动加载更新的楼层，正在加载也允许上拉直接回到最新
    const atEdge = list() ? window.scrollY <= 0 : (isAtBottom() && (!st.loading || st.jump));
    if (atEdge) startY = e.touches[0].clientY;
  }, { passive: true });

  window.addEventListener("touchmove", (e) => {
    if (startY === null) return;
    const y = e.touches[0].clientY;
    dist = list() ? y - startY : startY - y;
    if (dist < 12) return;
    st.pulling = true;
    if (!list()) $("#more").classList.add("pulling");
    show(dist >= PULL_PX ? (!list() && st.jump ? "松开回到最新楼层" : "松开立即刷新") : list() ? "继续下拉刷新" : "继续上拉刷新");
  }, { passive: true });

  window.addEventListener("touchend", async () => {
    if (startY === null) return;
    startY = null;
    if (!st.pulling) return;
    if (dist < PULL_PX) return list() ? (st.pulling = false) : reset();
    const isList = list();
    show("刷新中…", 8000);
    const n = isList ? await refreshList() : await refresh(true);
    const got = isList ? `已刷新，${n} 个帖子有新回复` : `已刷新，新增 ${n} 楼`;
    show(n > 0 ? got : n === 0 ? "已刷新，暂无新回复" : n < 0 ? "刷新失败，稍后再试" : "已刷新", 1800);
    setTimeout(() => (isList ? (st.pulling = false) : reset()), 1800);
  });
}

// ---------- 事件 ----------
// 帖子里的链接如果直接跳走，Scriptable 的 WebView 会整页换成 NGA 官网，系统返回就进了上级版面（杂谈），默认帖不在那里
function bindNgaLinks() {
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a) return;
    let u;
    try { u = new URL(a.getAttribute("href"), "https://bbs.nga.cn/"); } catch (err) { return; }
    const host = u.hostname;
    if (!/(^|\.)nga\.cn$/.test(host) && !host.endsWith("ngabbs.com") && !host.endsWith("ngacn.cc")) return;
    const file = u.pathname.split("/").pop();
    if (file === "thread.php") {
      const fid = u.searchParams.get("fid");
      const stid = u.searchParams.get("stid");
      if (!fid && !stid) return;
      e.preventDefault();
      e.stopPropagation();
      lst.picked = true;
      showList(stid ? { fid: fid || "", stid, name: "" } : fid);
      return;
    }
    if (file !== "read.php") return;
    const tid = u.searchParams.get("tid") || a.dataset.jtid || "";
    const pid = u.searchParams.get("pid") || (a.dataset.jpid && a.dataset.jpid !== "0" ? a.dataset.jpid : "");
    // 同帖引用仍走原来的 jumpTo
    if (a.classList.contains("qjump") && (!tid || tid === String(st.tid))) return;
    e.preventDefault();
    e.stopPropagation();
    if (tid && tid !== String(st.tid)) {
      if (pid) openPostAt(tid, pid);
      else openThread(tid);
      return;
    }
    if (!pid) return;
    const el = postByPid(pid);
    if (el) flashPost(el);
    else {
      const page = parseInt(a.dataset.jpage, 10);
      if (page) jumpTo({ pid, page });
    }
  }, true);
}

function bind() {
  bindNgaLinks();
  $$(".menuBtn").forEach((b) => b.onclick = () => { checkAccount(); $("#menuPanel").classList.remove("hidden"); });
  updateAvatarBtn();
  $("#backBtn").onclick = () => backFromThread();
  $("#favBtn").onclick = () => favToggleThread();
  $("#listBack").onclick = () => backFromList();
  $("#boardSearch").addEventListener("input", () => {
    brd.query = $("#boardSearch").value.trim();
    renderBoards();
  });
  $("#boardFeed").addEventListener("click", (e) => {
    if (e.target.closest("[data-retry]")) return loadBoards();
    if (brd.sel === "fav" && !brd.query && favClick(e)) return;
    const nav = e.target.closest("[data-sel]");
    if (nav) return selectBoardGroup(nav.dataset.sel);
    const b = e.target.closest("[data-fid]");
    if (!b) return;
    openBoard({ fid: b.dataset.fid, stid: b.dataset.stid || "", name: b.dataset.name || "" });
  });
  $("#boardFeed").addEventListener("error", (e) => {
    if (e.target instanceof HTMLImageElement) e.target.remove();
  }, true);
  $("#homeThread").onclick = () => {
    $("#menuPanel").classList.add("hidden");
    openThread(HOME_TID);
  };
  $("#listFeed").addEventListener("click", (e) => {
    const t = e.target.closest(".topic[data-tid]");
    if (!t) return;
    lst.scrollY = window.scrollY;
    lst.picked = true;
    openThread(t.dataset.tid);
  });
  new IntersectionObserver((ents) => {
    if (st.view === "list" && ents.some((e) => e.isIntersecting)) loadListPage();
  }, { rootMargin: `0px 0px ${PREFETCH_PX}px 0px` }).observe($("#listMore"));
  const openFav = () => {
    $("#menuPanel").classList.add("hidden");
    showBoards();
    selectBoardGroup("fav");
  };
  $("#favOpen").onclick = openFav;
  const li = $("#lsInput");
  li.addEventListener("focus", lsUi);
  li.addEventListener("input", lsUi);
  // 失焦会先于「取消」的点击触发，晚一点再收起按钮，否则按钮先消失、点击落空
  li.addEventListener("blur", () => setTimeout(lsUi, 250));
  li.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); lsSearch(); } });
  $("#lsClear").onclick = () => { li.value = ""; li.focus(); lsUi(); };
  $("#lsCancel").onclick = lsCancel;
  $("#searchBtn").onclick = srOpen;
  $("#sGo").onclick = srRun;
  $("#sClose").onclick = srClose;
  $("#sInput").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); if (!sr.running) srRun(); } });
  $("#sFeed").addEventListener("click", (e) => { const it = e.target.closest(".s-item"); if (it) srPick(it); });
  $$(".favEntry").forEach((b) => b.onclick = openFav);
  $("#menuClose").onclick = () => $("#menuPanel").classList.add("hidden");
  $("#autoSel").value = localStorage.getItem("live_auto") || "30";
  $("#autoSel").onchange = setAuto;
  $("#themeSel").value = document.documentElement.dataset.theme;
  $("#themeSel").onchange = () => {
    document.documentElement.dataset.theme = $("#themeSel").value;
    localStorage.setItem("live_theme", $("#themeSel").value);
  };
  $("#tidGo").onclick = () => {
    const raw = $("#tidInput").value.trim();
    const m = raw.match(/tid=(\d+)/) || raw.match(/^(\d+)$/);
    if (!m) return toast("请输入帖子链接或数字 tid");
    $("#menuPanel").classList.add("hidden");
    openThread(m[1]);
  };
  $("#loginBtn").onclick = openLogin;
  $("#loginClose").onclick = closeLogin;

  $$("[data-mode]").forEach((b) => b.onclick = () => {
    if (b.dataset.mode === "user") {
      $("#userName").value = "";
      $("#userPanel").classList.remove("hidden");
      return;
    }
    setMode(b.dataset.mode);
    start();
  });
  const pickName = () => {
    const r = resolveUser($("#userName").value);
    if (!r) return toast("在已加载的楼层里没找到这个昵称，可以先多翻几页，或直接点楼层里的用户名", 5000);
    if (r.many) return toast(`匹配到多个：${r.many.map((u) => u.name).join("、")}，请输入完整昵称`, 5000);
    $("#userPanel").classList.add("hidden");
    if (st.topic && r.uid === st.topic.authorid) setMode("op"); else setMode("user", r);
    start();
  };
  $("#userOk").onclick = pickName;
  $("#userName").addEventListener("keydown", (e) => e.key === "Enter" && pickName());
  $("#userCancel").onclick = () => $("#userPanel").classList.add("hidden");

  new IntersectionObserver((ents) => {
    if (st.view === "thread" && ents.some((e) => e.isIntersecting)) loadOlder(st.gen, false);
  }, { rootMargin: `${PREFETCH_PX}px 0px 0px 0px` }).observe($("#topMore"));
  new IntersectionObserver((ents) => {
    if (st.jump && ents.some((e) => e.isIntersecting)) loadNewer(st.gen);
  }, { rootMargin: `0px 0px ${PREFETCH_PX}px 0px` }).observe($("#more"));
  bindPull();

  let scrollPending = false;
  window.addEventListener("scroll", () => {
    st.atBottom = isAtBottom();
    if (st.atBottom) $("#newTip").classList.add("hidden");
    if (!scrollPending) { scrollPending = true; requestAnimationFrame(() => { scrollPending = false; saveAnchor(); }); }
  }, { passive: true });
  // 楼层区高度一变（图片、表情加载撑高，插入楼层）就按阅读锚点校正位置；停在底部时继续贴底
  // 隐藏→显示（从列表回到帖子）那一下高度从 0 变成 N，不算内容变化
  let feedH = 0;
  new ResizeObserver((ents) => {
    const h = ents[ents.length - 1].contentRect.height;
    const was = feedH;
    feedH = h;
    if (was && h) keepReading();
  }).observe($("#feed"));
  window.addEventListener("touchstart", () => { st.anchor = null; }, { passive: true });
  $("#jumpBack").onclick = goBack;
  $("#jumpBtn").onclick = () => {
    $("#jumpInput").value = "";
    $("#jumpPanel").classList.remove("hidden");
    setTimeout(() => $("#jumpInput").focus(), 50);
  };
  const doJump = () => {
    const lou = parseInt($("#jumpInput").value, 10);
    if (isNaN(lou) || lou < 0) return showTip("请输入楼层号");
    if (st.mode === "all" && st.topic && lou >= st.topic.rows) return showTip(`本帖目前只有 #0 ~ #${st.topic.rows - 1}`);
    $("#jumpPanel").classList.add("hidden");
    $("#jumpInput").blur();
    jumpTo({ lou });
  };
  $("#jumpGo").onclick = doJump;
  $("#jumpInput").addEventListener("keydown", (e) => e.key === "Enter" && doJump());
  $("#jumpCancel").onclick = () => $("#jumpPanel").classList.add("hidden");
  $("#toTop").onclick = () => window.scrollTo({ top: 0, behavior: "smooth" });
  $("#toBottom").onclick = () => window.scrollTo({ top: pageBottom(), behavior: "smooth" });
  $("#newTip").onclick = () => { $("#newTip").classList.add("hidden"); scrollToBottom(); };

  $("#feed").addEventListener("click", (e) => {
    // 任何位置的用户名轻点是「只看此人」，长按是菜单；引用框/回复条其余区域点了跳到原楼
    const un = e.target.closest(".uname[data-uid], .at[data-uid]");
    if (un) {
      e.preventDefault();
      if (!localStorage.getItem("live_lp_tip")) {
        localStorage.setItem("live_lp_tip", "1");
        toast("提示：长按用户名可以进入他的个人主页，看他所有的发帖和回复", 5000);
      }
      return onlyUser(userOf(un));
    }
    const t = jumpTargetOf(e, st.tid);
    if (t) {
      e.preventDefault();
      return jumpTo(t);
    }
    const box = e.target.closest("[data-jtid]");
    if (box && box.dataset.jtid && box.dataset.jtid !== String(st.tid)) {
      e.preventDefault();
      const pid = box.dataset.jpid;
      if (pid && pid !== "0") return openPostAt(box.dataset.jtid, pid);
      return openThread(box.dataset.jtid);
    }
    const img = e.target.closest(".pimg");
    if (img) {
      $("#lightbox img").src = img.src;
      $("#lightbox").classList.remove("hidden");
    }
  });
  $("#lightbox").onclick = () => $("#lightbox").classList.add("hidden");
  // 切回前台立刻刷新一次
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshCurrent(); });
}

(async function init() {
  resetHome();
  bind();
  bindUserHome();
  setTitle();
  const pages = "https://vitocichen.github.io/NGA/data/";
  const [smiles, remoteNames] = await Promise.all([
    fetch(`${pages}smiles.json`).then((r) => r.json()).catch(() => null),
    fetch(`${pages}names.json`).then((r) => r.json()).catch(() => null),
  ]);
  if (smiles) window.SMILES = smiles;
  // 游客拿不到用户名：合并 GitHub 定时任务以登录身份积累的昵称表，本机学到的优先
  if (remoteNames) names = { ...remoteNames, ...names };
  await start();
  setAuto();
  favLoad();
  checkAccount();
})();
