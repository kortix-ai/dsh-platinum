/**
 * `ctx.platinum`: owns the one Platinum sandbox a composition's file and shell providers share. The sandbox is
 * created on first use, from the configured template, and deleted when the composition shuts down unless `keep` is
 * set or the composition attached to an existing sandbox with `sandboxId`.
 * @module dsh-platinum/service
 */
import { Context, Service } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import type { SandboxLike } from './sandbox-api.ts';
declare module '@deepseek-ai/cordis' {
    interface Context {
        platinum: PlatinumSandbox;
    }
}
/** Deployment settings. The API key is read only from the `PLATINUM_API_KEY` environment variable. */
export interface Config {
    /** API base URL. Absent: `PLATINUM_BASE_URL`, then `PLATINUM_API_URL`, then `https://api.platinum.dev`. */
    apiUrl?: string;
    /** Template new sandboxes boot from. */
    template: string;
    /** Region for new sandboxes; absent lets Platinum choose. */
    region?: string;
    /** Hard lifetime of a new sandbox in seconds (60 to 86400); Platinum deletes it after this. 0 sets none. */
    ttlSeconds: number;
    /** Keep the sandbox when the composition shuts down instead of deleting it. */
    keep: boolean;
    /** Attach to this existing sandbox instead of creating one. It is never deleted by the plugin. */
    sandboxId?: string;
    /** Absolute directory in the sandbox where commands start and relative paths resolve; created if missing. */
    workdir: string;
    /** vCPUs of a new sandbox; absent uses the template's. */
    cpu?: number;
    /** Memory of a new sandbox in MiB; absent uses the template's. */
    ramMb?: number;
    /** Whether a new sandbox can reach the internet. */
    internet: boolean;
    /** How long to wait for a new sandbox to reach `running`, in milliseconds. */
    createTimeoutMs: number;
}
/** Fallback API URL when neither the config nor the environment names one. */
export declare const DEFAULT_API_URL = "https://api.platinum.dev";
/** Factory for the sandbox; tests replace it. */
export type SandboxFactory = (config: Config, apiUrl: string, token: string) => Promise<{
    sandbox: SandboxLike & {
        delete(): Promise<void>;
    };
    owned: boolean;
}>;
/** The sandbox every Platinum-backed provider in this composition uses. */
export declare class PlatinumSandbox extends Service {
    static Config: z<Config>;
    /** Factory used for the next acquisition; replaced by tests. */
    static factory: SandboxFactory;
    readonly config: Config;
    readonly apiUrl: string;
    private readonly token;
    private acquiring;
    private disposed;
    constructor(ctx: Context, config: Config);
    /** Working directory in the sandbox. */
    get workdir(): string;
    /** Id of the sandbox once it exists. */
    sandboxId: string | undefined;
    /**
     * The sandbox, created (or attached) on the first call. A failed acquisition is retried by the next call.
     * @param signal - stops this caller's wait; the shared creation continues for other callers.
     * @returns the running sandbox.
     */
    ready(signal?: AbortSignal): Promise<SandboxLike>;
    private acquire;
    private release;
}
export default PlatinumSandbox;
