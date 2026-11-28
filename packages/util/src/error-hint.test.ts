import { expect, test } from "bun:test"
import { appendErrorHint, errorHintKind } from "./error-hint.js"

test("distinguishes provider quota, rate limits and context size", () => {
  expect(errorHintKind({ status: 429, message: "insufficient_quota" })).toBe("quota")
  expect(errorHintKind({ status: 429 })).toBe("rate")
  expect(errorHintKind({ status: 400, message: "context_length_exceeded" })).toBe("context")
  expect(errorHintKind({ type: "provider.no-route", message: "Select a different option" })).toBe("model")
})

test("finds actionable causes even when startup or transport wraps them", () => {
  const broken = new Error("Server process exited with code 1\nerror: Cannot find module 'react/jsx-dev-runtime'")
  expect(errorHintKind(broken)).toBe("sourceDependency")
  const nested = new Error("Could not reach server", {
    cause: Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }),
  })
  expect(errorHintKind(nested)).toBe("dns")
  expect(errorHintKind("Could not reach server at http://localhost:401")).toBe("network")
})

test("adds one localized line without echoing provider details or guessing unknown errors", () => {
  const error = { type: "provider.auth", message: "sensitive detail only visible to logs" }
  const zh = appendErrorHint("任务未完成", error, "zh-CN")
  expect(zh).toContain("\n提示：")
  expect(zh).not.toContain(error.message)
  expect(appendErrorHint(zh, error, "zh-CN")).toBe(zh)
  expect(appendErrorHint("Failed", error, "en")).toContain("\nTip: Credentials")
  expect(appendErrorHint("Unknown failure", { cause: "unclassified" })).toBe("Unknown failure")
  expect(errorHintKind({ name: "AbortError", message: "request timed out" })).toBeUndefined()
})
