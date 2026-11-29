import { ClientError } from "@opencode/client/promise"
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { useClient } from "../context/client"
import { useConfig } from "../config"
import { useTheme } from "../context/theme"
import { createAnimatable, tween } from "../ui/animation"
import { useArrivalOpacity } from "../ui/arrival"
import { SplitBorder } from "../ui/border"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"
import { isRecord } from "../util/record"
import { Spinner } from "./spinner"

type Progress = { label: string; numerator?: number; denominator?: number }

// The server answers 503 while it boots, so consecutive transient failures are retried for about 30 polls.
const retries = 30

export function MigrationOverlay(props: { interval?: number }) {
  const client = useClient()
  const toast = useToast()
  const theme = useTheme()
  const [progress, setProgress] = createSignal<Progress>()
  const opacity = useArrivalOpacity(() => progress() !== undefined)
  const fraction = createMemo(() => {
    const numerator = progress()?.numerator ?? NaN
    const denominator = progress()?.denominator ?? NaN
    if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return
    return Math.max(0, Math.min(1, numerator / denominator))
  })
  const abort = new AbortController()
  const interval = props.interval ?? 1_000

  onMount(async () => {
    await wait(interval, abort.signal)
    void (async () => {
      let failures = 0
      while (!abort.signal.aborted) {
        const status = await client.api.experimental.migration.v1.status({ signal: abort.signal }).catch((error) => {
          if (abort.signal.aborted || !transient(error) || ++failures > retries) throw error
          return undefined
        })
        if (status) {
          failures = 0
          setProgress(status.status === "running" ? status.progress : undefined)
          if (status.status === "completed") return
          if (status.status === "error") throw new Error(status.error)
        }
        await wait(interval, abort.signal)
      }
    })().catch((error) => {
      if (abort.signal.aborted) return
      setProgress(undefined)
      toast.show({
        variant: "error",
        title: "Data migration failed",
        message: errorMessage(error),
        duration: 10_000,
      })
    })
  })
  onCleanup(() => abort.abort())

  const count = (value: Progress) => {
    if (value.numerator === undefined) return ""
    if (value.denominator === undefined) return ` ${value.numerator}`
    return ` ${value.numerator}/${value.denominator}`
  }

  return (
    <Show when={progress()}>
      {(value) => (
        <box
          position="absolute"
          opacity={opacity()}
          zIndex={10_000}
          top={1}
          right={2}
          flexDirection="column"
          backgroundColor={theme.background.raised.high}
          border={["left"]}
          borderColor={theme.text.feedback.info.base}
          customBorderChars={SplitBorder.customBorderChars}
          paddingLeft={2}
          paddingRight={2}
          paddingTop={1}
          paddingBottom={1}
        >
          <Spinner color={theme.text.feedback.info.base}>
            {value().label}
            {count(value())}
          </Spinner>
          <Show when={fraction() !== undefined}>
            <MigrationProgress fraction={() => fraction() ?? 0} />
          </Show>
        </box>
      )}
    </Show>
  )
}

function MigrationProgress(props: { fraction: () => number }) {
  const theme = useTheme()
  const config = useConfig().data
  const width = 12
  const motion = createAnimatable(
    { value: props.fraction() },
    { enabled: () => config.animations !== false, transition: tween({ duration: 0.18 }) },
  )
  createEffect(() => motion.animate({ value: props.fraction() }))
  const filled = createMemo(() => Math.round(motion.value().value * width))
  return (
    <text id="migration.progress" wrapMode="none">
      <span style={{ fg: theme.text.feedback.info.base }}>{"━".repeat(filled())}</span>
      <span style={{ fg: theme.text.muted }}>{"─".repeat(width - filled())}</span>
    </text>
  )
}

function transient(error: unknown) {
  if (!(error instanceof ClientError)) return false
  if (error.reason === "Transport") return true
  return error.reason === "UnexpectedStatus" && isRecord(error.cause) && Number(error.cause.status) >= 500
}

function wait(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, delay)
    signal.addEventListener("abort", done, { once: true })
    function done() {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
  })
}
