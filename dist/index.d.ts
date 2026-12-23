/**
 * Platinum sandbox providers for DeepSeek Harness. The bundle patch (`cordis.patch.yml`) mounts them; each row
 * loads one of the `dsh-platinum/<name>` entries.
 * @module dsh-platinum
 */
export { PlatinumSandbox, DEFAULT_API_URL } from './service.ts';
export type { Config as SandboxConfig, SandboxFactory } from './service.ts';
export { PlatinumFileSystem } from './fs.ts';
export type { Config as FileSystemConfig } from './fs.ts';
export { PlatinumShellExecutor, ENV_OVERRIDES, clampTimeout, commandArgv } from './shell.ts';
export type { Config as ShellConfig } from './shell.ts';
export { PlatinumSpillStore } from './spill-store.ts';
export type { Config as SpillStoreConfig } from './spill-store.ts';
export type { SandboxLike, ProcessLike, ProcessEvent } from './sandbox-api.ts';
