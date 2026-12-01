import { Show } from "solid-js"
import { useConfig } from "../../config"
import { useTheme } from "../../context/theme"
import { BLOCK_SOFT_SLIDE, SEED_WORK } from "../../ui/one-cell-motion"
import { OneCellSpinner } from "../one-cell-spinner"

export function VoiceStatus(props: { state?: string }) {
  const theme = useTheme()
  const config = useConfig().data
  const recording = () => props.state === "recording"

  return (
    <Show
      when={recording() || props.state === "transcribing"}
      fallback={
        <text fg={props.state === "error" ? theme.text.feedback.error.base : theme.text.muted} wrapMode="none">
          {props.state === "error" ? "🎤 语音异常" : "🎤 ctrl+r 语音"}
        </text>
      }
    >
      <box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
        <OneCellSpinner
          animation={recording() ? SEED_WORK : BLOCK_SOFT_SLIDE}
          animations={config.animations}
          color={theme.text.feedback.info.base}
          still={recording() ? "●" : "⋯"}
        />
        <text fg={theme.text.action.primary.base} wrapMode="none" truncate flexShrink={1}>
          {recording() ? "录音中 · ctrl+r 停止" : "转写中…"}
        </text>
      </box>
    </Show>
  )
}
