#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""下注引擎：每人用自己登录的 TG 号，按每期节奏把注单打出去。
数据走站点的后台数据库，网页上改，这边几秒内生效。"""
import os
import time
import json
import asyncio
import logging

import httpx
from telethon import TelegramClient
from telethon.sessions import StringSession
from telethon.errors import (
    SessionPasswordNeededError,
    PhoneCodeInvalidError,
    PhoneCodeExpiredError,
    PhoneNumberInvalidError,
    FloodWaitError,
    PasswordHashInvalidError,
    ApiIdInvalidError,
)

BASE = os.path.dirname(os.path.abspath(__file__))


def _load_env():
    p = os.path.join(BASE, ".env")
    if not os.path.exists(p):
        return
    try:
        with open(p, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except Exception:
        pass


_load_env()

PB_URL = (os.getenv("PB_URL") or "").rstrip("/")
ENG_EMAIL = os.getenv("ENG_EMAIL", "").strip()
ENG_PASSWORD = os.getenv("ENG_PASSWORD", "").strip()
DRAW_API = "https://pc28.help/api/kj.json?nbr=1"
TICK = 3.0
DATA_EVERY = 5.0

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
log = logging.getLogger("engine")
logging.getLogger("httpx").setLevel(logging.WARNING)


def norm_target(t):
    t = (t or "").strip()
    for p in ("https://", "http://"):
        if t.startswith(p):
            t = t[len(p):]
    if t.startswith("t.me/"):
        t = t[5:]
    if t.startswith("telegram.me/"):
        t = t[12:]
    t = t.strip("/")
    if t.startswith("@"):
        return t[1:]
    if t.lstrip("-").isdigit():
        try:
            return int(t)
        except Exception:
            return t
    return t


def bet_text(b):
    tpl = (b.get("template") or "").strip()
    amt = int(b.get("amount") or 0)
    play = (b.get("play") or "").strip()
    if tpl:
        return tpl.replace("{金额}", str(amt)).replace("{amount}", str(amt)).replace("{play}", play)
    return ("%s %d" % (play, amt)).strip()


class PB:
    def __init__(self, url, email, password):
        self.url = url
        self.email = email
        self.password = password
        self.token = ""
        self.http = httpx.AsyncClient(timeout=20.0, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36", "Accept": "application/json"})
        self.backoff = 0

    def _h(self):
        h = {"Content-Type": "application/json"}
        if self.token:
            h["Authorization"] = self.token
        return h

    async def auth(self):
        r = await self.http.post(
            self.url + "/api/collections/users/auth-with-password",
            json={"identity": self.email, "password": self.password},
        )
        if r.status_code == 200:
            self.token = r.json().get("token", "")
            return True
        # 第一次：先注册这个引擎账号
        r2 = await self.http.post(
            self.url + "/api/collections/users/records",
            json={"email": self.email, "password": self.password, "passwordConfirm": self.password},
        )
        if r2.status_code in (200, 201):
            return await self.auth()
        log.error("引擎账号登录失败 %s %s", r.status_code, r.text[:160])
        return False

    async def req(self, method, path, **kw):
        if not self.token:
            if not await self.auth():
                await asyncio.sleep(30)
                return None
        for attempt in range(2):
            try:
                r = await self.http.request(method, self.url + path, headers=self._h(), **kw)
            except Exception as e:
                log.warning("请求失败 %s: %s", path, e)
                self.backoff = min(600, (self.backoff or 15) * 2)
                await asyncio.sleep(self.backoff)
                return None
            if r.status_code == 401 and attempt == 0:
                self.token = ""
                if not await self.auth():
                    return None
                continue
            if r.status_code >= 500 or r.status_code == 429:
                self.backoff = min(600, (self.backoff or 30) * 2)
                log.warning("后端 %s，等 %ss", r.status_code, self.backoff)
                await asyncio.sleep(self.backoff)
                return None
            self.backoff = 0
            if r.status_code >= 300:
                log.debug("%s %s -> %s %s", method, path, r.status_code, r.text[:200])
                return {"_err": r.status_code, "_text": r.text[:300]}
            if not r.text:
                return {}
            try:
                return r.json()
            except Exception:
                return {}
        return None

    async def list(self, coll, flt=None, sort=None, per_page=100):
        p = {"perPage": str(per_page)}
        if flt:
            p["filter"] = flt
        if sort:
            p["sort"] = sort
        j = await self.req("GET", "/api/collections/%s/records" % coll, params=p)
        if not j or "_err" in j:
            return []
        return j.get("items") or []

    async def patch(self, coll, rid, data):
        return await self.req("PATCH", "/api/collections/%s/records/%s" % (coll, rid), json=data)

    async def create(self, coll, data):
        return await self.req("POST", "/api/collections/%s/records" % coll, json=data)

    async def delete(self, coll, rid):
        return await self.req("DELETE", "/api/collections/%s/records/%s" % (coll, rid))


class Engine:
    def __init__(self):
        self.pb = PB(PB_URL, ENG_EMAIL, ENG_PASSWORD) if PB_URL else None
        self.clients = {}
        self.pending = {}
        self.locks = {}
        self.last_fire = {}
        self.data = {"accounts": [], "settings": [], "targets": [], "bets": []}
        self.draw = {"nbr": "", "round": "", "next_ts": 0, "last": {}}
        self.status_id = None
        self.connect_try = {}
        self.last_status = 0.0
        self.http = httpx.AsyncClient(headers={"User-Agent": "Mozilla/5.0"}, timeout=15.0)

    # ---------------------------------------------------------- 工具
    def lock(self, uid):
        if uid not in self.locks:
            self.locks[uid] = asyncio.Lock()
        return self.locks[uid]

    def is_online(self, uid):
        c = self.clients.get(uid)
        return bool(c and c.is_connected())

    def client_for(self, uid):
        return self.clients.get(uid)

    def remaining(self):
        return self.draw["next_ts"] - time.time()

    # ---------------------------------------------------------- 开奖节奏
    async def _refresh_draw(self):
        try:
            r = await self.http.get(DRAW_API)
            j = r.json()
            d = (j.get("data") or [{}])[0]
            mm, ss = (j.get("countdown") or "00:00").split(":")
            self.draw["nbr"] = str(d.get("nbr") or "")
            self.draw["last"] = d
            self.draw["next_ts"] = time.time() + int(mm) * 60 + int(ss)
            try:
                self.draw["round"] = str(int(self.draw["nbr"]) + 1)
            except Exception:
                self.draw["round"] = self.draw["nbr"]
        except Exception as e:
            log.debug("开奖刷新失败: %s", e)

    # ---------------------------------------------------------- Telegram 会话
    async def connect(self, acc):
        uid = acc["user"]
        if not acc.get("session") or not acc.get("api_id"):
            return None
        c = self.clients.get(uid)
        if c and c.is_connected():
            return c
        if time.time() - self.connect_try.get(uid, 0) < 30:
            return None
        self.connect_try[uid] = time.time()
        try:
            c = TelegramClient(StringSession(acc["session"]), int(acc["api_id"]), acc["api_hash"])
            await c.connect()
            if not await c.is_user_authorized():
                await c.disconnect()
                await self.pb.patch("accounts", acc["id"], {"status": "error", "err": "登录失效了，重新连一次"})
                return None
            self.clients[uid] = c
            return c
        except Exception as e:
            log.warning("会话恢复失败 %s: %s", uid, e)
            return None

    async def handle_account(self, acc):
        """处理网页上发起的连号动作"""
        uid = acc["user"]
        st = acc.get("status") or ""
        async with self.lock(uid):
            try:
                if st == "start" and acc.get("api_id") and acc.get("api_hash") and acc.get("phone"):
                    old = self.pending.pop(uid, None)
                    if old:
                        try:
                            await old.disconnect()
                        except Exception:
                            pass
                    c = TelegramClient(StringSession(), int(acc["api_id"]), acc["api_hash"])
                    await c.connect()
                    try:
                        await c.send_code_request(acc["phone"])
                    except PhoneNumberInvalidError:
                        await self.pb.patch("accounts", acc["id"], {"status": "error", "err": "手机号格式不对，要带国家码"})
                        return
                    except ApiIdInvalidError:
                        await self.pb.patch("accounts", acc["id"], {"status": "error", "err": "api_id / api_hash 对不上"})
                        return
                    except FloodWaitError as e:
                        await self.pb.patch("accounts", acc["id"], {"status": "error",
                                                                    "err": "操作太频繁，等 %d 分钟" % (e.seconds // 60 + 1)})
                        return
                    self.pending[uid] = c
                    await self.pb.patch("accounts", acc["id"], {"status": "code_sent", "err": ""})
                    log.info("验证码已发 %s", acc.get("phone"))
                    return

                if st == "code_sent" and (acc.get("code") or "").strip():
                    c = self.pending.get(uid)
                    if not c:
                        await self.pb.patch("accounts", acc["id"], {"status": "error", "err": "登录超时了，重新填一次账号信息"})
                        return
                    try:
                        await c.sign_in(phone=acc["phone"], code=(acc["code"] or "").strip())
                    except SessionPasswordNeededError:
                        await self.pb.patch("accounts", acc["id"], {"status": "need_password", "code": ""})
                        return
                    except PhoneCodeInvalidError:
                        await self.pb.patch("accounts", acc["id"], {"code": "", "err": "验证码不对，重新输一次"})
                        return
                    except PhoneCodeExpiredError:
                        await self.pb.patch("accounts", acc["id"], {"status": "error", "err": "验证码过期了，重新连一次"})
                        return
                    await self._finish(acc, c)
                    return

                if st == "need_password" and (acc.get("password") or "").strip():
                    c = self.pending.get(uid)
                    if not c:
                        await self.pb.patch("accounts", acc["id"], {"status": "error", "err": "登录超时了，重新填一次账号信息"})
                        return
                    try:
                        await c.sign_in(password=acc["password"])
                    except PasswordHashInvalidError:
                        await self.pb.patch("accounts", acc["id"], {"password": "", "err": "二级密码不对"})
                        return
                    await self._finish(acc, c)
                    return

                if st == "logout":
                    c = self.clients.pop(uid, None) or self.pending.pop(uid, None)
                    if c:
                        try:
                            await c.log_out()
                        except Exception:
                            try:
                                await c.disconnect()
                            except Exception:
                                pass
                    await self.pb.patch("accounts", acc["id"], {"status": "none", "session": "", "tg_name": "",
                                                                "tg_uname": "", "err": ""})
                    return

                if st == "ok" and not self.is_online(uid):
                    await self.connect(acc)
            except FloodWaitError as e:
                await self.pb.patch("accounts", acc["id"], {"err": "太频繁，等 %d 秒" % e.seconds})
            except Exception as e:
                log.warning("账号处理异常 %s: %s", uid, e)
                await self.pb.patch("accounts", acc["id"], {"status": "error", "err": str(e)[:200]})

    async def _finish(self, acc, c):
        uid = acc["user"]
        me = await c.get_me()
        s = c.session.save()
        self.pending.pop(uid, None)
        self.clients[uid] = c
        await self.pb.patch(
            "accounts",
            acc["id"],
            {
                "status": "ok",
                "session": s,
                "code": "",
                "password": "",
                "err": "",
                "tg_name": ((me.first_name or "") + (" " + me.last_name if me.last_name else ""))[:60],
                "tg_uname": me.username or "",
            },
        )
        log.info("连号成功 %s @%s", uid, me.username)

    # ---------------------------------------------------------- 发注单
    async def send_bets(self, uid, targets, bets, round_key, dry=False):
        c = self.clients.get(uid)
        if not c or not c.is_connected():
            return [{"target": "-", "text": "-", "status": "fail", "err": "账号没连上"}]
        texts = [bet_text(b) for b in bets]
        out = []
        for t in targets:
            peer = norm_target(t.get("target"))
            if isinstance(peer, str) and peer.startswith("+"):
                for tx in texts:
                    out.append({"target": t.get("target"), "text": tx, "status": "fail",
                                "err": "私有邀请链接发不了，换成 @用户名 或群 ID"})
                continue
            for tx in texts:
                if dry:
                    out.append({"target": t.get("target"), "text": tx, "status": "dry", "err": ""})
                    continue
                try:
                    await c.send_message(peer, tx)
                    out.append({"target": t.get("target"), "text": tx, "status": "ok", "err": ""})
                except FloodWaitError as e:
                    out.append({"target": t.get("target"), "text": tx, "status": "fail",
                                "err": "发太快被限流 %d 秒" % e.seconds})
                    await asyncio.sleep(min(e.seconds, 25))
                except ValueError as e:
                    msg = "群找不到：确认这个号在群里，或者用户名写对了"
                    if "Cannot find" not in str(e):
                        msg = str(e)[:100]
                    out.append({"target": t.get("target"), "text": tx, "status": "fail", "err": msg})
                except Exception as e:
                    out.append({"target": t.get("target"), "text": tx, "status": "fail", "err": str(e)[:100]})
                await asyncio.sleep(0.6)
        if not dry:
            ts = time.strftime("%m-%d %H:%M:%S")
            for r in out:
                await self.pb.create(
                    "runlogs",
                    {"user": uid, "ts": ts, "round_key": round_key, "target": r["target"] or "",
                     "text": r["text"] or "", "status": r["status"], "err": r.get("err") or ""},
                )
        return out

    async def fire(self, uid, targets, bets, round_key, settings=None):
        async with self.lock(uid):
            log.info("出单 uid=%s round=%s", uid, round_key)
            res = await self.send_bets(uid, targets, bets, round_key, dry=False)
            if settings:
                await self.pb.patch("settings", settings["id"], {"last_round": round_key})
            return res

    # ---------------------------------------------------------- 状态广播
    async def sync_status(self):
        if not self.pb:
            return
        d = self.draw
        data = {
            "nbr": d.get("nbr", ""),
            "round": d.get("round", ""),
            "next_ts": int(d.get("next_ts") or 0),
            "last_nbr": str((d.get("last") or {}).get("nbr") or ""),
            "last_num": str((d.get("last") or {}).get("num") or ""),
            "last_combo": str((d.get("last") or {}).get("combination") or ""),
        }
        if not self.status_id:
            rows = await self.pb.list("status", per_page=1, sort="-created")
            if rows:
                self.status_id = rows[0]["id"]
        if self.status_id:
            await self.pb.patch("status", self.status_id, data)
        else:
            r = await self.pb.create("status", data)
            if r and r.get("id"):
                self.status_id = r["id"]

    # ---------------------------------------------------------- 主循环
    async def load_data(self):
        if not self.pb:
            return
        async with self.lock("data"):
            self.data["accounts"] = await self.pb.list("accounts")
            self.data["settings"] = await self.pb.list("settings")
            self.data["targets"] = await self.pb.list("targets")
            self.data["bets"] = await self.pb.list("bets")

    def mine(self, coll, uid):
        return [r for r in self.data[coll] if r.get("user") == uid]

    async def loop(self):
        last_draw = 0.0
        last_data = 0.0
        while True:
            try:
                now = time.time()
                if now - last_draw > 8 or not self.draw["next_ts"]:
                    await self._refresh_draw()
                    last_draw = now
                if self.remaining() < -5:
                    await self._refresh_draw()
                    last_draw = time.time()

                if now - self.last_status > 8:
                    await self.sync_status()
                    self.last_status = now

                if now - last_data > DATA_EVERY:
                    await self.load_data()
                    last_data = now

                # 连号动作
                for acc in self.data["accounts"]:
                    await self.handle_account(acc)

                # 手动试打 / 真打
                for s in self.data["settings"]:
                    if s.get("cmd") and s.get("cmd_state") == "pending":
                        uid = s["user"]
                        tgt = self.mine("targets", uid)
                        bts = self.mine("bets", uid)
                        dry = s["cmd"] != "run"
                        if not tgt or not bts:
                            await self.pb.patch("settings", s["id"], {"cmd_state": "done",
                                                                      "cmd_result": json.dumps(
                                                                          [{"target": "-", "text": "-", "status": "fail",
                                                                            "err": "先填注单和目标群"}], ensure_ascii=False)})
                            continue
                        res = await self.send_bets(uid, tgt, bts, "试打" if dry else "手动", dry=dry)
                        await self.pb.patch("settings", s["id"], {"cmd": "", "cmd_state": "done",
                                                                  "cmd_result": json.dumps(res, ensure_ascii=False)})
                        continue

                # 按期出单
                round_key = self.draw.get("round", "")
                for s in self.data["settings"]:
                    if not s.get("enabled"):
                        continue
                    uid = s["user"]
                    acc = next((a for a in self.data["accounts"] if a.get("user") == uid), None)
                    if not acc:
                        continue
                    if not self.is_online(uid):
                        await self.connect(acc)
                        if not self.is_online(uid):
                            continue
                    tgt = self.mine("targets", uid)
                    bts = self.mine("bets", uid)
                    if not tgt or not bts:
                        continue
                    if (s.get("mode") or "round") == "round":
                        lead = int(s.get("lead") or 40)
                        rem = self.remaining()
                        if 3 < rem <= lead and s.get("last_round") != round_key:
                            await self.fire(uid, tgt, bts, round_key, s)
                            s["last_round"] = round_key
                    else:
                        iv = max(30, int(s.get("interval") or 210))
                        if now - self.last_fire.get(uid, 0) >= iv:
                            self.last_fire[uid] = now
                            await self.fire(uid, tgt, bts, round_key, s)

                await asyncio.sleep(TICK)
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.warning("主循环异常: %s", e)
                await asyncio.sleep(3)

    async def start(self):
        if not self.pb:
            log.error("没有配置后台地址，引擎无法启动")
            return
        if not await self.pb.auth():
            log.error("后台账号登不上，等会儿重试")
        await self._refresh_draw()
        await self.load_data()
        await self.sync_status()
        # 恢复已登录的号
        for acc in self.data["accounts"]:
            if acc.get("status") == "ok" and acc.get("session"):
                await self.connect(acc)
        log.info("引擎启动，当前期号 %s，账号 %d 个", self.draw.get("nbr"), len(self.clients))
        await self.loop()


engine = Engine()
