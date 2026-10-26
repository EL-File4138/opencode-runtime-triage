import { Plugin, Model, Provider } from "@opencode/plugin";
import { Runtime } from "./rpc.js";
import { RuntimeState } from "./state.js";
import { RuntimeSessions } from "./sessions.js";
import { matchingProviderOverrides, modelKey } from "./model.js";
import { formClient, RuntimeForms } from "./forms.js";
import { z } from "zod";
export default Plugin.define({
    id: "opencode-runtime-triage.server",
    async setup(ctx) {
        const state = new RuntimeState();
        const sessions = new RuntimeSessions(ctx);
        const instance = crypto.randomUUID();
        const forms = new RuntimeForms((signal) => formClient(instance, ctx.location.directory, signal));
        const transform = () => ctx.agent.transform((editor) => {
            for (const [id, model] of state.models())
                editor.update(id, (agent) => { agent.model = { ...model, id: Model.ID.make(model.id), providerID: Provider.ID.make(model.providerID), variant: model.variant ? Model.VariantID.make(model.variant) : undefined }; });
        });
        let registration;
        // Serialize mutations so a bulk change and a lease expiry cannot interleave.
        let pending = Promise.resolve();
        const serial = (action) => {
            const next = pending.then(action);
            pending = next.then(() => { }, () => { });
            return next;
        };
        const apply = async (input, persistent = false) => {
            const session = input.sessionID ? await sessions.check(input.sessionID) : undefined;
            const [agents, models] = await Promise.all([ctx.agent.list(), ctx.model.list()]);
            for (const change of input.changes) {
                if (!agents.data.some((agent) => agent.id === change.agent))
                    throw new Error(`Unknown agent: ${change.agent}`);
                const ref = change.model;
                if (ref && !models.data.some((model) => model.providerID === ref.providerID && model.id === ref.id && (!ref.variant || model.variants.some((v) => v.id === ref.variant)))) {
                    throw new Error(`Unavailable model: ${ref.providerID}/${ref.id}`);
                }
            }
            const rollback = state.checkpoint();
            state.set(input.owner, input.changes, persistent);
            try {
                // Register after startup's agent sources so configured models cannot
                // overwrite runtime selections during registry replay.
                if (!registration)
                    registration = await transform();
                await ctx.agent.reload();
                const force = !!session && input.changes.some((change) => change.agent === session.agent && change.model !== null);
                await sessions.sync(state.models(), input.sessionID, force);
            }
            catch (error) {
                rollback();
                await ctx.agent.reload();
                await sessions.sync(state.models());
                throw error;
            }
            return null;
        };
        const refresh = async () => {
            await ctx.agent.reload();
            await sessions.sync(state.models());
        };
        const commandModel = async (sessionID, agent, key) => {
            const catalog = await ctx.model.list();
            const model = catalog.data.flatMap((m) => [undefined, ...m.variants.map((v) => v.id)].map((variant) => ({ providerID: m.providerID, id: m.id, variant }))).find((m) => modelKey(m) === key);
            if (key !== "restore" && !model)
                throw new Error(`Unavailable model: ${key}`);
            await apply({ owner: `command:${sessionID}`, sessionID, changes: [{ agent, model: model ?? null }] }, true);
        };
        const commandProvider = async (sessionID, pair) => {
            if (!pair) {
                if (state.release(`command:${sessionID}`))
                    await refresh();
                return;
            }
            const [agents, models] = await Promise.all([ctx.agent.list(), ctx.model.list()]);
            const changes = matchingProviderOverrides(agents.data, pair.source, pair.target, models.data);
            if (!changes.length)
                throw new Error("No matching models and variants");
            await apply({ owner: `command:${sessionID}`, sessionID, changes }, true);
        };
        await ctx.session.hook("prompt", ({ sessionID }) => serial(async () => {
            await sessions.sync(state.models(), sessionID);
        }));
        await ctx.command.transform((editor) => {
            editor.add({ name: "rt-model", description: "Runtime model: <agent> <provider/model#variant|restore>", execute: ({ sessionID, prompt }) => serial(async () => {
                    if (!prompt.text.trim()) {
                        await sessions.check(sessionID);
                        const [agents, models] = await Promise.all([ctx.agent.list(), ctx.model.list()]);
                        const refs = models.data.flatMap((model) => [undefined, ...model.variants.map((variant) => variant.id)].map((variant) => modelKey({ providerID: model.providerID, id: model.id, variant })));
                        // Temporary Desktop fallback: only question-style forms are rendered.
                        await forms.open({
                            sessionID, title: "Runtime model override", metadata: { kind: "question" },
                            fields: [
                                { key: "agent", type: "string", title: "Agent", required: true, custom: false,
                                    options: agents.data.map((agent) => ({ value: agent.id, label: agent.name, description: agent.model ? modelKey(agent.model) : "Default model" })) },
                                { key: "model", type: "string", title: "Model", required: true, custom: false,
                                    options: [{ value: "restore", label: "Restore model", description: "Remove this session's command override for the selected agent" }, ...refs.map((key) => ({ value: key, label: key }))] },
                            ],
                        }, (answer) => serial(async () => {
                            const selected = z.object({ agent: z.string(), model: z.string() }).parse(answer);
                            if (!agents.data.some((agent) => agent.id === selected.agent) || (selected.model !== "restore" && !refs.includes(selected.model)))
                                throw new Error("Invalid runtime model selection");
                            await commandModel(sessionID, selected.agent, selected.model);
                        }));
                        return;
                    }
                    const args = prompt.text.trim().split(/\s+/);
                    if (args.length !== 2)
                        throw new Error("Usage: /rt-model <agent> <provider/model#variant|restore>");
                    const [agent, key] = args;
                    await commandModel(sessionID, agent, key);
                }) });
            editor.add({ name: "rt-provider", description: "Runtime provider: <source> <target>, or restore", execute: ({ sessionID, prompt }) => serial(async () => {
                    if (!prompt.text.trim()) {
                        await sessions.check(sessionID);
                        const [agents, models] = await Promise.all([ctx.agent.list(), ctx.model.list()]);
                        const pairs = new Map();
                        const options = [{ value: "restore", label: "Restore command overrides", description: "Remove all runtime overrides owned by this session's commands" }];
                        for (const source of [...new Set(agents.data.flatMap((agent) => agent.model ? [agent.model.providerID] : []))].sort()) {
                            for (const target of [...new Set(models.data.map((model) => model.providerID))].sort()) {
                                if (source === target)
                                    continue;
                                const count = matchingProviderOverrides(agents.data, source, target, models.data).length;
                                if (!count)
                                    continue;
                                const value = JSON.stringify([source, target]);
                                pairs.set(value, { source, target });
                                options.push({ value, label: `${source} → ${target}`, description: `${count} matching agents` });
                            }
                        }
                        await forms.open({
                            sessionID, title: "Runtime provider override", metadata: { kind: "question" },
                            fields: [{ key: "provider", type: "string", title: "Provider replacement", required: true, custom: false, options }],
                        }, (answer) => serial(async () => {
                            const selected = z.object({ provider: z.string() }).parse(answer);
                            const pair = pairs.get(selected.provider);
                            if (selected.provider !== "restore" && !pair)
                                throw new Error("Invalid runtime provider selection");
                            await commandProvider(sessionID, pair ?? null);
                        }));
                        return;
                    }
                    const args = prompt.text.trim().split(/\s+/);
                    if (args.length === 1 && args[0] === "restore") {
                        await commandProvider(sessionID, null);
                        return;
                    }
                    if (args.length !== 2)
                        throw new Error("Usage: /rt-provider <source> <target>, or /rt-provider restore");
                    await commandProvider(sessionID, { source: args[0], target: args[1] });
                }) });
        });
        await ctx.rpc.register(Runtime, {
            instance: async () => instance,
            apply: (input) => serial(() => apply(input)),
            heartbeat: (input) => serial(async () => {
                if (state.expire())
                    await refresh();
                state.touch(input.owner);
                return null;
            }),
            release: (input) => serial(async () => {
                if (state.release(input.owner))
                    await refresh();
                return null;
            }),
        });
        const timer = setInterval(() => {
            void serial(async () => { if (state.expire())
                await refresh(); }).catch(console.error);
        }, 15_000);
        return async () => {
            clearInterval(timer);
            await forms.close();
            await serial(() => sessions.sync(new Map()));
        };
    },
});
