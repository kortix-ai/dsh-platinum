/**
 * `ctx.fs` backed by the Platinum sandbox. Paths, identities and contents are the sandbox's. The read, write, edit,
 * patch, delete and move rules are DeepSeek Harness's own (`@deepseek-ai/dsh-util-file-operations`), run over a
 * `node:fs/promises` subset that reaches the sandbox, so version guards, line endings, binary rejection and atomic
 * publication behave as they do on a local disk.
 * @module dsh-platinum/fs
 */
import { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { FileSystem } from '@deepseek-ai/dsh-fs';
import type { FsDeleteOutcome, FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsMoveOutcome, FsPathInfo, FsTarget, FsVersion, FsWriteBytesOutcome, FsWriteIntent, FsWriteOutcome } from '@deepseek-ai/dsh-fs';
import type { PatchHunk } from '@deepseek-ai/dsh-fs-patch';
/** Provider settings. */
export interface Config {
    /** Exclusive byte bound on the previous-content basis a write or delete returns for diffs. */
    diffBasisMaxBytes: number;
}
/** The filesystem of the Platinum sandbox. */
export declare class PlatinumFileSystem extends FileSystem {
    static inject: string[];
    static Config: z<Config>;
    private readonly files;
    private readonly locks;
    constructor(ctx: Context, config: Config);
    private run;
    private sandbox;
    private fsError;
    private withLocks;
    resolve(path: string, opts?: {
        cwd?: string;
        signal?: AbortSignal;
    }): Promise<FsTarget>;
    processPath(target: FsTarget): string;
    fileUrl(target: FsTarget): string;
    contains(parent: FsTarget, child: FsTarget): boolean;
    stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined>;
    lstat(path: string, opts?: {
        cwd?: string;
    }, signal?: AbortSignal): Promise<FsPathInfo | undefined>;
    readText(target: FsTarget, signal?: AbortSignal): Promise<string>;
    streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>>;
    readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>;
    readByteRange(target: FsTarget, range: {
        offset: number;
        length: number;
    }, signal?: AbortSignal): Promise<Uint8Array>;
    listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]>;
    writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal): Promise<FsWriteOutcome>;
    writeBytes(target: FsTarget, data: Uint8Array, expected?: FsWriteIntent, signal?: AbortSignal): Promise<FsWriteBytesOutcome>;
    editText(target: FsTarget, edit: FsEditRequest, expected?: {
        version: FsVersion;
    }, signal?: AbortSignal): Promise<FsEditOutcome>;
    patchText(target: FsTarget, hunks: readonly PatchHunk[], expected?: {
        version: FsVersion;
    }, signal?: AbortSignal): Promise<FsEditOutcome>;
    deleteFile(target: FsTarget, expected?: {
        version: FsVersion;
    }, signal?: AbortSignal): Promise<FsDeleteOutcome>;
    moveFile(source: FsTarget, destination: FsTarget, options: Parameters<FileSystem['moveFile']>[2], signal?: AbortSignal): Promise<FsMoveOutcome>;
}
export default PlatinumFileSystem;
