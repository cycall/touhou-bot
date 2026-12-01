# 东方角色机 · touhou-bot

一个跑在自己电脑上的 QQ 私聊角色扮演机器人。角色、说话方式、"她把你当成谁"，全部在网页后台里填，不写代码。

- 零 npm 依赖，只用 Node 自带能力（WebSocket / fetch / http）
- 接 [SnowLuma](https://github.com/) 提供的 OneBot 11 接口（HTTP 发消息、WebSocket 收事件），账号 token 自动发现
- 界面：本地网页后台，改一个字，右边实时显示"这一轮真正发给模型的 prompt"
- 视觉：图片先被描述成一句话再进上下文，带缓存、失败降级、防内网探测

## 特性

| | |
|---|---|
| 角色卡 | 人设、语气、禁忌、对他人的态度、示例对话、开场白，全部可编辑 |
| 人物档案 | 按 QQ 号设定"她把这个人当成谁"（称呼 / 身份 / 态度），覆盖角色默认 |
| 快捷切换 | `!1` `!2` 按编号切，或角色卡里自定义的快捷词 `!sy` |
| 试玩台 | 不经过 QQ，直接跟她说话，调人设不用拿自己账号试 |
| 实时预览 | 改人设时同步显示拼好的 system prompt |
| 打字节奏 | 模型算完先按住 1–2 秒再发（按字数加权）；等待期间你有新消息，这条自动作废 |
| 串行队列 | 同一用户的消息按顺序处理，连发三句只回一次，不会各回一遍 |
| 视觉 | 图片 → 一句话描述 → 进上下文；按内容缓存，失败保持 `[图片]` 不阻塞 |
| 主动搭话 | 时间窗 / 每日次数 / 冷却 / 未回复暂停（默认关闭） |
| 主动戳一戳 | 你安静太久、或她说过话你没回时，戳你一下（每天有上限） |
| 空间说说 | 每天让她自己在 QQ 空间发一条，可配图（默认关闭） |
| 持久化 | 角色、人物、历史存在本地 JSON，重启不丢 |

## 前置

- Node.js **22 或以上**
- 一个能跑 OneBot 11 的 QQ 网关。本项目按 [SnowLuma](https://github.com/) 的目录结构自动读取 `config/onebot_<QQ号>.json` 里的端口和 token；换别的网关也能用，改 `config.json` 里的 `snowluma.home` 或直接把 `wsUrl` / `httpUrl` 填进去即可
- 一个 OpenAI 兼容的模型服务（默认按 DeepSeek 配）
- 可选：OpenAI 兼容的视觉模型（qwen-vl / glm-4v / gpt-4o 都行）

## 快速开始

```bash
git clone https://github.com/<you>/touhou-bot.git
cd touhou-bot
cp config.example.json config.json     # Windows: copy config.example.json config.json
node src/index.mjs
```

打开 <http://127.0.0.1:3200>。

首次启动会生成一个示例角色（博丽灵梦）和一份 `data/db.json`。

### Windows 一键启动

- `run-bot.vbs`：无窗口，按顺序检查并拉起 QQ → SnowLuma → 机器人（已在跑的就跳过）。脚本里两个路径常量按你的安装位置改
- `start-all.cmd`：带窗口版本，能看到输出
- `stop-bot.cmd`：只停机器人，不动网关

## 配置

`config.json` 不入库（里面会有 API Key），参考 `config.example.json`。常用项：

| 键 | 说明 |
|---|---|
| `web.port` | 后台端口，默认 3200 |
| `snowluma.home` | 网关主目录，默认 `C:\SnowLuma` |
| `snowluma.uin` | 指定用哪个账号，留空则取找到的第一个 |
| `llm.baseUrl` / `llm.model` / `llm.apiKey` | 模型服务；也可以在后台设置页填 |
| `access.ownerQQ` | 主人 QQ，管理员指令鉴权和主动搭话都用它 |
| `access.allowPrivate` | 额外允许的 QQ 号；`replyToUnknown` 为 false 时其余一律不回 |
| `chat.replyDelay*` | 打字节奏，全填 0 就是立即发送 |
| `proactive.poke.*` | 主动戳一戳：`enabled` / `maxPerDay`（默认 3）/ `minGapMinutes` / `probability` |
| `qzone.*` | 空间说说：`enabled` / `perDay` / `windowStart`～`windowEnd` / `ugcRight`（1 所有人、4 好友、64 仅自己）/ `imageDir` |
| `vision.*` | 视觉模型；`provider` 为 `none` 时不识别图片 |

## 主动戳一戳 / 空间说说

两者都挂在主动搭话的调度器上，**总开关是 `proactive.enabled`**，另外角色卡里的「主动搭话」也要打开。

**戳一戳**：满足任一条件才可能戳——你安静超过 `minIdleMinutes`；或者她主动说过话、你超过 `minGapMinutes` 没回。每天最多 `maxPerDay` 次，两次间隔不小于 `minGapMinutes`。戳完会在历史里记一条 `[戳一戳]`。

**说说**：每天在时间窗里随机发一条，内容由角色自己写（1–2 句日常，不带私聊内容）。`imageDir` 指向一个图片文件夹就会随机配一张。发出去后会记录 tid 和正文，方便事后删除。

> 说说注意：`ugcRight` 默认 `1`（所有人可见）。想先观察就改成 `64`（仅自己可见），跑几天再放开发。

## 指令

| 指令 | 说明 |
|---|---|
| `!help` | 指令表 |
| `!role` | 角色列表（带编号和快捷词） |
| `!1` `!2` … | 按编号切换 |
| `!role <名字>` / `!<快捷词>` | 按名字或快捷词切换（快捷词在角色卡里设，如 `!lm`） |
| `!reset` | 清空对话记忆 |
| `!status` | 当前角色、连接状态、接管状态 |
| `!takeover on/off` | 主人专用：接管 / 放开（放开时只看不回） |

## 设计要点

- **接管开关**：默认「观察」模式，只看不回。同一台机器上如果还有别的程序在回同一个号，先把这边切回观察，避免两边各回一句
- **消息归一**：OneBot 的消息段被翻成"人话"（`[图片]` `[表情：微笑]` `[语音]`），不猜内容；未知类型保留原始 ID
- **队列**：每用户一个世代计数 + AbortController，用户发新消息或重置时，旧回复即使算完了也禁止发出
- **视觉**：先看图片段自带的文字摘要，只有摘要没用（QQ 经常填"图片"两个字）才真的调模型；下载做 SSRF 校验、大小和超时限制
- **压缩**：上下文按"最近 15 轮 + 24000 字符"裁剪，优先保住最新一轮

## 目录

```
src/
  index.mjs              装配 + 私聊处理
  config.mjs             配置读写（原子写）
  store.mjs              角色 / 人物 / 会话存储
  seed.mjs               首次启动的示例角色
  transport/
    snowluma.mjs         账号发现（只读网关配置）
    onebot.mjs           OneBot WS 收事件 + HTTP 发消息
  message/
    normalize.mjs        消息段 → 人话
    commands.mjs         私聊指令
  chat/
    queue.mjs            每用户串行队列
    history.mjs          历史裁剪
    prompt.mjs           system prompt 构造
    pacing.mjs           回复节奏
    text.mjs             长回复切条
  vision/index.mjs       图片描述 + 缓存 + SSRF 防护
  llm/index.mjs          mock / OpenAI 兼容
  proactive/scheduler.mjs 主动搭话
  web/server.mjs         REST + SSE
public/index.html        后台单页
test/                    自测
```

## 自测

```bash
node --test test/smoke.test.mjs        # 纯函数
node --test test/integration.test.mjs  # 假 OneBot 端到端（不需要网关）
```

## 常见问题

**她不理我**
1. 后台右上角显示「断开」→ 网关（SnowLuma）没启动，或没登录 QQ
2. 显示「观察中」→ 只观察不回复，点一下切「接管中」
3. 你的 QQ 号不在白名单 → 设置页填 `ownerQQ`，或把 `replyToUnknown` 打开

**图片看不出来**
1. 设置页的视觉区块，`provider` / `API 地址` / `模型名` 三项必须都填，缺一项就不会启用
2. QQ 经常把图片段的 `summary` 填成「图片」两个字，程序已按废话处理；如果你看到 `[图片]` 原样进上下文，说明视觉调用失败了，看运行日志里的 `[vision] 识别失败（域名）：原因`
3. 图床链接有时效，过期会 403

**回复太快/太慢**
设置页「回复节奏」：`最短/最长等待` 是基础停顿，`每字加时` 让长回答显得在打字，`上限` 兜底。全填 0 恢复立即发送。

**`git push` 连不上 GitHub，但浏览器能打开**
先看 hosts 里有没有把 github 域名指到 `127.0.0.1` 的条目（`C:\Windows\System32\drivers\etc\hosts`）——某些加速器（如 Steam++ / Watt Toolkit 的「GitHub 加速」）会这么干，并由它在本地 443 端口做中转。
症状是：浏览器正常（走了安全 DNS），命令行解析到 127.0.0.1；`github.com` 可能还能通，但 `api.github.com` 的 TLS 握手失败。
判断方法：

```bash
curl -sI https://github.com                                   # 通不通
curl -sI --resolve api.github.com:443:140.82.112.6 https://api.github.com   # 换真实 IP 再试
```

第二条通、第一条不通，就是 DNS 被改写了。处理：关掉加速器的 GitHub 加速，或临时注释 hosts 里的相关行（记得备份）。

## 声明

同人创作，仅供学习和个人娱乐，与官方及版权方无关联。角色与作品权利归各自版权方所有。
使用非官方协议接入 QQ 存在被平台风控的风险，请用自己承担得起的小号。
