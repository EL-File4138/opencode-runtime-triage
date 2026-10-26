import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { setTimeout as delay } from "node:timers/promises";
import { Runtime } from "./rpc.js";
const CLEANUP_TIMEOUT_MS = 5_000;
async function cancelForm(client, ref) {
    // Cleanup needs its own deadline because the form's request signal is aborted.
    const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS);
    let abort;
    const stopped = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
    });
    try {
        await Promise.race([client.session.form.cancel(ref, { signal }), stopped]);
    }
    finally {
        signal.removeEventListener("abort", abort);
    }
}
export async function formClient(instance, directory, signal) {
    const endpoint = await Service.discover();
    signal?.throwIfAborted();
    if (!endpoint)
        throw new Error("Desktop forms require the managed OpenCode service. Use command arguments on a standalone server.");
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
    const identity = await client.rpc(Runtime).instance({}, { location: { directory }, signal });
    if (identity !== instance)
        throw new Error("The discovered service is not this plugin's server. Use command arguments on this server.");
    return client;
}
export class RuntimeForms {
    connect;
    active = new Map();
    closed = false;
    constructor(connect) {
        this.connect = connect;
    }
    async open(input, apply) {
        if (this.closed)
            throw new Error("Runtime triage forms are closed");
        if (this.active.has(input.sessionID))
            throw new Error("A runtime triage form is already open in this session");
        const controller = new AbortController();
        // Reserve the session before connecting so simultaneous commands cannot open duplicates.
        let finish;
        const task = { controller, done: new Promise((resolve) => { finish = resolve; }) };
        this.active.set(input.sessionID, task);
        let opening;
        try {
            // Discovery may not support cancellation; do not hold plugin unload hostage.
            const signal = controller.signal;
            let abort;
            const stopped = new Promise((_, reject) => {
                abort = () => reject(signal.reason);
                signal.addEventListener("abort", abort, { once: true });
            });
            const client = await Promise.race([this.connect(signal), stopped]).finally(() => signal.removeEventListener("abort", abort));
            controller.signal.throwIfAborted();
            const id = input.id ?? `frm_${crypto.randomUUID()}`;
            // Reserve IDs before the request: an aborted response may hide a created form.
            opening = { client, ref: { sessionID: input.sessionID, formID: id } };
            const form = await client.session.form.create({ ...input, id }, { signal: controller.signal });
            let ref = { sessionID: input.sessionID, formID: form.id };
            opening = undefined;
            void (async () => {
                let pending = true;
                const poll = async (onAnswer) => {
                    while (!controller.signal.aborted) {
                        const detail = await client.session.form.get(ref, { signal: controller.signal });
                        if (detail.state.status === "cancelled") {
                            pending = false;
                            return;
                        }
                        if (detail.state.status === "answered") {
                            pending = false;
                            await onAnswer?.(detail.state.answer);
                            return;
                        }
                        await delay(500, undefined, { signal: controller.signal });
                    }
                };
                try {
                    try {
                        await poll(apply);
                    }
                    catch (error) {
                        if (controller.signal.aborted)
                            return;
                        if (pending) {
                            await cancelForm(client, ref);
                            pending = false;
                        }
                        console.error("Runtime triage form failed", error);
                        ref = { sessionID: input.sessionID, formID: `frm_${crypto.randomUUID()}` };
                        pending = true;
                        const notice = await client.session.form.create({ sessionID: input.sessionID, id: ref.formID, title: "Runtime triage failed", metadata: { kind: "question" }, fields: [{ key: "message", type: "string", title: "Error", description: String(error), custom: false, options: [{ value: "dismiss", label: "Dismiss" }] }] }, { signal: controller.signal });
                        ref = { sessionID: input.sessionID, formID: notice.id };
                        await poll();
                    }
                }
                catch (error) {
                    if (!controller.signal.aborted)
                        console.error("Runtime triage form failed", error);
                }
                finally {
                    if (pending)
                        await cancelForm(client, ref).catch(console.error);
                    this.active.delete(input.sessionID);
                    finish();
                }
            })();
        }
        catch (error) {
            if (opening)
                await cancelForm(opening.client, opening.ref).catch(console.error);
            this.active.delete(input.sessionID);
            finish();
            throw error;
        }
    }
    async close() {
        this.closed = true;
        const tasks = [...this.active.values()];
        for (const task of tasks)
            task.controller.abort();
        await Promise.all(tasks.map((task) => task.done));
    }
}
