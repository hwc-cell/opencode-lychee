import { createEffect, createMemo, on, untrack, type Accessor } from "solid-js"
import { useConfig } from "../config"
import { createAnimatable, tween } from "./animation"

/** A small entrance fade that leaves the panel readable and interactive on its first frame. */
export function useArrivalOpacity(visible: Accessor<boolean> = () => true) {
  const config = useConfig().data
  const shown = createMemo(visible)
  const enabled = () => config.animations !== false
  const motion = createAnimatable(
    { opacity: untrack(() => shown() && enabled() ? 0.82 : 1) },
    { enabled, transition: tween({ duration: 0.16 }) },
  )
  createEffect(
    on(shown, (value) => {
      if (!value || !enabled()) {
        motion.jump({ opacity: 1 })
        return
      }
      motion.jump({ opacity: 0.82 })
      motion.animate({ opacity: 1 })
    }),
  )
  return () => motion.value().opacity
}
