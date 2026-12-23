/**
 * The subset of `node:fs/promises` that `@deepseek-ai/dsh-util-file-operations` calls, implemented against one
 * Platinum sandbox: metadata and directory changes run as GNU coreutils commands through `exec`, contents move
 * through the sandbox file API. Failures carry Node-style errno `code`s so the shared operations classify them as
 * they classify local failures.
 *
 * One instance serves one file operation. To save round trips it defers a few commands whose failure the shared
 * operations report the same way as the failure of the call that follows them: a recursive `mkdir`, the final
 * `chmod` of a staged file, and the best-effort removal of a staging directory. The next command runs them first in
 * the same `exec`; {@link RemoteFs.settle} runs whatever is still deferred.
 * @module dsh-platinum/remote-fs
 */
import type { SandboxLike } from './sandbox-api.ts';
import { type RemoteStats } from './remote.ts';
/**
 * Map a sandbox file API failure to an errno error when its status or message names one.
 * @param error - the rejection.
 * @param syscall - the operation, for the message.
 * @param path - the path.
 * @returns an errno error, or the original rejection.
 */
export declare function apiErrno(error: unknown, syscall: string, path: string): unknown;
/** A read-only file handle: sequential or positioned reads through ranged requests. */
declare class ReadHandle {
    private readonly fs;
    private readonly path;
    private window;
    private position;
    constructor(fs: RemoteFs, path: string);
    stat(opts?: {
        bigint?: boolean;
    }): Promise<RemoteStats<number> | RemoteStats<bigint>>;
    read(buffer: Uint8Array, offset: number, length: number, position: number | null): Promise<{
        bytesRead: number;
        buffer: Uint8Array;
    }>;
    close(): Promise<void>;
}
/** A write handle for a staged file: the content goes up when it closes; its final mode is deferred. */
declare class WriteHandle {
    private readonly fs;
    private readonly path;
    private content;
    private mode;
    constructor(fs: RemoteFs, path: string, mode: number | undefined);
    chmod(mode: number): Promise<void>;
    writeFile(content: string | Uint8Array): Promise<void>;
    sync(): Promise<void>;
    close(): Promise<void>;
}
/** `node:fs/promises` subset over one sandbox, for one file operation. */
export declare class RemoteFs {
    private readonly sandbox;
    private readonly signal?;
    private deferred;
    private lastMkdir;
    constructor(sandbox: SandboxLike, signal?: AbortSignal | undefined);
    /**
     * Queue a command for the next `exec`.
     * @param command - the command.
     * @param required - whether its failure stops the commands after it.
     */
    defer(command: string, required: boolean): void;
    /** Run commands that are still deferred. */
    settle(): Promise<void>;
    private takeDeferred;
    private command;
    private rawStat;
    stat(path: string, opts?: {
        bigint?: boolean;
    }): Promise<RemoteStats<number> | RemoteStats<bigint>>;
    lstat(path: string, opts?: {
        bigint?: boolean;
    }): Promise<RemoteStats<number> | RemoteStats<bigint>>;
    realpath(path: string): Promise<string>;
    readFile(path: string): Promise<Uint8Array>;
    /**
     * Read one byte window.
     * @param path - the file.
     * @param offset - first byte.
     * @param length - largest byte count; 0 returns nothing without a request.
     * @returns the bytes and whether the window reached the end of the file.
     */
    readRange(path: string, offset: number, length: number): Promise<{
        data: Uint8Array;
        eof: boolean;
    }>;
    /**
     * Write a whole file through the file API.
     * @param path - the file; missing parent directories are created.
     * @param content - text (UTF-8) or bytes.
     */
    upload(path: string, content: string | Uint8Array): Promise<void>;
    open(path: string, flags: string, mode?: number): Promise<ReadHandle | WriteHandle>;
    mkdir(path: string, opts?: {
        recursive?: boolean;
        mode?: number;
    }): Promise<undefined>;
    chmod(path: string, mode: number): Promise<void>;
    rename(from: string, to: string): Promise<void>;
    link(existing: string, created: string): Promise<void>;
    rm(path: string, opts?: {
        recursive?: boolean;
        force?: boolean;
    }): Promise<void>;
    readdir(path: string): Promise<string[]>;
}
export {};
