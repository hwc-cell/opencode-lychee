import { OpenCode, type OpenCodeClient, type SessionInfo } from "@opencode/client"
import { errorHintKind } from "@opencode/util/error-hint"
import { randomUUID } from "node:crypto"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { getUpdates, messageText, sendText, sendTyping, sendWeixinFile, type WeixinMessage } from "./client"
import { keepTyping } from "../activity"
import { sendChunked } from "../text"
import { conversationKey, messageKey, promptID } from "./keys"
import { acknowledgeMessages, discardQueuedMessages, hasSettledTask, queuedMessageID } from "./inbox"
import { messagePrompt } from "./media"
import { readState, rememberTask, updateState } from "./state"
import {
  currentDirectory,
  rememberSession,
  isHandoffSession,
  clearCurrentSession,
  switchProject,
  listProjects,
  listSessions,
  switchSession,
} from "./conversations"
import { handleChatCommand, type ChatCommandControls, type ChatSessionEntry } from "../commands"
import { consumeWeixinOffer, peekWeixinOffer, readOfferedFile } from "./offers"
import { generateStageSummary, readStageSummary } from "../summary"
import {
  deliverMessage,
  enqueue,
  cancelQueued,
  interruptAll,
  interruptCurrent,
  isQueued,
  isSessionRunning,
  queuedTasks,
  runningPromptID,
  cancelQueuedTask,
  type BotSdk,
  type BridgeModelInfo,
  type BridgeModelRef,
} from "../bot"
import { t } from "../i18n"
import { handlePermissionCommand, notifyPermissions } from "../permissions"
import { handleQuestionCommand, notifyQuestions } from "../questions"
import { formatReceipt } from "../receipt"
import { formatTasks, type TaskOutcome } from "../tasks"

export type BridgeOptions = {
  serverUrl: string
  headers?: HeadersInit
  dir: string
  log: (msg: string) => string | void
}

export const makeBotSdk = (client: OpenCodeClient): BotSdk => {
  return {
    v2: {
      model: {
        list: async (input) => ({ data: { data: (await client.model.list(input)).data } }),
      },
      session: {
        create: async (input, options) => ({
          data: {
            data: await client.session.create(
              {
                ...input,
                location: input?.location?.directory ? { directory: input.location.directory } : undefined,
              },
              { signal: options?.signal },
            ),
          },
        }),
        prompt: async (input, options) => ({
          data: {
            data: await client.session.prompt(
              {
                sessionID: input.sessionID,
                id: input.id,
                text: input.prompt?.text ?? "",
                files: input.prompt?.files,
                delivery: input.delivery,
              },
              { signal: options?.signal },
            ),
          },
        }),
        switchModel: (input, options) => client.session.switchModel(input, { signal: options?.signal }),
        wait: (input, options) => client.session.wait(input, { signal: options?.signal }),
        interrupt: (input, options) => client.session.interrupt(input, { signal: options?.signal }),
        messages: async (input, options) => {
          const response = await client.message.list(input, { signal: options?.signal ?? AbortSignal.timeout(5000) })
          return { data: { data: response.data, cursor: response.cursor } }
        },
      },
    },
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Session = { id: string; created: boolean }
type SessionFn = (key: string, model?: BridgeModelRef) => Promise<Session | undefined>

function handoffMatches(info: SessionInfo | undefined, id: string, directory: string) {
  return info?.id === id && info.location.directory === directory && !info.time.archived
}

function statusCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return
  const direct = (error as { status?: unknown }).status
  if (typeof direct === "number") return direct
  const cause = (error as { cause?: unknown }).cause
  if (!cause || typeof cause !== "object") return
  const status = (cause as { status?: unknown }).status
  return typeof status === "number" ? status : undefined
}

function health(status: NonNullable<ReturnType<typeof readState>["health"]>["status"], error?: string) {
  const now = new Date().toISOString()
  updateState((state) => {
    state.health = {
      ...state.health,
      status,
      pid: status === "stopped" || status === "expired" ? undefined : process.pid,
      updatedAt: now,
      startedAt: status === "starting" ? now : (state.health?.startedAt ?? now),
      lastError: error,
    }
  })
}

export async function runWeixinBridge(opts: BridgeOptions): Promise<void> {
  const state = readState()
  const cred = state.credential
  if (!cred) throw new Error("未登录: 请先运行 OpenCode-Lychee weixin login")
  const client = OpenCode.make({ baseUrl: opts.serverUrl, headers: opts.headers })
  const sdk = makeBotSdk(client)
  const pending = new Map<string, Promise<Session | undefined>>()
  const checked = new Set<string>()
  const generations = new Map<string, number>()
  const numberedSessions = new Map<string, { directory: string; ids: string[] }>()
  const directoryFor = (key: string) => currentDirectory(readState(), key, opts.dir)
  const invalidate = (key: string) => {
    const stored = readState().sessions?.[key]
    const waiting = queuedTasks(key)
      .filter((task) => !task.running)
      .map((task) => task.id)
    generations.set(key, (generations.get(key) ?? 0) + 1)
    pending.delete(key)
    if (stored) checked.delete(stored)
    cancelQueued(key)
    updateState((next) => {
      if (next.credential?.token !== cred.token) return
      discardQueuedMessages(next, cred.accountId, key, waiting)
    })
    return stored
  }
  const forgetSession = (key: string) => {
    const stored = invalidate(key)
    updateState((next) => {
      if (next.credential?.token !== cred.token) return
      clearCurrentSession(next, key, opts.dir)
    })
    return stored
  }
  const switchDirectory = async (key: string, raw: string) => {
    const generation = generations.get(key) ?? 0
    const input = raw.trim()
    const unquoted =
      input.length >= 2 &&
      ((input.startsWith('"') && input.endsWith('"')) || (input.startsWith("'") && input.endsWith("'")))
        ? input.slice(1, -1)
        : input
    const expanded =
      unquoted === "~" ? homedir() : unquoted.startsWith("~/") ? path.join(homedir(), unquoted.slice(2)) : unquoted
    const directory = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(directoryFor(key), expanded)
    const info = await stat(directory).catch(() => undefined)
    if ((generations.get(key) ?? 0) !== generation) return { ok: true, directory: directoryFor(key), changed: false }
    if (!info) return { ok: false, directory: directoryFor(key), error: t("cmdDirectoryNotFound") }
    if (!info.isDirectory()) return { ok: false, directory: directoryFor(key), error: t("cmdDirectoryNotDirectory") }
    if (directory === directoryFor(key)) return { ok: true, directory, changed: false }
    const previous = invalidate(key)
    updateState((next) => {
      if (next.credential?.token !== cred.token) return
      switchProject(next, key, opts.dir, directory)
    })
    if (previous)
      await interruptCurrent({
        sdk,
        sessionID: previous,
        reply: async () => {},
        log: (m) => opts.log(m),
        notify: false,
      })
    opts.log(`AI 工作目录已切换: ${directory}`)
    return { ok: true, directory, changed: true }
  }
  const session: SessionFn = (key, model) => {
    const active = pending.get(key)
    if (active) return active.then((value) => (value ? { ...value, created: false } : value))
    const task = (async () => {
      const generation = generations.get(key) ?? 0
      const stored = readState().sessions?.[key]
      if (stored && checked.has(stored)) return { id: stored, created: false }
      if (stored) {
        try {
          await sdk.v2.session.messages({ sessionID: stored, limit: 1, order: "desc" }, { throwOnError: true })
          if ((generations.get(key) ?? 0) !== generation) return undefined
          checked.add(stored)
          updateState((next) => {
            if (next.credential?.token !== cred.token) return
            rememberSession(next, key, opts.dir, stored)
          })
          return { id: stored, created: false }
        } catch (error) {
          if (statusCode(error) !== 404) throw error
        }
        if ((generations.get(key) ?? 0) !== generation) return undefined
        updateState((next) => {
          if (next.sessions?.[key] === stored) clearCurrentSession(next, key, opts.dir)
        })
        opts.log(`旧会话已失效, 正在为 ${key} 自动重建`)
      }
      const res = (await sdk.v2.session.create(
        { location: { directory: directoryFor(key) }, model },
        { throwOnError: true },
      )) as {
        data?: { data?: { id?: string } }
      }
      const id = res.data?.data?.id
      if (!id) return undefined
      if ((generations.get(key) ?? 0) !== generation) return undefined
      checked.add(id)
      updateState((next) => {
        if (next.credential?.token !== cred.token) return
        rememberSession(next, key, opts.dir, id)
      })
      return { id, created: true }
    })().catch((error) => {
      opts.log(`会话准备失败 (${key}): ${error instanceof Error ? error.message : error}`)
      return undefined
    })
    pending.set(key, task)
    const clear = () => {
      if (pending.get(key) === task) pending.delete(key)
    }
    void task.then(clear, clear)
    return task
  }
  let running = true
  const abort = new AbortController()
  const stop = () => {
    running = false
    abort.abort()
    void interruptAll(sdk)
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  health("starting")

  let cursor = state.cursor ?? ""
  let timeout = 45_000
  // getupdates may redeliver a message. The inbox tracks pending work and state.acknowledged tracks consumed messages.
  const inFlight = new Set<string>()
  const handlers = new Set<Promise<void>>()
  const schedule = (key: string, msg: WeixinMessage) => {
    if (inFlight.has(key)) return
    inFlight.add(key)
    const chat = conversationKey(cred.accountId, msg)
    const localSessions = () => listSessions(readState(), chat, opts.dir)
    const listedDirectory = directoryFor(chat)
    const task = handleMessage({
      opts,
      client,
      sdk,
      token: cred.token,
      baseUrl: cred.baseUrl,
      accountId: cred.accountId,
      ownerUserId: cred.userId,
      msg,
      session,
      forgetSession,
      currentDirectory: () => directoryFor(conversationKey(cred.accountId, msg)),
      switchDirectory: (raw) => switchDirectory(conversationKey(cred.accountId, msg), raw),
      projects: () => listProjects(readState(), conversationKey(cred.accountId, msg), opts.dir),
      sessions: async () => {
        const entries = await Promise.all(
          localSessions()
            .slice(0, 12)
            .map(async (row): Promise<ChatSessionEntry> => {
              const info = await client.session
                .get({ sessionID: row.id }, { signal: AbortSignal.timeout(3000) })
                .catch(() => undefined)
              if (!info) return { id: row.id, active: row.current, running: isSessionRunning(row.id) }
              return {
                id: row.id,
                active: row.current,
                title: info.title,
                updated: info.time?.updated,
                running: isSessionRunning(row.id) || (info.time?.busy ?? 0) > (info.time?.idle ?? 0),
              }
            }),
        )
        return entries.sort((a, b) => Number(b.active) - Number(a.active) || (b.updated ?? 0) - (a.updated ?? 0))
      },
      sessionNumbers: {
        save: (ids) => {
          if (directoryFor(chat) === listedDirectory) numberedSessions.set(chat, { directory: listedDirectory, ids })
        },
        get: (index) => {
          const list = numberedSessions.get(chat)
          return list?.directory === directoryFor(chat) ? list.ids[index] : undefined
        },
        has: (id) => localSessions().some((row) => row.id === id),
      },
      takeover: async (code) => {
        if (isQueued(chat) || pending.has(chat)) return t("takeoverBusy")
        const generation = generations.get(chat) ?? 0
        const offer = peekWeixinOffer("session", code, cred)
        if (!offer) return t("offerInvalid")
        let info: SessionInfo
        try {
          info = await client.session.get({ sessionID: offer.id }, { signal: AbortSignal.timeout(5000) })
        } catch (error) {
          return t(statusCode(error) === 404 ? "takeoverUnavailable" : "takeoverRetry")
        }
        if (!handoffMatches(info, offer.id, offer.directory)) return t("takeoverUnavailable")
        if ((generations.get(chat) ?? 0) !== generation || isQueued(chat) || pending.has(chat)) return t("takeoverBusy")
        if (readState().credential?.token !== cred.token) return t("offerInvalid")
        const redeemed = consumeWeixinOffer("session", code, cred)
        if (!redeemed || redeemed.id !== offer.id || redeemed.directory !== offer.directory) return t("offerInvalid")
        invalidate(chat)
        numberedSessions.delete(chat)
        updateState((next) => {
          if (next.credential?.token !== cred.token) return
          switchProject(next, chat, opts.dir, offer.directory)
          rememberSession(next, chat, opts.dir, info.id, true)
        })
        checked.add(info.id)
        return t("takeoverReady", {
          id: info.id,
          title: info.title?.slice(0, 80) ?? info.id,
          directory: info.location.directory,
        })
      },
      switchSession: async (id) => {
        const userKey = conversationKey(cred.accountId, msg)
        const state = readState()
        if (!listSessions(state, userKey, opts.dir).some((session) => session.id === id)) return false
        const generation = generations.get(userKey) ?? 0
        try {
          if (isHandoffSession(state, userKey, opts.dir, id)) {
            const info = await client.session.get({ sessionID: id }, { signal: AbortSignal.timeout(5000) })
            if (!handoffMatches(info, id, currentDirectory(state, userKey, opts.dir))) return false
          } else {
            await sdk.v2.session.messages({ sessionID: id, limit: 1, order: "desc" }, { throwOnError: true })
          }
        } catch {
          return false
        }
        if ((generations.get(userKey) ?? 0) !== generation) return false
        if (readState().sessions?.[userKey] === id) return true
        const previous = invalidate(userKey)
        updateState((next) => {
          if (next.credential?.token !== cred.token) return
          switchSession(next, userKey, opts.dir, id)
        })
        if (previous && previous !== id)
          await interruptCurrent({
            sdk,
            sessionID: previous,
            reply: async () => {},
            log: (m) => opts.log(m),
            notify: false,
          })
        return true
      },
    })
      .then(() => {
        updateState((next) => {
          if (next.credential?.token !== cred.token) return
          acknowledgeMessages(next, [key])
        })
      })
      .catch((error) => {
        opts.log(`消息处理失败, 已保留待重试 (${key}): ${error instanceof Error ? error.message : error}`)
      })
      .finally(() => {
        inFlight.delete(key)
        handlers.delete(task)
      })
    handlers.add(task)
  }

  // Older versions could leave a re-delivered task in the inbox after recording a terminal result.
  const settled = Object.entries(state.inbox ?? {})
    .filter(([, msg]) => hasSettledTask(state, cred.accountId, msg))
    .map(([key]) => key)
  const recovered = settled.length
    ? updateState((next) => {
        if (next.credential?.token !== cred.token) return
        acknowledgeMessages(next, settled)
      })
    : state
  for (const [key, msg] of Object.entries(recovered.inbox ?? {})) schedule(key, msg)
  opts.log(`微信 Bot 已启动 (${cred.accountId}), 等待消息… (Ctrl+C 停止)`)

  while (running) {
    if (readState().credential?.token !== cred.token) {
      opts.log("检测到登录凭证已更新, 当前桥即将退出并由后台服务重新加载")
      break
    }
    let resp
    try {
      resp = await getUpdates({
        token: cred.token,
        baseUrl: cred.baseUrl,
        cursor,
        timeoutMs: timeout,
        signal: abort.signal,
      })
    } catch (error) {
      if (!running) break
      if (readState().credential?.token !== cred.token) break
      const message = error instanceof Error ? error.message : String(error)
      health("offline", message)
      opts.log(`轮询失败: ${message} — 2s 后重试`)
      await sleep(2000)
      continue
    }
    if (readState().credential?.token !== cred.token) break
    if (resp.ret === -14) {
      updateState((next) => {
        next.cursor = ""
        next.contexts = {}
      })
      health("expired", "微信登录已失效(-14), 请重新扫码")
      opts.log("⚠️ 微信登录已失效(-14), 已停止轮询; 请运行 OpenCode-Lychee weixin login 重新扫码")
      break
    }
    if (resp.ret !== 0) {
      health("offline", `getupdates ret=${resp.ret}`)
      opts.log(`getupdates ret=${resp.ret}, 30s 后重试`)
      await sleep(30000)
      continue
    }
    health("online")
    if (resp.longpolling_timeout_ms) timeout = resp.longpolling_timeout_ms + 10_000
    const incoming = (resp.msgs ?? []).filter(
      (msg) => msg.message_type === 1 && Boolean(msg.from_user_id) && Boolean(msg.context_token),
    )
    const nextCursor = resp.get_updates_buf || cursor
    if (nextCursor !== cursor || incoming.length > 0) {
      updateState((next) => {
        if (next.credential?.token !== cred.token) return
        next.cursor = nextCursor
        next.inbox = next.inbox ?? {}
        next.contexts = next.contexts ?? {}
        const acknowledged = new Set(next.acknowledged)
        const now = new Date().toISOString()
        for (const msg of incoming) {
          const key = messageKey(cred.accountId, msg)
          if (acknowledged.has(key) || next.inbox[key] || hasSettledTask(next, cred.accountId, msg)) continue
          next.inbox[key] = msg
          next.contexts[conversationKey(cred.accountId, msg)] = msg.context_token!
        }
        if (incoming.length > 0 && next.health) {
          next.health.updatedAt = now
          next.health.lastInboundAt = now
        }
      })
      cursor = nextCursor
    }
    for (const msg of incoming) {
      const text = messageText(msg)
      if (text) opts.log(`📩 收到文字消息 (${text.length} 字)`)
    }
    // 只按持久化 inbox 的插入顺序调度，失败的旧消息不会被刚收到的新消息插队。
    for (const [key, msg] of Object.entries(readState().inbox ?? {})) schedule(key, msg)
  }
  await interruptAll(sdk)
  let drainTimer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.allSettled([...handlers]),
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(resolve, 10_000)
      }),
    ])
  } finally {
    clearTimeout(drainTimer)
  }
  process.off("SIGINT", stop)
  process.off("SIGTERM", stop)
  const last = readState().health
  if (last?.status !== "expired" && last?.pid === process.pid) health("stopped")
  opts.log("桥已停止")
}

async function handleMessage(args: {
  client: OpenCodeClient
  opts: BridgeOptions
  sdk: BotSdk
  token: string
  baseUrl: string
  accountId: string
  ownerUserId: string
  msg: WeixinMessage
  session: SessionFn
  forgetSession: (key: string) => string | undefined
  currentDirectory: () => string
  switchDirectory: (raw: string) => Promise<{ ok: boolean; directory: string; changed?: boolean; error?: string }>
  projects: () => Array<{ directory: string; active: boolean }>
  sessions: () => Promise<ChatSessionEntry[]>
  sessionNumbers: NonNullable<ChatCommandControls["sessionNumbers"]>
  switchSession: (id: string) => Promise<boolean>
  takeover: (code: string) => Promise<string>
}) {
  const { opts, sdk, token, baseUrl, accountId, ownerUserId, msg, session } = args
  const userKey = conversationKey(accountId, msg)
  const state = readState()
  const text = messageText(msg)
  const ownerPrivate = msg.from_user_id === ownerUserId && !msg.group_id
  const cancelWaiting = (id?: string) => {
    const waiting = queuedTasks(userKey)
      .filter((task) => !task.running && (!id || task.id === id))
      .map((task) => task.id)
    const cancelled = id ? cancelQueuedTask(userKey, id) : cancelQueued(userKey)
    if (cancelled)
      updateState((next) => {
        if (next.credential?.token !== token) return
        discardQueuedMessages(next, accountId, userKey, waiting)
      })
    return cancelled
  }

  // 入站 context_token 是当前对话的回复路由锚点; getconfig 只返回 typing_ticket, 不会刷新它。
  const ctxToken = msg.context_token!
  const reply = (replyText: string) =>
    sendChunked(replyText, async (chunk) => {
      const clientId = `lychee-weixin:${Date.now()}-${randomUUID()}`
      for (let i = 0; i < 2; i++) {
        try {
          await sendText({
            token,
            baseUrl,
            toUserId: msg.from_user_id!,
            contextToken: ctxToken,
            text: chunk,
            clientId,
          })
          try {
            updateState((next) => {
              if (next.health) {
                next.health.updatedAt = new Date().toISOString()
                next.health.lastOutboundAt = next.health.updatedAt
              }
            })
          } catch (error) {
            // 消息已经成功发出，健康状态落盘失败不能触发重发。
            opts.log(`发送成功但状态保存失败: ${error instanceof Error ? error.message : error}`)
          }
          return
        } catch (error) {
          opts.log(`发送失败(第${i + 1}次): ${error instanceof Error ? error.message : error}`)
          if (i === 1) throw error
          await sleep(500)
        }
      }
    })

  if (
    text &&
    (await handlePermissionCommand({
      client: args.client,
      sessionID: state.sessions?.[userKey],
      text,
      // A shared group session is not sufficient evidence of who requested a tool.
      owner: msg.from_user_id === ownerUserId && !msg.group_id,
      reply,
    }))
  )
    return

  if (
    text &&
    (await handleQuestionCommand({
      client: args.client,
      sessionID: state.sessions?.[userKey],
      text,
      owner: msg.from_user_id === ownerUserId && !msg.group_id,
      reply,
    }))
  )
    return

  const special = text?.trim().match(/^\/(takeover|file|summary)(?:\s+([\s\S]*))?$/i)
  if (special) {
    if (!ownerPrivate) {
      await reply(t("offerOwnerOnly"))
      return
    }
    const command = special[1].toLowerCase()
    const value = special[2]?.trim() ?? ""
    if (command === "takeover") {
      await reply(value ? await args.takeover(value) : t("takeoverUsage")).catch(() => opts.log("接力回执发送失败"))
      return
    }
    if (command === "file") {
      if (!value) {
        await reply(t("fileUsage"))
        return
      }
      const offer = consumeWeixinOffer("file", value, { accountId, userId: ownerUserId })
      if (!offer || readState().credential?.token !== token) {
        await reply(t("offerInvalid"))
        return
      }
      const bytes = await readOfferedFile(offer).catch(() => undefined)
      if (!bytes || readState().credential?.token !== token) {
        await reply(t("fileChanged")).catch(() => opts.log("微信附件错误通知发送失败"))
        return
      }
      try {
        await sendWeixinFile({ token, baseUrl, toUserId: ownerUserId, contextToken: ctxToken, name: offer.name, bytes })
      } catch {
        await reply(t("fileFailed")).catch(() => opts.log("微信附件错误通知发送失败"))
      }
      return
    }
    if (value !== "" && value.toLowerCase() !== "now") {
      await reply(t("summaryUsage"))
      return
    }
    const id = state.sessions?.[userKey]
    if (!id) {
      await reply(t("summaryNoSession"))
      return
    }
    try {
      const info = await args.client.session.get({ sessionID: id }, { signal: AbortSignal.timeout(5000) })
      if (
        isHandoffSession(state, userKey, opts.dir, id) &&
        !handoffMatches(info, id, currentDirectory(state, userKey, opts.dir))
      ) {
        await reply(t("handoffMoved"))
        return
      }
      const result = value ? (await generateStageSummary(args.client, info)).body : await readStageSummary(info)
      await reply(result || t("summaryMissing")).catch(() => opts.log("小结回复发送失败"))
    } catch {
      await reply(t("summaryFailed")).catch(() => opts.log("小结错误通知发送失败"))
    }
    return
  }

  // 用户的模型选择(微信里 /model 切换并持久化), 默认 muse 免费模型
  state.models = state.models ?? {}
  const [defaultProvider, defaultID] = (process.env.LYCHEE_MODEL ?? "opencode/muse-spark-1.3-contributor-free").split(
    "/",
  )
  const defaultModel = defaultID ? { id: defaultID, providerID: defaultProvider } : undefined
  const model = state.models[userKey] ?? state.model ?? defaultModel

  // 聊天指令优先处理; /help、/autostart 等不再创建无用 AI 会话。
  if (
    text &&
    (await handleChatCommand({
      channel: "weixin",
      text,
      fromUserId: msg.from_user_id!,
      ownerUserId,
      workDir: args.currentDirectory(),
      reply,
      log: (m) => opts.log(m),
      busyMode: async (next) => {
        if (next)
          updateState((current) => {
            if (current.credential?.token !== token) return
            current.busyModes = current.busyModes ?? {}
            current.busyModes[userKey] = next
          })
        return readState().busyModes?.[userKey] ?? "queue"
      },
      queue: { list: () => queuedTasks(userKey), cancel: (id) => cancelWaiting(id) },
      tasks: async (id) => {
        const sessionID = readState().sessions?.[userKey]
        const admitted = ownerPrivate && sessionID ? runningPromptID(sessionID) : undefined
        const active = admitted && queuedTasks(userKey).find(
          (task) => task.running && (!id || task.id === id) && admitted.startsWith(`msg_${task.id}`),
        )
        const waiting = active && sessionID
          ? await args.client.permission
              .list({ sessionID }, { signal: AbortSignal.timeout(2000) })
              .then((requests) => requests.some((request) => request.sessionID === sessionID))
              .catch(() => false)
          : false
        const current = readState()
        const permissionAttempt =
          waiting && active && sessionID && current.sessions?.[userKey] === sessionID && runningPromptID(sessionID) === admitted
            ? active.attemptID
            : undefined
        return formatTasks(
          queuedTasks(userKey).map((task) => ({
            id: task.id,
            attemptID: task.attemptID,
            status: task.running ? (permissionAttempt && task.attemptID === permissionAttempt ? "permission" : "running") : "queued",
          })),
          current.taskHistory?.[userKey] ?? [],
          id,
        )
      },
      models: {
        list: async () => {
          const res = (await sdk.v2.model.list(
            { location: { directory: args.currentDirectory() } },
            { throwOnError: true },
          )) as {
            data?: { data?: BridgeModelInfo[] }
          }
          return res.data?.data ?? []
        },
        switchModel: async (next) => {
          const ready = await session(userKey, next)
          if (!ready) return false
          try {
            const current = readState()
            if (isHandoffSession(current, userKey, opts.dir, ready.id)) {
              const info = await args.client.session.get({ sessionID: ready.id }, { signal: AbortSignal.timeout(5000) })
              if (!handoffMatches(info, ready.id, currentDirectory(current, userKey, opts.dir))) return false
            }
            await sdk.v2.session.switchModel({ sessionID: ready.id, model: next }, { throwOnError: true })
            updateState((current) => {
              if (current.credential?.token !== token) return
              current.models = current.models ?? {}
              current.models[userKey] = next
            })
            return true
          } catch (error) {
            opts.log(`/model 切换失败: ${error instanceof Error ? error.message : error}`)
            return false
          }
        },
      },
      controls: {
        newSession: async () => {
          if (!state.models?.[userKey] && !state.model) return false
          const stored = args.forgetSession(userKey)
          cancelQueued(userKey)
          if (stored) await interruptCurrent({ sdk, sessionID: stored, reply, log: (m) => opts.log(m), notify: false })
          return Boolean(await session(userKey, model))
        },
        clearSession: async () => {
          const stored = args.forgetSession(userKey)
          cancelQueued(userKey)
          if (!stored) return false
          await interruptCurrent({ sdk, sessionID: stored, reply, log: (m) => opts.log(m), notify: false })
          return true
        },
        stop: async () => {
          const current = readState().sessions?.[userKey]
          const cancelled = cancelWaiting()
          if (!current) return cancelled
          const stopped = await interruptCurrent({
            sdk,
            sessionID: current,
            reply,
            log: (m) => opts.log(m),
            notify: false,
          })
          return stopped || cancelled
        },
        status: async () => {
          const current = readState()
          const sessionID = current.sessions?.[userKey]
          const adopted = isHandoffSession(current, userKey, opts.dir, sessionID)
          const model =
            adopted && sessionID
              ? (
                  await args.client.session
                    .get({ sessionID }, { signal: AbortSignal.timeout(3000) })
                    .catch(() => undefined)
                )?.model
              : (current.models?.[userKey] ?? current.model)
          return {
            directory: args.currentDirectory(),
            model,
            sessionID,
            running: sessionID ? isSessionRunning(sessionID) : false,
          }
        },
        directory: async (next) =>
          next ? args.switchDirectory(next) : { ok: true, directory: args.currentDirectory() },
        projects: async () => args.projects(),
        sessions: args.sessions,
        sessionNumbers: args.sessionNumbers,
        switchSession: args.switchSession,
      },
    }))
  ) {
    return
  }

  const taskID = queuedMessageID(accountId, msg)
  const attemptID = randomUUID()
  let settled = false
  const record = (outcome: TaskOutcome) => {
    if (settled) return
    settled = true
    try {
      updateState((next) => {
        if (next.credential?.token !== token) return
        rememberTask(next, userKey, taskID, outcome, attemptID)
      })
    } catch {
      opts.log(`任务结果保存失败 (${taskID})`)
    }
  }

  // 未配置模型的用户: 引导配置(指令如 /model 已在上方放行)
  if (
    !state.models[userKey] &&
    !state.model &&
    !isHandoffSession(state, userKey, opts.dir, state.sessions?.[userKey])
  ) {
    record({ status: "failed", reason: "model" })
    await reply(t("needModelConfig"))
    return
  }

  const ready = await session(userKey, model)
  if (!ready) {
    record({ status: "failed", reason: "session" })
    await reply(t("noSession"))
    return
  }
  const sessionID = ready.id

  // Follow-ups queue by default; interrupt mode is an explicit per-chat choice.
  let queuedNotice = Promise.resolve()
  if (isQueued(userKey)) {
    if ((readState().busyModes?.[userKey] ?? "queue") === "interrupt")
      await interruptCurrent({ sdk, sessionID, reply, log: (m) => opts.log(m) })
    else
      queuedNotice = reply(t("busyQueued")).catch(() => {
        opts.log("排队通知发送失败，消息仍在队列中")
      })
  }

  // 同一用户串行处理: 新消息在旧任务结束后执行
  await enqueue(
    userKey,
    async (isCancelled) => {
      const cancelled = () => {
        if (!isCancelled()) return false
        record({ status: "cancelled" })
        return true
      }
      await queuedNotice
      if (readState().sessions?.[userKey] !== sessionID) {
        record({ status: "cancelled" })
        opts.log(`会话已切换, 跳过旧队列消息 (${sessionID})`)
        return
      }
      // Download attachments inside the conversation queue so a slower image cannot
      // be overtaken by a later text message, and /stop can cancel pending work.
      let prompt
      try {
        prompt = await messagePrompt(msg)
      } catch (error) {
        if (!cancelled()) {
          record({ status: "failed", reason: "media", hint: errorHintKind(error) })
          await reply(t("mediaFailed", { error: error instanceof Error ? error.message : String(error) }))
        }
        return
      }
      if (cancelled()) return
      if (!prompt.text && !prompt.files.length) {
        record({ status: "failed", reason: "unsupported" })
        await reply(t("unsupported"))
        return
      }
      if (ready.created) await reply(t("created"))
      if (cancelled()) return
      const current = readState()
      const adopted = isHandoffSession(current, userKey, opts.dir, sessionID)
      if (adopted) {
        const info = await args.client.session
          .get({ sessionID }, { signal: AbortSignal.timeout(5000) })
          .catch(() => undefined)
        if (cancelled()) return
        if (!handoffMatches(info, sessionID, currentDirectory(current, userKey, opts.dir))) {
          record({ status: "failed", reason: "target" })
          await reply(t(info ? "handoffMoved" : "handoffCheckFailed"))
          return
        }
      }
      const stopTyping = keepTyping((status, signal) =>
        sendTyping({ token, baseUrl, userId: msg.from_user_id!, contextToken: msg.context_token, status, signal }),
      )
      const announced = new Set<string>()
      const questions = new Set<string>()
      try {
        await deliverMessage({
          sdk,
          sessionID,
          text: prompt.text,
          files: prompt.files,
          promptID: promptID(accountId, msg),
          model: adopted ? undefined : model,
          cancelled,
          poll:
            msg.from_user_id === ownerUserId && !msg.group_id
              ? async () => {
                  await notifyPermissions({ client: args.client, sessionID, announced, reply })
                  await notifyQuestions({ client: args.client, sessionID, announced: questions, reply })
                }
              : undefined,
          reply,
          receipt: (receipt) => reply(`${formatReceipt(receipt)}\n${t("tasksRecall", { id: taskID })}`),
          onOutcome: record,
          log: (m) => opts.log(m),
        })
      } finally {
        await stopTyping()
      }
    },
    { id: taskID, attemptID, text: (text ?? t("queueAttachment")).replaceAll(/\s+/g, " ").slice(0, 80) },
  ).catch((error) => {
    record({ status: "failed", reason: "delivery", hint: errorHintKind(error) })
    throw error
  })
}
