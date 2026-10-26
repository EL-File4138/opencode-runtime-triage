import { expect, spyOn, test } from "bun:test"
import plugin from "../src/server.js"
import type { Plugin } from "@opencode/plugin"
import { OpenCode, type OpenCodeClient, type SessionFormCreateInput } from "@opencode/client"
import { Service } from "@opencode/client/service"

// Exercise the actual registered RPC handlers and replay the agent transform.
test("RPC validates whole batches, applies variants, restores and rolls back reload failures", async () => {
  let transform: any
  let handlers: any
  let fail = false
  let failSwitch = false
  let promptHook: any
  const commands = new Map<string, any>()
  const session = { agent: "build", location: { directory: "/test" }, model: { providerID: "source", id: "original" } }
  const base = { id: "build", model: { providerID: "source", id: "original" } }
  const plan = { ...structuredClone(base), id: "plan" }
  let agents: any[] = [structuredClone(base), structuredClone(plan)]
  const context = {
    location: { directory: "/test" },
    session: {
      get: async () => structuredClone(session),
      switchModel: async ({ model }: any) => {
        if (failSwitch) { failSwitch = false; throw new Error("switch failure") }
        session.model = model
      },
      hook: async (_name: string, callback: any) => { promptHook = callback },
    },
    command: { transform: async (callback: any) => callback({ add: (command: any) => commands.set(command.name, command) }) },
    agent: {
      list: async () => ({ data: agents }),
      transform: async (callback: any) => { transform = callback; return { dispose: async () => {} } },
      reload: async () => {
        if (fail) { fail = false; throw new Error("reload failure") }
        agents = [structuredClone(base), structuredClone(plan)]
        transform({ update: (id: string, edit: any) => { const agent = agents.find((a) => a.id === id); if (agent) edit(agent) } })
      },
    },
    model: { list: async () => ({ data: [
      { providerID: "target", id: "model", variants: [{ id: "high" }] },
      { providerID: "replacement", id: "model", variants: [{ id: "high" }] },
    ] }) },
    rpc: { register: async (_definition: any, value: any) => { handlers = value } },
  }
  const cleanup = await plugin.setup(context as unknown as Plugin.Context)
  // Startup sources must finish before the runtime layer joins replay order.
  expect(transform).toBeUndefined()
  const change = { agent: "build", model: { providerID: "target", id: "model", variant: "high" } }
  try {
    await expect(handlers.apply({ owner: "one", changes: [change, { agent: "missing", model: null }] })).rejects.toThrow("Unknown agent")
    expect(agents[0]).toEqual(base)
    await handlers.apply({ owner: "one", sessionID: "session", changes: [change] })
    expect(agents[0].model).toEqual(change.model)
    expect(session.model).toEqual(change.model)
    await handlers.release({ owner: "one" })
    expect(agents[0]).toEqual(base)
    expect(session.model).toEqual(base.model)
    failSwitch = true
    await expect(handlers.apply({ owner: "one", sessionID: "session", changes: [change] })).rejects.toThrow("switch failure")
    expect(agents[0]).toEqual(base)
    expect(session.model).toEqual(base.model)
    fail = true
    await expect(handlers.apply({ owner: "one", changes: [change] })).rejects.toThrow("reload failure")
    expect(agents[0]).toEqual(base)
    await expect(handlers.apply({ owner: "one", changes: [{ ...change, model: { ...change.model, variant: "missing" } }] })).rejects.toThrow("Unavailable model")
    await commands.get("rt-model").execute({ sessionID: "session", prompt: { text: "build target/model#high" } })
    expect(session.model).toEqual(change.model)
    await commands.get("rt-model").execute({ sessionID: "session", prompt: { text: "build restore" } })
    expect(session.model).toEqual(base.model)
    await handlers.apply({ owner: "one", changes: [change] })
    await promptHook({ sessionID: "session" })
    expect(session.model).toEqual(change.model)
    session.model = { providerID: "manual", id: "chosen" }
    await handlers.release({ owner: "one" })
    expect(session.model).toEqual({ providerID: "manual", id: "chosen" })
    await handlers.apply({ owner: "one", sessionID: "session", changes: [change] })
    const resumed = { providerID: "source", id: "resumed" }
    session.model = { ...resumed }
    await commands.get("rt-provider").execute({ sessionID: "session", prompt: { text: "target replacement" } })
    expect(session.model).toEqual({ ...change.model, providerID: "replacement" })
    await commands.get("rt-provider").execute({ sessionID: "session", prompt: { text: "restore" } })
    expect(session.model).toEqual(change.model)
    await handlers.release({ owner: "one" })
    expect(session.model).toEqual(resumed)
    await handlers.apply({ owner: "one", sessionID: "session", changes: [change] })
    const manual = { providerID: "manual", id: "chosen" }
    session.model = { ...manual }
    await commands.get("rt-model").execute({ sessionID: "session", prompt: { text: "plan target/model#high" } })
    expect(session.model).toEqual(manual)
    await commands.get("rt-model").execute({ sessionID: "session", prompt: { text: "plan restore" } })
    expect(session.model).toEqual(manual)
    await commands.get("rt-model").execute({ sessionID: "session", prompt: { text: "build restore" } })
    expect(session.model).toEqual(manual)
  } finally { if (cleanup) await cleanup() }
})

test("Desktop question forms select models, compatible provider pairs, and restore command overrides", async () => {
  const commands = new Map<string, any>()
  let handlers: any
  let transform: any
  const base = { id: "build", name: "Build", model: { providerID: "source", id: "model", variant: "high" } }
  let agents: any[] = [structuredClone(base)]
  const session = { agent: "build", location: { directory: "/test" }, model: { ...base.model } }
  const created: SessionFormCreateInput[] = []
  let answer: Record<string, unknown> = {}
  let status = "answered"
  let beforeAnswer: (() => void) | undefined
  let catalog = [
    { providerID: "source", id: "model", name: "Model", variants: [{ id: "high" }] },
    { providerID: "target", id: "model", name: "Model", variants: [{ id: "high" }] },
    { providerID: "incompatible", id: "model", name: "Model", variants: [] },
  ]
  const client = {
    rpc: () => ({ instance: () => handlers.instance() }),
    session: { form: {
      create: async (input: SessionFormCreateInput) => { created.push(input); return { id: "frm_test" } },
      get: async () => { beforeAnswer?.(); return { state: { status, answer } } },
      cancel: async () => {},
    } },
  } as unknown as OpenCodeClient
  const discover = spyOn(Service, "discover").mockResolvedValue({ url: "http://test", auth: undefined })
  const make = Object.getOwnPropertyDescriptor(OpenCode, "make")!
  Object.defineProperty(OpenCode, "make", { configurable: true, value: () => client })
  const context = {
    location: { directory: "/test" },
    session: {
      get: async () => structuredClone(session),
      switchModel: async ({ model }: any) => { session.model = model },
      hook: async () => {},
    },
    command: { transform: async (callback: any) => callback({ add: (command: any) => commands.set(command.name, command) }) },
    agent: {
      list: async () => ({ data: agents }),
      transform: async (callback: any) => { transform = callback; return { dispose: async () => {} } },
      reload: async () => {
        agents = [structuredClone(base)]
        transform?.({ update: (id: string, edit: any) => { const agent = agents.find((a) => a.id === id); if (agent) edit(agent) } })
      },
    },
    model: { list: async () => ({ data: catalog }) },
    rpc: { register: async (_definition: any, value: any) => { handlers = value } },
  }
  let cleanup: Awaited<ReturnType<typeof plugin.setup>> = undefined
  const execute = async (name: string) => {
    await commands.get(name).execute({ sessionID: "session", prompt: { text: "" } })
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  try {
    cleanup = await plugin.setup(context as unknown as Plugin.Context)
    answer = { agent: "build", model: "target/model#high" }
    await execute("rt-model")
    expect(created[0]?.metadata).toEqual({ kind: "question" })
    expect(created[0]?.fields.map((field) => field.key)).toEqual(["agent", "model"])
    expect(session.model).toEqual({ providerID: "target", id: "model", variant: "high" })
    answer = { agent: "build", model: "restore" }
    await execute("rt-model")
    expect(session.model).toEqual(base.model)

    status = "cancelled"
    await execute("rt-provider")
    const providerForm = created.at(-1)!
    expect(providerForm.metadata).toEqual({ kind: "question" })
    const field = providerForm.fields[0]!
    if (field.type !== "string") throw new Error("Expected a selection field")
    const pair = field.options?.find((option) => option.label === "source → target")
    expect(pair).toBeDefined()
    expect(field.options?.some((option) => option.label.includes("incompatible"))).toBe(false)
    expect(session.model).toEqual(base.model)
    status = "answered"
    answer = { provider: pair!.value }
    await execute("rt-provider")
    expect(session.model).toEqual({ ...base.model, providerID: "target" })
    answer = { provider: "restore" }
    await execute("rt-provider")
    expect(session.model).toEqual(base.model)

    answer = { agent: "missing", model: "target/model#high" }
    const errorLog = spyOn(console, "error").mockImplementation(() => {})
    try {
      await execute("rt-model")
      expect(session.model).toEqual(base.model)
      expect(created.at(-1)?.title).toBe("Runtime triage failed")
      expect(created.at(-1)?.metadata).toEqual({ kind: "question" })
      answer = { provider: "forged" }
      await execute("rt-provider")
      expect(session.model).toEqual(base.model)
      expect(created.at(-1)?.title).toBe("Runtime triage failed")
      answer = { provider: pair!.value }
      beforeAnswer = () => { catalog = catalog.filter((model) => model.providerID !== "target") }
      await execute("rt-provider")
      expect(session.model).toEqual(base.model)
      const errorField = created.at(-1)?.fields[0]
      expect(errorField?.description).toContain("No matching models and variants")
    } finally { errorLog.mockRestore() }
    discover.mockResolvedValueOnce(undefined)
    await expect(commands.get("rt-model").execute({ sessionID: "session", prompt: { text: "" } })).rejects.toThrow("Use command arguments on a standalone server")
    let release!: () => void
    let fetching!: () => void
    const fetched = new Promise<void>((resolve) => { fetching = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    context.model.list = async () => { fetching(); await gate; return { data: catalog } }
    const count = created.length
    const opening = commands.get("rt-model").execute({ sessionID: "session", prompt: { text: "" } })
    await fetched
    const closing = cleanup!()
    release()
    await expect(opening).rejects.toThrow("closed")
    await closing
    cleanup = undefined
    expect(created.length).toBe(count)
    expect(session.model).toEqual(base.model)
  } finally {
    if (cleanup) await cleanup()
    discover.mockRestore()
    Object.defineProperty(OpenCode, "make", make)
  }
})
