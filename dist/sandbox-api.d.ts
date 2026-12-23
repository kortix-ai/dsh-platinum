/**
 * The part of a Platinum `Sandbox` handle (from `@platinum-dev/sdk`) this plugin uses. The SDK's `Sandbox` class
 * satisfies it structurally; unit tests substitute a local implementation.
 * @module dsh-platinum/sandbox-api
 */
/** Result of one `exec` call. */
export interface ExecOutcome {
    readonly stdout: string;
    readonly stderr: string;
    readonly exit_code: number;
}
/** One event of a managed process output stream. */
export type ProcessEvent = {
    type: 'stdout' | 'stderr';
    data: Uint8Array;
    offset: number;
    dropped: number;
} | {
    type: 'gap';
    stream: 'stdout' | 'stderr';
    dropped: number;
    offset: number;
} | {
    type: 'exit';
    exit_code: number;
    signal?: number;
    timed_out?: boolean;
    stdout_offset: number;
    stderr_offset: number;
} | {
    type: 'reconnect';
    attempt: number;
    reason: string;
    stdout_offset: number;
    stderr_offset: number;
} | {
    type: 'end';
    reason: string;
    stdout_offset: number;
    stderr_offset: number;
};
/** Final record of a managed process. */
export interface ProcessRecord {
    readonly running: boolean;
    readonly exit_code: number;
    readonly signal?: number;
    readonly timed_out: boolean;
}
/** A managed process started in the sandbox. */
export interface ProcessLike {
    readonly handle: string;
    stream(opts?: {
        signal?: AbortSignal;
    }): AsyncIterable<ProcessEvent>;
    stdin(data: string | Uint8Array, opts?: {
        close?: boolean;
        signal?: AbortSignal;
    }): Promise<unknown>;
    kill(opts?: {
        timeoutMs?: number;
    }): Promise<unknown>;
    wait(opts?: {
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<ProcessRecord>;
}
/** Arguments of a managed process start. */
export interface ProcessStart {
    cmd: string[];
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    requestTimeoutMs?: number;
    signal?: AbortSignal;
}
/** The sandbox operations the plugin calls. */
export interface SandboxLike {
    readonly id: string;
    exec(cmd: string[], opts?: {
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<ExecOutcome>;
    readonly files: {
        read(path: string, opts?: {
            timeoutMs?: number;
            signal?: AbortSignal;
        }): Promise<Uint8Array>;
        readRange(path: string, opts: {
            offset: number;
            length: number;
            signal?: AbortSignal;
        }): Promise<{
            data: Uint8Array;
            totalBytes: number;
            eof: boolean;
        }>;
        write(path: string, body: Uint8Array | string, opts?: {
            atomic?: boolean;
            timeoutMs?: number;
            signal?: AbortSignal;
        }): Promise<void>;
    };
    readonly process: {
        start(spec: ProcessStart): Promise<ProcessLike>;
    };
}
