/**
 * `ctx.spillStore` backed by the Platinum sandbox. When a tool result is too large for the model's context, the
 * harness saves the full text through this store and shows the model a preview plus the saved path. The path is a
 * sandbox path, so the model reads the rest with the same file and shell tools that run there.
 * @module dsh-platinum/spill-store
 */

import { posix } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SpillLocator, SpillStore } from '@deepseek-ai/dsh-spill'
import type { SaveTextSpill, SpillRef } from '@deepseek-ai/dsh-spill'
import type {} from './service.ts'

/** Provider settings. */
export interface Config {
  /** Absolute directory in the sandbox that holds saved results. */
  root: string
}

/**
 * Make a string safe as one path segment.
 * @param value - the raw segment.
 * @returns letters, digits, dot, dash and underscore only, at most 80 characters, never empty.
 */
export function segment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]+/gu, '_').replace(/^\.+/u, '_').slice(0, 80)
  return cleaned.length === 0 ? '_' : cleaned
}

/** Saves oversized tool results as files in the sandbox. */
export class PlatinumSpillStore extends SpillStore {
  static inject = ['platinum']

  static Config: z<Config> = z.object({
    root: z.string().default('/tmp/dsh-spill').description('Directory in the sandbox for saved tool results.'),
  })

  private counter = 0

  constructor(ctx: Context, readonly config: Config) {
    super(ctx)
    if (!config.root.startsWith('/')) throw new Error('dsh-platinum: spill root must be an absolute path')
  }

  async saveText(input: SaveTextSpill): Promise<SpillRef> {
    const sandbox = await this.ctx.platinum.ready()
    this.counter += 1
    const name = `${Date.now()}-${this.counter}-${segment(input.suggestedName)}`
    const path = posix.join(this.config.root, segment(String(input.owner.sessionId)), name)
    await sandbox.files.write(path, input.content)
    return {
      locator: SpillLocator(path),
      bytes: Buffer.byteLength(input.content, 'utf8'),
      retrievalHint: 'Use read with offset/limit, or search this path with grep in bash.',
    }
  }
}

export default PlatinumSpillStore
