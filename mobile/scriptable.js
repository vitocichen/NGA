// NGA 实时阅读（在 iPhone 的 Scriptable 里运行）
// 页面从 GitHub Pages 下载，以 https://bbs.nga.cn/ 的身份打开，所以能直接实时读取 NGA，不经过任何服务器。
// 页面更新后重新运行即可，不用改这个脚本。
const PAGE = "https://vitocichen.github.io/NGA/live.html";
const fm = FileManager.local();
const cache = fm.joinPath(fm.documentsDirectory(), "nga_live.html");

let html = null;
try {
  const req = new Request(`${PAGE}?t=${Date.now()}`);
  req.timeoutInterval = 15;
  html = await req.loadString();
  if (!html.includes("NGA_LIVE")) throw new Error("下载到的页面内容不对");
  fm.writeString(cache, html);
} catch (e) {
  // 网络不好时用上次下载的页面
  if (fm.fileExists(cache)) {
    html = fm.readString(cache);
  } else {
    const a = new Alert();
    a.title = "加载失败";
    a.message = String(e);
    a.addAction("好");
    await a.present();
  }
}

// 游客读帖通道：NGA 登录状态下读帖会随机串成别的帖子（官网也一样），游客正常。
// 页面里的请求总会带上登录 Cookie，所以页面把要读的地址放进队列，这里用原生 Request（不带 WebView 的登录 Cookie）按游客身份读。
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
let guestJs = "";
const sleep = (ms) => new Promise((ok) => Timer.schedule(ms, false, ok));

async function guestGet(url) {
  const once = async (u) => {
    const r = new Request(u);
    r.timeoutInterval = 15;
    // Referer 必须带，否则游客令牌一直被判「访客不能直接访问」
    r.headers = { "User-Agent": UA, Referer: "https://bbs.nga.cn/", Accept: "*/*", "Accept-Language": "zh-CN,zh;q=0.9",
      Cookie: guestJs ? `guestJs=${guestJs}` : "" };
    const data = await r.load();
    return { status: r.response.statusCode, data };
  };
  let res = await once(url);
  const text = res.data.toRawString ? res.data.toRawString() : "";
  const m = (text || "").match(/guestJs=([^;']+)/);
  if (res.status === 403 && m) {
    guestJs = m[1];
    await sleep(500);
    res = await once(`${url}${url.includes("?") ? "&" : "?"}rand=${Math.floor(Math.random() * 1000)}`);
  }
  return res;
}

async function serve(wv, it) {
  let js;
  try {
    if (!/^https:\/\/bbs\.nga\.cn\/read\.php\?/.test(it.url)) throw new Error("只允许读帖地址");
    const res = await guestGet(it.url);
    js = `window.__nativeDone(${it.id}, ${res.status}, ${JSON.stringify(res.data.toBase64String())})`;
  } catch (e) {
    js = `window.__nativeDone(${it.id}, 0, "", ${JSON.stringify(String(e.message || e))})`;
  }
  try { await wv.evaluateJavaScript(js); } catch (e) { /* 页面已关闭 */ }
}

if (html) {
  const wv = new WebView();
  await wv.loadHTML(html, "https://bbs.nga.cn/");
  await wv.evaluateJavaScript("window.__nativeBridge = 1; 1");
  let open = true;
  const shown = wv.present(true).then(() => { open = false; });
  while (open) {
    await sleep(250);
    let list = [];
    try { list = JSON.parse(await wv.evaluateJavaScript("window.__nativeTake ? window.__nativeTake() : '[]'")); } catch (e) { list = []; }
    for (const it of list) serve(wv, it);
  }
  await shown;
}
Script.complete();
