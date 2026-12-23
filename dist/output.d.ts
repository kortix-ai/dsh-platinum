/**
 * Bounded capture of one process output stream, addressed by whole-stream byte offsets.
 * @module dsh-platinum/output
 */
import type { SubprocessOutputRead, SubprocessOutputReader } from '@deepseek-ai/dsh-subprocess';
/**
 * Keeps the last `maxBytes` bytes of a stream. Offsets count every byte the process wrote, including bytes that
 * were never received (a gap in the sandbox's output ring) or were dropped from the head to stay within the cap.
 */
export declare class OutputBuffer implements SubprocessOutputReader {
    private readonly maxBytes;
    private chunks;
    private retained;
    /** Whole-stream offset of the first retained byte. */
    private start;
    /** Whole-stream offset after the last received byte. */
    private end;
    constructor(maxBytes: number);
    /** Whole-stream offset after the last received byte. */
    get length(): number;
    /** Whether bytes before the retained window were lost. */
    get truncated(): boolean;
    /**
     * Append bytes that start at whole-stream offset `at`. A start past the current end records a gap: the retained
     * window restarts there, since it must stay contiguous.
     * @param data - the bytes.
     * @param at - their whole-stream start offset; defaults to the current end.
     */
    append(data: Uint8Array, at?: number): void;
    private bytesFrom;
    readFrom(fromByte: number): SubprocessOutputRead;
}
