import { createMemo, Show } from "solid-js"
import { Card } from "@opencode/ui/card"
import { Icon } from "@opencode/ui/icon"
import { useI18n } from "@opencode/ui/context/i18n"
import { errorHintKey, errorHintKind, type ErrorHintKind } from "@opencode/util/error-hint"
import { LinkedText } from "./linked-text"

export function SessionErrorMessage(props: { message: string; links?: boolean }) {
  const content = createMemo(() => {
    // Only a colon before the first URL ends a title, so a scheme or port never splits a URL.
    const url = props.message.search(/https?:\/\//)
    const separator = props.message.slice(0, url === -1 ? undefined : url).indexOf(":")

    if (separator === -1) return { detail: props.message }

    return {
      title: props.message.slice(0, separator + 1),
      detail: props.message.slice(separator + 1),
    }
  })

  return (
    <>
      <Show when={content().title}>{(title) => <strong class="font-[530]">{title()}</strong>}</Show>
      <Show when={props.links} fallback={content().detail}>
        <LinkedText text={content().detail} />
      </Show>
    </>
  )
}

export function SessionError(props: { message: string; hint?: ErrorHintKind }) {
  const i18n = useI18n()
  const hint = () => props.hint ?? errorHintKind(props.message)

  return (
    <Card variant="error" class="error-card" data-kind="session-error-card">
      <div class="flex w-full min-w-0 items-start gap-2">
        <Icon name="outline-hexagonal-warning" class="shrink-0 text-v2-state-fg-danger" />
        <div class="min-w-0">
          <SessionErrorMessage message={props.message} links />
          <Show when={hint()}>
            {(kind) => (
              <div class="mt-1 text-[13px] leading-text-compact text-text-weak">{i18n.t(errorHintKey(kind()))}</div>
            )}
          </Show>
        </div>
      </div>
    </Card>
  )
}
