/**
 * `ctx.spillStore` backed by the Platinum sandbox. When a tool result is too large for the model's context, the
 * harness saves the full text through this store and shows the model a preview plus the saved path. The path is a
 * sandbox path, so the model reads the rest with the same file and shell tools that run there.
 * @module dsh-platinum/spill-store
 */
import { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { SpillStore } from '@deepseek-ai/dsh-spill';
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill';
/** Provider settings. */
export interface Config {
    /** Absolute directory in the sandbox that holds saved results. */
    root: string;
}
/**
 * Make a string safe as one path segment.
 * @param value - the raw segment.
 * @returns letters, digits, dot, dash and underscore only, at most 80 characters, never empty.
 */
export declare function segment(value: string): string;
/** Saves oversized tool results as files in the sandbox. */
export declare class PlatinumSpillStore extends SpillStore {
    readonly config: Config;
    static inject: string[];
    static Config: z<Config>;
    private counter;
    constructor(ctx: Context, config: Config);
    saveText(input: SaveTextSpill): Promise<SpillRef>;
}
export default PlatinumSpillStore;
