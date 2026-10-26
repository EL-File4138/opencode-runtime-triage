import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { RuntimeSessions } from "../src/sessions.js"
import type { ModelRef } from "../src/model.js"

test("session overrides restore the original selection across layers and agent changes", async () => {
  const original = { providerID: "a", id: "original", variant: "high" }
  const first = { providerID: "b", id: "first" }
  const second = { providerID: "c", id: "second" }
  const session: { agent: string; model?: ModelRef; location: { directory: string } } = {
    agent: "build", model: original, location: { directory: "/test" },
  }
  let fail = false
  const ctx = {
    location: session.location,
    session: {
      get: async () => structuredClone(session),
      switchModel: async ({ model }: { model: ModelRef }) => {
        if (fail) { fail = false; throw new Error("switch failed") }
        session.model = { ...model, variant: model.variant ?? "default" }
      },
    },
    model: { default: async () => ({ data: original }) },
  }
  const runtime = new RuntimeSessions(ctx as unknown as Plugin.Context)
  await runtime.sync(new Map([["build", first]]), "ses_test")
  await runtime.sync(new Map([["build", second]]))
  expect(session.model).toEqual({ ...second, variant: "default" })
  await runtime.sync(new Map([["build", first]]))
  expect(session.model).toEqual({ ...first, variant: "default" })
  session.agent = "plan"
  await runtime.sync(new Map([["build", first]]), "ses_test")
  expect(session.model).toEqual(original)
  session.agent = "build"
  fail = true
  await expect(runtime.sync(new Map([["build", first]]), "ses_test")).rejects.toThrow("switch failed")
  await runtime.sync(new Map())
  expect(session.model).toEqual(original)
  delete session.model
  await runtime.sync(new Map([["build", first]]), "ses_test")
  await runtime.sync(new Map())
  expect(session.model as ModelRef | undefined).toEqual(original)
  session.location = { directory: "/other" }
  await expect(runtime.check("ses_test")).rejects.toThrow("another location")
})

test("manual model selections are preserved until a runtime command forces an override", async () => {
  const runtime = { providerID: "runtime", id: "model" }
  const manual = { providerID: "manual", id: "model" }
  const session: { agent: string; model?: ModelRef; location: { directory: string } } = {
    agent: "build", model: { providerID: "original", id: "model" }, location: { directory: "/test" },
  }
  const ctx = {
    location: session.location,
    session: {
      get: async () => structuredClone(session),
      switchModel: async ({ model }: { model: ModelRef }) => { session.model = { ...model, variant: model.variant ?? "default" } },
    },
    model: { default: async () => ({ data: session.model }) },
  }
  const sessions = new RuntimeSessions(ctx as unknown as Plugin.Context)
  const target = new Map([["build", runtime]])

  await sessions.sync(target, "ses_test")
  session.model = { ...manual, variant: "default" }
  await sessions.sync(target, "ses_test")
  expect(session.model).toEqual({ ...manual, variant: "default" })
  await sessions.sync(target, "ses_test")
  expect(session.model).toEqual({ ...manual, variant: "default" })

  await sessions.sync(target, "ses_test", true)
  expect(session.model).toEqual({ ...runtime, variant: "default" })
})

test("an explicit override immediately replaces a resumed session's changed selection", async () => {
  const original = { providerID: "source", id: "model", variant: "high" }
  const resumed = { providerID: "source", id: "resumed", variant: "high" }
  const first = { providerID: "first", id: "model", variant: "high" }
  const target = { providerID: "target", id: "model", variant: "high" }
  const sessions = new Map([
    ["active", { agent: "build", model: original, location: { directory: "/test" } }],
    ["other", { agent: "build", model: original, location: { directory: "/test" } }],
  ])
  const ctx = {
    location: { directory: "/test" },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => structuredClone(sessions.get(sessionID)!),
      switchModel: async ({ sessionID, model }: { sessionID: string; model: ModelRef }) => {
        sessions.get(sessionID)!.model = { ...model, variant: model.variant ?? "default" }
      },
    },
  }
  const runtime = new RuntimeSessions(ctx as unknown as Plugin.Context)
  await runtime.sync(new Map([["build", first]]), "active")
  await runtime.sync(new Map([["build", first]]), "other")
  sessions.get("active")!.model = { ...resumed }
  sessions.get("other")!.model = { ...resumed }

  await runtime.sync(new Map([["build", target]]), "active", true)
  expect(sessions.get("active")!.model).toEqual(target)
  expect(sessions.get("other")!.model).toEqual(resumed)
  await runtime.sync(new Map())
  expect(sessions.get("active")!.model).toEqual(resumed)
  expect(sessions.get("other")!.model).toEqual(resumed)
})
