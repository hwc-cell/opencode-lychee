import { errorHintText, type ErrorHintKind } from "@opencode/util/error-hint"
import { bridgeLang, t } from "./i18n"
import { formatReceipt, type TaskReceipt } from "./receipt"

export type TaskOutcome =
  | { status: "completed"; receipt?: TaskReceipt }
  | { status: "cancelled" | "timedOut" }
  | {
      status: "failed"
      reason: "model" | "session" | "media" | "unsupported" | "target" | "startNotice" | "execution" | "noReply" | "delivery"
      hint?: ErrorHintKind
    }

export type TaskRecord = TaskOutcome & { id: string; finishedAt: number }
export type ActiveTask = { id: string; status: "queued" | "running" | "permission" }

export const TASK_HISTORY_LIMIT = 10

export function formatTasks(active: ActiveTask[], history: TaskRecord[], id?: string) {
  const date = new Intl.DateTimeFormat(bridgeLang(), {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
  const formatRow = (task: TaskRecord | ActiveTask) => {
    const when = "finishedAt" in task ? ` · ${date.format(task.finishedAt)}` : ""
    const row = `${task.id} · ${t(`tasks.status.${task.status}`)}${when}`
    if (task.status === "timedOut") return `${row}\n  ${t("tasks.timeoutHint")}`
    if (task.status === "permission") return `${row}\n  ${t("tasks.permissionHint")}`
    if (task.status !== "failed") return row

    const reason = t(`tasks.reason.${task.reason}`)
    const detail = task.hint ? `${reason} ${errorHintText(task.hint, bridgeLang())}` : reason
    return `${row}\n  ${detail}`
  }

  if (id) {
    const task = history.find((entry) => entry.id === id) ?? active.find((entry) => entry.id === id)
    if (!task) return t("tasksNotFound")
    if (task.status !== "completed") return formatRow(task)
    return `${formatRow(task)}\n\n${task.receipt ? formatReceipt(task.receipt) : t("tasksReceiptUnavailable")}`
  }

  const settled = new Set(history.map((task) => task.id))
  const tasks = [...active.filter((task) => !settled.has(task.id)), ...history].slice(0, TASK_HISTORY_LIMIT)
  return tasks.length ? t("tasksList", { tasks: tasks.map(formatRow).join("\n") }) : t("tasksEmpty")
}
