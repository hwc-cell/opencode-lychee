# @opencode/bridge — 聊天软件桥核心

当前实现微信 iLink 聊天桥；共享核心可供后续平台适配器复用。新增平台须核对其官方文档并验证收发能力。
**聊天指令与通知是通道无关的核心能力**, 适配器接入时自动获得:

| 指令                               | 作用                                                               |
| ---------------------------------- | ------------------------------------------------------------------ |
| `/model`                           | 查看可用模型；`/model <名称> [强度]` 切换模型与思考强度            |
| `/new`                             | 停止并丢弃当前映射，立即创建新会话                                 |
| `/clear`                           | 清除当前会话映射，下条消息自动创建                                 |
| `/stop`                            | 停止当前任务，并取消尚未处理的消息                                 |
| `/busy`                            | 查看连续消息策略；`/busy queue` 排队，`/busy interrupt` 打断       |
| `/permissions`                     | 查看本会话待确认的工具权限（仅扫码账号私聊）                       |
| `/approve <编号>` / `/deny <编号>` | 仅允许本次工具操作或拒绝（仅扫码账号私聊）                         |
| `/status`                          | 查看当前模型、工作目录与会话状态                                   |
| `/where`                           | 查看工作目录；`/where <目录>` 切换本聊天项目并保留历史（仅 owner） |
| `/projects [编号]`                 | 查看或切换本聊天的项目目录，恢复该项目上次会话（切换仅 owner）     |
| `/sessions [数字或完整编号]`       | 查看会话标题、时间和状态，或切换本聊天当前项目的会话 |
| `/queue [cancel 编号]`             | 查看任务，或单独取消尚未开始的消息                                 |
| `/tasks`                           | 查看当前聊天最近 10 条任务的状态和失败提示                         |
| `/tasks <任务编号>`                | 回查当前聊天这项任务的详情和已保存回执                             |
| `/questions`                       | 查看 AI 追问（仅扫码账号私聊）                                     |
| `/answer <编号> <答案>`            | 回答 AI 追问；多选用 `1,3`，多题用 JSON 答案数组                   |
| `/reject-question <编号>`          | 拒绝回答追问（仅扫码账号私聊）                                     |
| `/autostart`                       | 开启后台常驻 (macOS launchd: 开机自启 + 崩溃重启, 仅 owner)        |
| `/autostop`                        | 关闭后台常驻 (仅 owner)                                            |
| `/help`                            | 查看可用指令 (`/halp` 仍兼容)                                      |

| 运行状态                  | 通知                                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 开始处理                  | `🧠 收到,正在处理…`                                                                                                  |
| 模型输出                  | **实时转发**: 每 2s 把模型新生成的文本增量发给用户(默认攒够 80 字再发, 避免消息轰炸; `LYCHEE_STREAM_MIN_CHARS` 可调) |
| 等待连接中断              | 自动退避重连并继续等待同一轮任务，不重新提交用户消息                                                                 |
| 模型总等待超时            | 停止本轮、补发已生成的文本并明确提示；为避免重复工具操作，不自动重投整轮消息                                         |
| 运行中提醒(默认每 5 分钟) | `⏱️ 依然在工作,已工作X分钟(正在运行:工具)`(`LYCHEE_WORK_REMINDER_MS` 可调)                                           |
| 当前任务期间收到新消息    | 默认排队并告知；切换 `/busy interrupt` 后才打断当前任务                                                              |

## 连接自检

运行 `OpenCode-Lychee weixin doctor`，检查本地登录状态、工作目录、启动器、后台桥、最近轮询状态、AI 服务认证和默认模型可用性。只检查已运行的服务，不启动后台服务或向微信发送消息；可以用 `--server <地址>` 检查指定的 OpenCode 服务。

微信凭据的存在不代表登录仍有效；微信在线状态依据桥进程和最近两分钟的轮询记录。AI 服务暂时不可用时，命令会给出修复入口。

## 连续消息与权限确认

- 处理消息期间每 5 秒续一次“正在输入”，完成、出错或停止后取消续期并清除状态；提示请求总超时 1.5 秒，网络异常不会拖住消息队列。
- 所有回复（含模型列表、帮助、工具权限通知）统一按微信 2000 字符预算分段，段号也计入预算；保留段落和 emoji，不丢字。发送失败只重试当前分段。
- 默认连续消息逐条排队；`/busy interrupt` 恢复收到新消息时打断的行为，`/busy queue` 切回排队。策略按对话保存，重启仍保留。
- `/stop` 同时停止当前任务和取消尚未递交的排队消息；会话内容继续保留，下一条新消息仍可正常处理。
- 工具等待权限确认时，扫码账号在私聊中会收到操作、对象和完整请求编号。使用 `/approve <编号>` 仅允许本次；`/deny <编号>` 拒绝。过期或其他会话的请求不能批准。
- 群聊和其他联系人不支持从微信批准权限或回答追问，请在 OpenCode 中处理。扫码账号私聊会自动收到当前会话的 question 工具表单通知；`/answer` 提交前再次校验当前会话与待回答状态，OAuth 或其他表单不会被该指令提交。
- `/queue` 的编号由入站消息稳定派生；单条取消同步删除对应持久化 inbox 记录，避免重启复活。当前活动任务不能单条取消，请用 `/stop`。
- `/tasks` 在本地按聊天保存最近 10 条已结束任务。用 `/tasks <任务编号>` 可回查耗时、测试、提交与推送状态和费用。权限待确认状态仅在扫码账号私聊中显示。
- 项目目录和历史会话按聊天隔离；`/where` 仅停止本聊天的旧任务、取消本聊天的待处理消息，保留可恢复的历史。其他聊天及全局默认目录不变；旧配置会在使用时兼容迁移。
- 成功回复后通过 `receipt` 回调发送任务回执。文件、检查和 Git 状态只使用本轮边界内实际工具元数据；不执行额外 Git 命令或模型请求。复杂 shell 脚本、后台任务、dry-run 和没有明确退出码的操作保持“未确认”。回执发送失败不会重投模型。
- 回复只读取本条用户消息之后、下条用户消息之前的 AI 内容，汇总多个模型步骤。内容被重写时，会明确发送完整修订版。

## 微信媒体消息

- 电脑 TUI 的 `/weixin-handoff` 和 `/weixin-file` 为本地扫码账号创建 5 分钟有效的一次性领取码，微信私聊分别用 `/takeover <码>` 和 `/file <码>` 领取。外发文件经本地选定并确认，最多 10 MB，内容改变后需要重选。上传使用[腾讯 iLink 公开协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md#cdn-media-flow)。
- 微信私聊用 `/summary now` 生成会话阶段小结，`/summary` 读取已生成的 Markdown。电脑 TUI 可用 `/summary-now` 生成同一会话的小结文件。

- 支持文字、语音转写、图片、文件和视频 item；带转写的语音优先使用文字，未带转写时把原始音频作为附件交给模型。
- CDN 地址只允许微信与 `qpic.cn` 域名，重定向也会重新校验，避免把消息字段变成任意 URL 请求入口。
- 兼容 iLink 的 `base64(raw 16 bytes)`、`base64(hex string)` 和 32 位 hex 三种 AES Key 表示；媒体使用 AES-128-ECB 在内存中解密，不写临时文件。
- 单附件默认最多 10MB、单条消息总计 20MB；设置 `LYCHEE_MEDIA_MAX_BYTES`、`LYCHEE_MEDIA_TOTAL_MAX_BYTES`（字节）可调整。最终能否理解某种音视频格式仍取决于所选模型。

## 新平台接入三步

1. **接消息**: 平台 webhook / 长轮询 → 解析出 `{ fromUserId, text }`。
2. **先跑指令核心, 再交给 AI**:

```ts
import { handleChatCommand } from "@opencode/bridge"

const consumed = await handleChatCommand({
  channel: "slack", // 你的通道名, 决定 launchd 标签 com.lychee.slack
  text,
  fromUserId,
  ownerUserId, // 谁可以 /autostart (通常是平台登录账号)
  workDir,
  reply: (text) => sendToSlack(text), // 回消息给用户
  log: console.log,
})
if (consumed) return // 已被指令消费

// 否则交给 AI 核心: 安全重连 / 分块回复
await enqueue(userKey, () => deliverMessage({ sdk, sessionID, text, files, reply, log }))
```

3. **(macOS) 常驻自动获得**: `/autostart` 的 launchd 安装按通道参数化,
   自动生成 `~/Library/LaunchAgents/com.lychee.<channel>.plist`。

> Linux: launchd 不可用，`/autostart` 会提示仅支持 macOS；后续可按通道
> 增加 systemd unit 生成器, 接口不变。

## 设计点

- 输入状态的持续刷新、短超时与取消清理参考 [Hermes 官方平台基类](https://github.com/NousResearch/hermes-agent/blob/main/gateway/platforms/base.py) 的 `_keep_typing` / `_stop_typing_refresh`；复用现有微信接口，不新增平台协议。
- `handleChatCommand` 返回 `true` 表示指令已消费, 适配器不要再把该文本发给 AI。
- owner 检查在核心内完成, 非 owner 收到 🔒 提示并记录日志。
- `deliverMessage` 使用 Server v2 API(`/api/session/{id}/prompt|wait|interrupt|message`):
  - prompt 首次生成 `msg_` 前缀 id；递交失败后的重试始终复用同一 id，由服务端精确去重；
  - `wait` 连接中断会指数退避重连，继续等待同一轮任务；
  - 看门狗 `LYCHEE_MODEL_TIMEOUT_MS`(默认 10 分钟)超时 → interrupt → 提示用户，不重投整轮消息；
  - 运行中每 2s 刷新"当前运行"文本/工具名, 供打断通知使用;
  - 同一 `userKey` 通过 `enqueue` 串行；`cancelQueued` 会取消尚未执行的任务，活动任务通过 interrupt 停止。
- 平台适配器应尽量从平台消息 ID 派生稳定的 `promptID`，使进程重启或消息重投后仍能安全去重。
- 微信长轮询与 AI 回复异步调度，长回答期间仍能接收新消息、处理控制命令和权限确认；失效会话会自动重建。
- 微信适配器把游标与未完成入站消息一起持久化；进程异常退出后会继续处理，不会因游标前移静默丢消息。
- 微信私聊按账号与联系人隔离；群聊还会纳入群标识，避免不同群共享 AI 会话上下文。
- **语言**: 所有文案按 `OPENCODE_LANG`(默认 zh; 带 `en` 前缀切英文)输出, 见 `i18n.ts`。
