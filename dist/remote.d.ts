/**
 * Shell helpers for running small file commands in the sandbox: quoting, errno classification of GNU tool messages,
 * and parsing of `stat` / `find -printf` metadata into Node-style stats.
 * @module dsh-platinum/remote
 */
import type { SandboxLike } from './sandbox-api.ts';
/** Deadline of one administrative command in the sandbox, in milliseconds. */
export declare const COMMAND_TIMEOUT_MS = 60000;
/**
 * Quote one shell word for bash.
 * @param value - the literal word.
 * @returns the single-quoted word.
 */
export declare function q(value: string): string;
/**
 * Classify a failure message by the strerror text it contains.
 * @param message - stderr or an API error message.
 * @returns the errno name, or `EIO` when no known text appears.
 */
export declare function errnoOf(message: string): string;
/** A Node-style system error: `code` carries the errno name, as `node:fs` errors do. */
export interface ErrnoError extends Error {
    code: string;
    syscall: string;
    path: string;
}
/**
 * Build a Node-style errno error.
 * @param code - errno name.
 * @param syscall - the operation, for the message.
 * @param path - the path the operation named.
 * @param detail - the tool's own message.
 * @returns the error.
 */
export declare function errnoError(code: string, syscall: string, path: string, detail: string): ErrnoError;
/** Output of one command. */
export interface CommandResult {
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number;
}
/**
 * Run a bash script in the sandbox. A nonzero exit is returned, not thrown; transport and API failures reject.
 * @param sandbox - the sandbox.
 * @param script - the bash script.
 * @param signal - cancels the request.
 * @returns stdout, stderr and the exit code.
 */
export declare function runScript(sandbox: SandboxLike, script: string, signal?: AbortSignal): Promise<CommandResult>;
/** `stat -c` format producing the fields of {@link RawStat}. */
export declare const STAT_FORMAT = "%d %i %s %.9Y %.9Z %f";
/** Metadata fields one `stat` line carries. */
export interface RawStat {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    /** `st_mode`, type bits included. */
    readonly mode: bigint;
}
/**
 * Parse `<seconds>.<fraction>` into integer nanoseconds.
 * @param text - the timestamp as `stat %.9Y` or `find %T@` prints it.
 * @returns nanoseconds since the epoch.
 */
export declare function parseTimestamp(text: string): bigint;
/**
 * Parse one line of {@link STAT_FORMAT} output.
 * @param line - `dev ino size mtime ctime rawmode-hex`.
 * @returns the parsed fields.
 */
export declare function parseStatLine(line: string): RawStat;
/** The subset of `fs.Stats` / `fs.BigIntStats` the shared file operations read. */
export interface RemoteStats<N extends number | bigint> {
    readonly dev: N;
    readonly ino: N;
    readonly size: N;
    readonly mode: N;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
}
/**
 * Turn parsed metadata into a stats object.
 * @param raw - parsed metadata.
 * @param bigint - whether numeric fields are bigints, as `{ bigint: true }` requests.
 * @returns the stats object.
 */
export declare function toStats(raw: RawStat, bigint: true): RemoteStats<bigint>;
export declare function toStats(raw: RawStat, bigint: false): RemoteStats<number>;
export declare function toStats(raw: RawStat, bigint: boolean): RemoteStats<number> | RemoteStats<bigint>;
/**
 * The version token the shared file operations derive from metadata (`dev:ino:size:mtimeNs:ctimeNs`).
 * @param raw - parsed metadata.
 * @returns the version string.
 */
export declare function versionOf(raw: RawStat): string;
/**
 * The file type of metadata, as the shared file operations name it.
 * @param raw - parsed metadata.
 * @returns `file`, `directory`, `symlink` or `other`.
 */
export declare function typeOf(raw: RawStat): 'file' | 'directory' | 'symlink' | 'other';
/**
 * Decode base64 command output into bytes.
 * @param text - base64 text, whitespace allowed.
 * @returns the bytes.
 */
export declare function fromBase64(text: string): Uint8Array;
/**
 * Split NUL-separated bytes into UTF-8 strings. A trailing NUL ends the last field.
 * @param bytes - the bytes.
 * @returns the fields.
 */
export declare function splitNul(bytes: Uint8Array): string[];
