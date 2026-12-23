/**
 * `ctx.shell` backed by the Platinum sandbox: every command runs as `bash -c` in a Platinum managed process, and its
 * output streams back while it runs. Foreground waits, timeouts, kills and background jobs follow the
 * `ShellExecutor` contract of `@deepseek-ai/dsh-shell`.
 * @module dsh-platinum/shell
 */
import { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { ShellExecutor } from '@deepseek-ai/dsh-shell';
import type { ShellExecRequest, ShellExecSpec, ShellExecution, ShellProgram } from '@deepseek-ai/dsh-shell';
/** Provider settings. */
export interface Config {
    /** Default command deadline in milliseconds. */
    timeoutMs: number;
    /** Largest deadline a request may ask for, in milliseconds. */
    maxTimeoutMs: number;
    /** Bytes of stderr, and of stdout unless the request sets its own budget, kept per command (the tail). */
    maxOutputBytes: number;
}
/** Terminal settings every command gets, as the local bash executor sets them. */
export declare const ENV_OVERRIDES: {
    readonly NO_COLOR: "1";
    readonly TERM: "dumb";
    readonly PAGER: "cat";
    readonly GIT_PAGER: "cat";
};
/**
 * Resolve the effective deadline of a request.
 * @param requested - the request's deadline, if any.
 * @param fallback - the configured default.
 * @param max - the configured cap.
 * @returns the deadline in milliseconds.
 */
export declare function clampTimeout(requested: number | undefined, fallback: number, max: number): number;
/** The argv a command runs as. Without stdin, stdin is `/dev/null`, as for the local bash executor. */
export declare function commandArgv(command: string, withStdin: boolean): string[];
/** Bash in the Platinum sandbox. */
export declare class PlatinumShellExecutor extends ShellExecutor {
    static inject: string[];
    static Config: z<Config>;
    readonly config: Config;
    private readonly running;
    constructor(ctx: Context, config: Config);
    get program(): ShellProgram;
    resolve(request: ShellExecRequest): ShellExecSpec;
    execute(spec: ShellExecSpec): Promise<ShellExecution>;
    private pump;
    private sendStdin;
}
export default PlatinumShellExecutor;
