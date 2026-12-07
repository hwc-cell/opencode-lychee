import type { WeixinMessage } from "./client"
import { rememberTask, type WeixinState } from "./state"
import { conversationKey, promptID } from "./keys"

const ACKNOWLEDGED_LIMIT = 2000

export function queuedMessageID(accountId: string, message: WeixinMessage) {
  return promptID(accountId, message).slice(4, 16)
}

export function hasSettledTask(state: WeixinState, accountId: string, message: WeixinMessage) {
  const history = state.taskHistory?.[conversationKey(accountId, message)]
  if (!history?.length) return false
  const id = queuedMessageID(accountId, message)
  return history.some((task) => task.id === id && (task.status === "completed" || task.status === "cancelled"))
}

export function acknowledgeMessages(state: WeixinState, keys: string[]) {
  if (!keys.length) return
  const acknowledged = new Set(state.acknowledged)
  for (const key of keys) {
    if (state.inbox) delete state.inbox[key]
    acknowledged.add(key)
  }
  state.acknowledged = [...acknowledged].slice(-ACKNOWLEDGED_LIMIT)
  if (state.inbox && !Object.keys(state.inbox).length) delete state.inbox
}

/** Acknowledged cancellation must survive a bridge restart. */
export function discardQueuedMessages(state: WeixinState, accountId: string, key: string, ids: string[]) {
  if (!ids.length) return
  for (const id of ids) rememberTask(state, key, id, { status: "cancelled" })
  if (!state.inbox) return
  const cancelled = new Set(ids)
  const keys = Object.entries(state.inbox)
    .filter(([, message]) => conversationKey(accountId, message) === key && cancelled.has(queuedMessageID(accountId, message)))
    .map(([id]) => id)
  acknowledgeMessages(state, keys)
}
