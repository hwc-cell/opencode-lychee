import { Show } from "solid-js"
import { useConfig } from "../../config"
import { useTheme } from "../../context/theme"
import { SEED_WORK } from "../../ui/one-cell-motion"
import { OneCellSpinner } from "../one-cell-spinner"

export function VoiceStatus(props: { state?: string }) {
  const theme = useTheme()
  const config = useConfig().data

  return (
    <Show
      when={props.state === "recording"}
      fallback={
        <text fg={props.state === "error" ? theme.text.feedback.error.base : theme.text.muted} wrapMode="none">
          {props.state === "error" ? "🎤 语音权限异常" : "🎤 ctrl+r 语音"}
        </text>
      }
    >
      <box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
        <OneCellSpinner
          animation={SEED_WORK}
          animations={config.animations}
          color={theme.text.feedback.info.base}
          still="●"
        />
        <text fg={theme.text.action.primary.base} wrapMode="none" truncate flexShrink={1}>
          录音中 · ctrl+r 停止
        </text>
      </box>
    </Show>
  )
}
