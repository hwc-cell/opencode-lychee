import { isRecord } from "./record.js"

const advice = {
  auth: [
    "凭据可能无效或已过期，检查配置或重新连接。",
    "Credentials may be invalid or expired. Check them or reconnect.",
  ],
  permission: [
    "当前账号或进程没有所需权限，检查授权范围。",
    "Access was denied. Check the account or process permissions.",
  ],
  rate: ["请求过于频繁，等限流解除后再试。", "Too many requests. Wait for the rate limit to reset."],
  quota: ["额度可能用完了，查看用量或换个可用模型。", "Quota may be exhausted. Check usage or choose another model."],
  model: ["当前模型不可用，打开模型选择换一个试试。", "The model is unavailable. Select an available model."],
  context: ["上下文太长，先压缩会话或减少输入。", "The context is too long. Compact the session or shorten the input."],
  payload: ["请求内容太大，缩小附件或减少输入。", "The request is too large. Reduce attachments or shorten the input."],
  dns: ["域名解析失败，检查网络、DNS 和服务地址。", "DNS lookup failed. Check your network, DNS, and server URL."],
  refused: [
    "服务可能未启动或端口不对，检查地址和服务状态。",
    "The service may be stopped or on another port. Check its address and status.",
  ],
  network: [
    "可能是网络或代理中断，检查连接后再试。",
    "The network or proxy may have dropped. Check connectivity before retrying.",
  ],
  timeout: [
    "服务响应超时，检查连接或等服务恢复再试。",
    "The service timed out. Check connectivity or wait for it to recover.",
  ],
  upstream: [
    "服务端暂时异常，查看服务状态或稍后再试。",
    "The server is having trouble. Check its status or try again later.",
  ],
  config: [
    "配置文件可能有语法或字段错误，按报错位置修正。",
    "Check the reported line or field for a configuration error.",
  ],
  dependency: [
    "对应项目可能缺少依赖，按锁文件重新安装。",
    "A dependency may be missing. Reinstall the project's locked dependencies.",
  ],
  sourceDependency: [
    "源码依赖可能未装齐，在仓库根目录运行 bun install --frozen-lockfile。",
    "Source dependencies may be missing. Run bun install --frozen-lockfile at the repository root.",
  ],
  storage: ["磁盘空间不足，腾出空间后再试。", "Disk space ran out. Free some space before retrying."],
  port: [
    "端口被占用，改用空闲端口或关闭占用它的服务。",
    "The port is in use. Choose a free port or stop the service using it.",
  ],
  path: [
    "路径可能已移动或缺少程序，核对路径和安装位置。",
    "The path or executable may be missing. Check its location and installation.",
  ],
  version: [
    "服务地址或版本可能不对，检查地址并确认两端版本兼容。",
    "The server URL or version may be wrong. Check the URL and version compatibility.",
  ],
  startup: [
    "本地服务未正常启动，查看上方日志定位问题。",
    "The local service failed to start. Check the startup log above.",
  ],
} as const

export type ErrorHintKind = keyof typeof advice
export const errorHintKey = (kind: ErrorHintKind) => `ui.errorHint.${kind}` as const
// SAFETY: the dictionary contains one English line for every classifier result.
export const errorHintEnglish = Object.fromEntries(
  Object.entries(advice).map(([kind, [, english]]) => [`ui.errorHint.${kind}`, english]),
) as Record<ReturnType<typeof errorHintKey>, string>

const typed = {
  "provider.auth": "auth",
  "permission.rejected": "permission",
  "provider.rate-limit": "rate",
  "provider.quota": "quota",
  "provider.free-limit": "quota",
  "provider.go-limit": "quota",
  "provider.no-route": "model",
  "provider.timeout": "timeout",
  "provider.transport": "network",
  "provider.internal": "upstream",
  ProviderModelNotFoundError: "model",
  ConfigInvalidError: "config",
  ConfigJsonError: "config",
  ConfigFrontmatterError: "config",
} satisfies Record<string, ErrorHintKind>

const signals: Array<[RegExp, ErrorHintKind]> = [
  [
    /context[-_ ](?:length|overflow|window).{0,35}(?:exceed|full|too long)|maximum context length|context[-_]overflow|too many input tokens/i,
    "context",
  ],
  [
    /insufficient_quota|quota exceeded|out of credits|billing hard limit|usage limit reached|balance (?:is )?insufficient/i,
    "quota",
  ],
  [
    /invalid[_ -]api[_ -]key|(?:token|credentials?) (?:has |is )?expired|requires a password|rejected the password|authentication failed|\bunauthorized\b/i,
    "auth",
  ],
  [/\b(?:ENOSPC|SQLITE_FULL)\b|no space left on device/i, "storage"],
  [/\bEADDRINUSE\b|address already in use/i, "port"],
  [/\b(?:EACCES|EPERM)\b|permission denied|operation not permitted/i, "permission"],
  [/\b(?:ENOTFOUND|EAI_AGAIN)\b|could not resolve host|unable to resolve hostname/i, "dns"],
  [/\bECONNREFUSED\b|connection refused/i, "refused"],
  [/\b(?:ETIMEDOUT|TimeoutError)\b|timed out|request timeout/i, "timeout"],
  [
    /\b(?:ECONNRESET|ENETUNREACH|EHOSTUNREACH)\b|failed to fetch|socket hang up|could not reach server|network error/i,
    "network",
  ],
  [/too many requests|rate[_ -]limit(?:ed| exceeded)?/i, "rate"],
  [/payload too large|request entity too large/i, "payload"],
  [/model not found|no model selected|model is (?:not available|unavailable)/i, "model"],
  [/config(?:uration| file)?.{0,120}(?:not valid JSON|invalid|syntax error)|configuration is invalid/i, "config"],
  [/(?:cannot find module|module not found).{0,40}react\/jsx-dev-runtime/i, "sourceDependency"],
  [/\bERR_MODULE_NOT_FOUND\b|cannot find (?:module|package)/i, "dependency"],
  [/\bENOENT\b|no such file or directory|command not found/i, "path"],
  [/background server version does not match|did not provide a compatible V2 health response/i, "version"],
  [/server process exited|background server failed to start/i, "startup"],
]

/** Look only at bounded, user-relevant fields. Hints never echo provider content. */
export function errorHintKind(error: unknown): ErrorHintKind | undefined {
  const pending = [error]
  const seen = new Set<object>()
  const text: string[] = []
  let status: number | undefined
  let fallback: ErrorHintKind | undefined
  for (let index = 0; index < pending.length && index < 10; index++) {
    const item = pending[index]
    if (typeof item === "string") {
      text.push(item.slice(0, 3000))
      continue
    }
    if (!isRecord(item) || seen.has(item)) continue
    seen.add(item)
    for (const value of [item.type, item.code, item.name, item._tag, item.reason, item.message]) {
      if (typeof value !== "string") continue
      if (/^(?:AbortError|UICancelledError|MessageAbortedError|session\.interrupted)$/.test(value)) return
      if (Object.hasOwn(typed, value)) fallback ??= typed[value as keyof typeof typed]
      text.push(value.slice(0, 3000))
    }
    const code = item.status ?? item.statusCode
    if (typeof code === "number" && code >= 400 && code <= 599) status ??= code
    pending.push(item.cause, item.error, item.data, item.reason)
    if (isRecord(item.body)) pending.push(item.body)
  }
  const clues = text.join("\n")
  // Recognize provider details such as exhausted credit even when the HTTP status is 429.
  if (fallback && fallback !== "network" && fallback !== "upstream") return fallback
  const matched = signals.find(([pattern]) => pattern.test(clues))
  if (matched) return matched[1]
  status ??= Number(/\b(?:HTTP\s+|status(?: code)?[\s:=]+)([45]\d\d)\b/i.exec(clues)?.[1])
  if (status === 401) return "auth"
  if (status === 403) return "permission"
  if (status === 402) return "quota"
  if (status === 408 || status === 504) return "timeout"
  if (status === 413) return "payload"
  if (status === 429) return "rate"
  if (status >= 500 && status <= 599) return "upstream"
  return fallback
}

export function errorHintText(kind: ErrorHintKind, locale = "en") {
  return advice[kind][locale.toLowerCase().startsWith("zh") ? 0 : 1]
}

export function errorHint(error: unknown, locale?: string) {
  const kind = errorHintKind(error)
  return kind && errorHintText(kind, locale)
}

export function appendErrorHint(message: string, error: unknown, locale = "en") {
  if (!message.trim() || /(?:^|\n)(?:提示[：:]|Tip:)/i.test(message)) return message
  const hint = errorHint(error, locale)
  if (!hint) return message
  return `${message}\n${locale.toLowerCase().startsWith("zh") ? "提示：" : "Tip: "}${hint}`
}
