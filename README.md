# y28

一个「Web 控制台 + 常驻引擎」结构的 Telegram 自动投注机器人。前端原生 JS 负责配置与展示，Python 常驻进程负责实际连号、定时与发送，两者通过 PocketBase 集合交换状态与指令。

> 本项目涉及自动化向 Telegram 群发送消息及投注行为，请仅用于自有账号的学习与测试，并自行确认符合平台条款与所在地法规。

## 架构

```
index.html / style.css / app.js   ← 浏览器控制台（5s 轮询 + 1s 倒计时）
            │  /api/collections/...
            ▼
        PocketBase               ← 数据库，同时也是控制总线
            ▲
            │  轮询 accounts / settings / status，写 runlogs / cmd_result
            ▼
  run.py → engine.py            ← asyncio 常驻引擎（推测使用 Telethon 登录 Telegram）
```

`run.py` 只做一件事：把当前目录加入 `sys.path`，然后 `asyncio.run(engine.engine.start())`。所有常驻循环、Telegram 交互、定时打单逻辑都在 `engine.py` 的 `engine` 对象里。因此从任意工作目录执行都能正确 import，但 `start()` 必须是协程且自带主循环。

## 运行

```bash
pip install -r requirements.txt
python run.py          # 常驻进程，建议交给 systemd / supervisor 托管
```

前端需能访问同源的 `/api/`：自行部署 PocketBase，并让 Web 服务把 `/api/` 反代过去（PocketBase 默认端口 8090）。具体部署方式未在仓库中给出，请按实际环境调整。

## 需要的集合（collections）

| 集合 | 关键字段 |
| --- | --- |
| `users` | PocketBase 内置 auth 集合，邮箱 + 密码登录 |
| `accounts` | `user`, `api_id`, `api_hash`, `phone`, `status`, `code`, `password`, `err`, `tg_name`, `tg_uname` |
| `settings` | `user`, `enabled`, `mode`, `lead`, `interval`, `cmd`, `cmd_state`, `cmd_result` |
| `bets` | `user`, `play`, `amount`, `template` |
| `targets` | `user`, `target` |
| `runlogs` | `ts`, `status`, `text`, `target`, `round_key`, `err` |
| `status` | `round`, `last_nbr`, `last_num`, `last_combo`, `next_ts` |

各集合需按 `user` 配置 PocketBase 的 API 规则，保证不同账号之间数据隔离（前端「管理」页目前只是占位说明）。

## 主要流程

**登录**：注册 `users` → `auth-with-password` 取 token 存 `localStorage.tk`；刷新页面用 `auth-refresh` 续验，失败则回登录页。

**连号状态机**（`accounts.status`）：

```
none → start（填 api_id / api_hash / 手机号）
     → code_sent（填 TG 官方号发来的 5 位验证码）
     → need_password（如开了两步验证）
     → ok
     ↘ error / logout
```

前端只负责写字段，真正的 Telegram 登录由引擎侧驱动；`start` 状态无输入框，靠 5 秒轮询等状态变化。

**指令通道**：前端把 `settings.cmd` 置为 `test` / `run`、`cmd_state` 置为 `pending`；引擎执行后写 `cmd_result`（JSON 数组）并把 `cmd_state` 改为 `done`；前端轮询到 `done` 就渲染结果并回写 `seen`。`test` 为试打（不真发），`run` 会真的往群里发一次。

**自动打单**：`enabled=true` 时，按 `mode` 二选一：
- `round`：每期提前 `lead` 秒（5–180）打，依赖 `status.next_ts` 与期号信息
- `interval`：每 `interval` 秒（30–3600）打一次

开启前会校验账号已 `ok`、目标群和注单都已保存。注单最多 8 条、目标群最多 10 个，保存方式为「先全删再全建」。

## 已修复 / 待改进

已随 `app.js` 修复：
- `refresh()` 误把 `changed` 当作 `renderAll(soft)` 的 soft 传入；现为 `renderAll(!changed)`，稳定轮询不再重绘注单输入区、不打断编辑焦点。
- `last_nbr` / `last_num` 字段名不一致导致「上期」不显示；现用 `last_nbr ?? last_num` 兼容取值。
- 倒计时环分母写死 210；现 interval 模式按配置的 `interval` 取分母，round 模式仍用单期时长 210。

仍待改进：
- `cmd_result` 的 `JSON.parse` 缺少局部保护；`bets` / `targets` 的全删全建不是事务，中途失败会丢数据。
- `run.py` 无日志落盘与优雅退出处理，建议由进程管理器托管并记录 stdout。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `run.py` | 引擎常驻入口 |
| `engine.py` | 核心逻辑（连号、定时、发单、写日志与状态） |
| `index.html` / `style.css` | 控制台页面与样式 |
| `app.js` | 全部前端逻辑：登录、连号、注单、群、设置、试打、日志 |
| `requirements.txt` | Python 依赖 |
