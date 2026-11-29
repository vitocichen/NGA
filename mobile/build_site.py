"""生成手机版静态站点：python mobile/build_site.py --out _site

由 GitHub Actions 定时运行。环境变量 NGA_COOKIE（可选）用于以登录身份抓取，这样用户名才完整。
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

from nga_api import NgaClient, NgaError  # noqa: E402

THREADS = ["47288722"]
ALL_PAGES = 15
# 楼主按时间同步：覆盖最近 7 天，最多 OP_MAX_PAGES 页
OP_DAYS = 7
OP_MAX_PAGES = 20
# 指定用户：手机上查过的人进关注列表，每次运行都刷新他最近 7 天的发言；最多 5 人，3 天没再查看就移除
WATCH_MAX = 5
WATCH_DAYS = 3
WATCH_FILE = os.path.join(ROOT, "data", "watch.json")
STATIC_FILES = ["index.html", "m.css", "m.js", "manifest.json", "icon-180.png", "icon-512.png",
                "live.html", "live.css", "live.js", "install.html", "scriptable.js",
                "android.html", "loader.js", "nga-live.user.js",
                "stock.html", "stock.css", "stock.js", "stock-scriptable.js"]
# 电脑版与手机版共用的文件（A 股页面用到计算模块、一键判断、图表库和板块名单）
SHARED_FILES = ("render.js", "themes.css", "volcore.js", "judge.js", "echarts.min.js", "boards_seed.json")


def collect(client, tid, authorid, pages, since=0):
    """从最后一页往前取，最多 pages 页；给了 since 时取到早于 since 的楼层为止，并丢掉更早的。"""
    try:
        last = client.page(tid, "e", authorid, fresh=True)
    except NgaError as e:
        # 登录态请求末页时，NGA 会对这个超长帖返回 2048。没有末页就只取第 1 页，不能因此停掉整站发布
        if "2048" not in str(e) and "找不到内容" not in str(e):
            raise
        print(f"[{tid}] 末页被拒（{e}），改抓第 1 页")
        last = client.page(tid, 1, authorid, fresh=True)
        posts = list(last["posts"])
        if since:
            posts = [x for x in posts if x["ts"] >= since]
        return last, posts, dict(last["users"])
    posts, users = list(last["posts"]), dict(last["users"])
    for p in range(last["page"] - 1, max(0, last["page"] - pages), -1):
        if since and posts and posts[0]["ts"] < since:
            break
        d = client.page(tid, p, authorid)
        posts = d["posts"] + posts
        users.update(d["users"])
    if since:
        posts = [x for x in posts if x["ts"] >= since]
    return last, posts, users


def slim(p):
    return {k: p[k] for k in ("lou", "pid", "authorid", "ts", "time", "content", "score", "alterinfo", "subject")
            if p.get(k) not in (None, "", 0) or k in ("lou", "ts")}


def build_thread(client, tid):
    # 抓取任务本身已覆盖最近几十页，不需要再后台扫描昵称
    client._harvested.add(tid)
    last, posts_all, users = collect(client, tid, None, ALL_PAGES)
    _, posts_op, users_op = collect(client, tid, last["authorid"], OP_MAX_PAGES, since=time.time() - OP_DAYS * 86400)
    users.update(users_op)
    uids = {p["authorid"] for p in posts_all + posts_op}
    slim_users = {}
    for uid in uids:
        u = users.get(uid, {})
        name = u.get("name") or ""
        if not name or name.startswith("UID:"):
            name = client.names.get(uid) or f"UID:{uid}"
        slim_users[uid] = {"name": name, "rep": u.get("rep"), "prestige": u.get("prestige")}
    return {
        "tid": tid, "title": last["title"], "author": last["author"], "authorid": last["authorid"],
        "forum": last["forum"], "rows_total": last["rows_total"], "lastpost": last["lastpost"],
        "posts": [slim(p) for p in posts_all], "op_posts": [slim(p) for p in posts_op], "users": slim_users,
    }


def update_watch(client):
    """读上次的关注列表，加入本次请求（环境变量 NGA_USERS，逗号分隔昵称），去掉过期的。"""
    try:
        with open(WATCH_FILE, encoding="utf-8") as f:
            watch = json.load(f)
    except (OSError, ValueError):
        watch = []
    now = int(time.time())
    for name in [x.strip() for x in os.environ.get("NGA_USERS", "").replace("，", ",").split(",") if x.strip()]:
        try:
            u = client.find_user(name)
        except NgaError as e:
            print(f"查找用户「{name}」失败：{e}")
            continue
        watch = [w for w in watch if w["uid"] != u["uid"]]
        watch.insert(0, {"uid": u["uid"], "name": u["name"], "ts": now})
        print(f"关注用户：{u['name']}（UID {u['uid']}）")
    return [w for w in watch if w["ts"] > now - WATCH_DAYS * 86400][:WATCH_MAX]


def build_user(client, tid, title, op_uid, user):
    try:
        _, posts, users = collect(client, tid, user["uid"], OP_MAX_PAGES, since=time.time() - OP_DAYS * 86400)
    except NgaError:
        # 这个人在本帖没有发言
        posts, users = [], {}
    slim_users = {uid: {"name": (u.get("name") if not str(u.get("name", "")).startswith("UID:") else None)
                        or client.names.get(uid) or user["name"], "rep": u.get("rep"), "prestige": u.get("prestige")}
                  for uid, u in users.items()}
    return {"tid": tid, "title": title, "authorid": op_uid, "user": {"uid": user["uid"], "name": user["name"]},
            "posts": [slim(p) for p in posts], "users": slim_users}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(ROOT, "_site"))
    out = ap.parse_args().out
    os.makedirs(os.path.join(out, "data"), exist_ok=True)

    client = NgaClient()
    cookie = os.environ.get("NGA_COOKIE", "").strip()
    if cookie:
        try:
            print("以登录身份抓取：", client.login_with_cookie(cookie))
        except NgaError as e:
            print("NGA_COOKIE 无效，改用游客身份：", e)
    else:
        print("未设置 NGA_COOKIE，以游客身份抓取，部分用户名只能显示 UID")

    watch = []
    index = []
    try:
        watch = update_watch(client)
    except Exception as e:
        print("读取关注列表失败，继续发布页面：", e)
    for tid in THREADS:
        t = time.time()
        try:
            data = build_thread(client, tid)
        except NgaError as e:
            print(f"[{tid}] 抓取失败：{e}")
            continue
        with open(os.path.join(out, "data", f"{tid}.json"), "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, separators=(",", ":"))
        named = sum(1 for u in data["users"].values() if not u["name"].startswith("UID:"))
        print(f"[{tid}] {data['title']}：全部 {len(data['posts'])} 楼，楼主 {len(data['op_posts'])} 帖，"
              f"昵称 {named}/{len(data['users'])}，{time.time() - t:.1f}s")
        index.append({k: data[k] for k in ("tid", "title", "author", "rows_total", "lastpost")})
        for user in watch:
            try:
                ud = build_user(client, tid, data["title"], data["authorid"], user)
            except NgaError as e:
                print(f"[{tid}] 用户 {user['name']} 抓取失败：{e}")
                continue
            with open(os.path.join(out, "data", f"{tid}.u{user['uid']}.json"), "w", encoding="utf-8") as f:
                json.dump(ud, f, ensure_ascii=False, separators=(",", ":"))
            print(f"[{tid}] 用户 {user['name']}：近 {OP_DAYS} 天 {len(ud['posts'])} 帖")

    data_dir = os.path.join(out, "data")
    os.makedirs(data_dir, exist_ok=True)
    if index:
        with open(os.path.join(data_dir, "index.json"), "w", encoding="utf-8") as f:
            json.dump({"updated": int(time.time()), "threads": index,
                       "watch": [{"uid": w["uid"], "name": w["name"]} for w in watch]}, f, ensure_ascii=False)
        with open(os.path.join(data_dir, "watch.json"), "w", encoding="utf-8") as f:
            json.dump(watch, f, ensure_ascii=False)
        try:
            with open(os.path.join(data_dir, "smiles.json"), "w", encoding="utf-8") as f:
                json.dump(client.smiles(), f, ensure_ascii=False)
        except Exception as e:
            print("表情表抓取失败：", e)
        # 实时版以游客身份直连 NGA 拿不到用户名，开页时合并这份（登录身份抓取积累的）昵称表
        with open(os.path.join(data_dir, "names.json"), "w", encoding="utf-8") as f:
            json.dump(client.names, f, ensure_ascii=False, separators=(",", ":"))
    else:
        print("所有帖子都抓取失败，仍发布手机页面")
        cached_names = os.path.join(ROOT, "data", "names.json")
        if os.path.exists(cached_names):
            shutil.copy2(cached_names, os.path.join(data_dir, "names.json"))

    publish_static(out)
    print("站点已生成：", out)


def publish_static(out):
    """页面文件和帖子数据分开。抓帖失败也不能挡住 Scriptable 用的 live.html。"""
    here = os.path.dirname(os.path.abspath(__file__))
    os.makedirs(out, exist_ok=True)
    for name in STATIC_FILES:
        shutil.copy2(os.path.join(here, name), out)
    for shared in SHARED_FILES:
        shutil.copy2(os.path.join(ROOT, "web", shared), out)
    version_assets(os.path.join(out, "live.html"), out, ("themes.css", "m.css", "live.css", "render.js", "live.js"))
    version_assets(os.path.join(out, "stock.html"), out, ("themes.css", "stock.css", "echarts.min.js", "volcore.js", "stock.js", "judge.js"))


def version_assets(page, out, names):
    """Pages 的 CDN 会忽略查询参数，?v= 换不掉旧脚本。版本号写进文件名，新页面才会拉到新文件。"""
    with open(page, encoding="utf-8") as f:
        html = f.read()
    for name in names:
        src = os.path.join(out, name)
        with open(src, "rb") as f:
            raw = f.read()
        ver = hashlib.sha1(raw).hexdigest()[:10]
        stem, ext = os.path.splitext(name)
        hashed = f"{stem}.{ver}{ext}"
        with open(os.path.join(out, hashed), "wb") as f:
            f.write(raw)
        html = re.sub(rf'(["/]){re.escape(name)}"', rf'\g<1>{hashed}"', html)
    with open(page, "w", encoding="utf-8") as f:
        f.write(html)


if __name__ == "__main__":
    main()
