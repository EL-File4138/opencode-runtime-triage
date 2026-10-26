import { expect, spyOn, test } from "bun:test"
import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { formClient, RuntimeForms } from "../src/forms.js"

test("stalled cancellation has a deadline and cannot block unload", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const deadline = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(1))
  const log = spyOn(console, "error").mockImplementation(() => {})
  let cancelled!: () => void
  const cancelling = new Promise<void>((resolve) => { cancelled = resolve })
  const client = { session: { form: {
    create: async () => ({ id: "frm_test" }),
    get: async () => ({ state: { status: "pending" } }),
    cancel: async () => { cancelled(); return new Promise(() => {}) },
  } } } as unknown as OpenCodeClient
  const forms = new RuntimeForms(async () => client)
  try {
    await forms.open({ sessionID: "ses_test", title: "Select", fields: [{ key: "model", type: "string" }] }, async () => {})
    const closing = forms.close()
    await cancelling
    await closing
    expect(deadline).toHaveBeenCalled()
  } finally { deadline.mockRestore(); log.mockRestore() }
})

test("forms apply answers once, ignore cancellation, and cancel on unload", async () => {
  let status: "answered" | "cancelled" | "pending" = "answered"
  let applied = 0
  let cancelled = 0
  const client = { session: { form: {
    create: async () => ({ id: "form_test" }),
    get: async () => ({ state: { status, answer: { agent: "build", model: "a/b" } } }),
    cancel: async () => { cancelled++ },
  } } } as unknown as OpenCodeClient
  const forms = new RuntimeForms(async () => client)
  const input = { sessionID: "ses_test", title: "Select", fields: [{ key: "agent", type: "string" as const }] as [{ key: string; type: "string" }] }
  await forms.open(input, async (answer) => { expect(answer.model).toBe("a/b"); applied++ })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(applied).toBe(1)
  status = "cancelled"
  await forms.open(input, async () => { applied++ })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(applied).toBe(1)
  status = "pending"
  await forms.open(input, async () => { applied++ })
  await expect(forms.open(input, async () => {})).rejects.toThrow("already open")
  await forms.close()
  expect(cancelled).toBe(1)
  expect(applied).toBe(1)
})

test("unload aborts a pending connection without waiting and prevents late creation", async () => {
  let connect!: (client: OpenCodeClient) => void
  let created = 0
  const client = { session: { form: {
    create: async () => { created++; return { id: "frm_test" } },
    get: async () => ({ state: { status: "pending" } }),
    cancel: async () => {},
  } } } as unknown as OpenCodeClient
  const forms = new RuntimeForms(() => new Promise((resolve) => { connect = resolve }))
  const opening = forms.open({ sessionID: "ses_test", title: "Select", fields: [{ key: "model", type: "string" }] }, async () => {})
  const settled = opening.catch(() => {})
  await forms.close()
  connect(client)
  await settled
  expect(created).toBe(0)
})

test("closed forms reject late opens after command preflight", async () => {
  let release!: () => void
  let created = 0
  const forms = new RuntimeForms(async () => { created++; return {} as OpenCodeClient })
  const preflight = new Promise<void>((resolve) => { release = resolve })
  const command = preflight.then(() => forms.open({ sessionID: "ses_test", title: "Select", fields: [{ key: "model", type: "string" }] }, async () => {}))
  await forms.close()
  release()
  await expect(command).rejects.toThrow("closed")
  expect(created).toBe(0)
})

test("unload aborts a pending service identity RPC", async () => {
  let started!: () => void
  const checking = new Promise<void>((resolve) => { started = resolve })
  let signal: AbortSignal | undefined
  const client = { rpc: () => ({ instance: (_input: unknown, options: { signal: AbortSignal }) => {
    signal = options.signal
    started()
    return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }))
  } }) } as unknown as OpenCodeClient
  const discover = spyOn(Service, "discover").mockResolvedValue({ url: "http://test", auth: undefined })
  const make = Object.getOwnPropertyDescriptor(OpenCode, "make")!
  Object.defineProperty(OpenCode, "make", { configurable: true, value: () => client })
  const forms = new RuntimeForms((signal) => formClient("instance", "/test", signal))
  try {
    const opening = forms.open({ sessionID: "ses_test", title: "Select", fields: [{ key: "model", type: "string" }] }, async () => {}).catch(() => {})
    await checking
    await forms.close()
    await opening
    expect(signal?.aborted).toBe(true)
  } finally { await forms.close(); discover.mockRestore(); Object.defineProperty(OpenCode, "make", make) }
})

test("poll failure cancels the original and retains the error question until unload", async () => {
  const pending = new Set<string>()
  let count = 0
  let shown!: () => void
  const errorShown = new Promise<void>((resolve) => { shown = resolve })
  const client = { session: { form: {
    create: async () => { const id = `frm_${++count}`; pending.add(id); if (count === 2) shown(); return { id } },
    get: async ({ formID }: { formID: string }) => {
      if (formID === "frm_1") throw new Error("temporary polling failure")
      return { state: { status: "pending" } }
    },
    cancel: async ({ formID }: { formID: string }) => { pending.delete(formID) },
  } } } as unknown as OpenCodeClient
  const forms = new RuntimeForms(async () => client)
  let applied = 0
  const log = spyOn(console, "error").mockImplementation(() => {})
  try {
    await forms.open({ sessionID: "ses_test", title: "Select", fields: [{ key: "model", type: "string" }] }, async () => { applied++ })
    await errorShown
    expect(pending.has("frm_1")).toBe(false)
    await expect(forms.open({ sessionID: "ses_test", title: "Select", fields: [{ key: "model", type: "string" }] }, async () => {})).rejects.toThrow("already open")
    await forms.close()
    expect(pending.size).toBe(0)
    expect(applied).toBe(0)
  } finally { await forms.close(); log.mockRestore() }
})

test.each(["selection", "error"])("unload cancels a %s form created before its response arrives", async (stage) => {
  const pending = new Set<string>()
  let created!: () => void
  const delivered = new Promise<void>((resolve) => { created = resolve })
  let count = 0
  const client = { session: { form: {
    create: async (input: { id?: string }, options: { signal: AbortSignal }) => {
      count++
      const id = input.id ?? `frm_${count}`
      pending.add(id)
      if (stage === "error" && count === 1) return { id }
      created()
      return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }))
    },
    get: async () => { throw new Error("poll failed") },
    cancel: async ({ formID }: { formID: string }) => { pending.delete(formID) },
  } } } as unknown as OpenCodeClient
  const forms = new RuntimeForms(async () => client)
  const log = spyOn(console, "error").mockImplementation(() => {})
  try {
    const opening = forms.open({ sessionID: "ses_test", title: "Select", fields: [{ key: "model", type: "string" }] }, async () => {}).catch(() => {})
    await delivered
    await forms.close()
    await opening
    expect(pending.size).toBe(0)
  } finally { await forms.close(); log.mockRestore() }
})
