import { type OpenCodeClient, type SessionFormCreateInput } from "@opencode/client";
export declare function formClient(instance: string, directory: string, signal?: AbortSignal): Promise<OpenCodeClient>;
export declare class RuntimeForms {
    private readonly connect;
    private active;
    private closed;
    constructor(connect: (signal: AbortSignal) => Promise<OpenCodeClient>);
    open(input: SessionFormCreateInput, apply: (answer: Record<string, unknown>) => Promise<void>): Promise<void>;
    close(): Promise<void>;
}
