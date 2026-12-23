/**
 * Platinum sandbox providers for DeepSeek Harness. The bundle patch (`cordis.patch.yml`) mounts them; each row
 * loads one of the `dsh-platinum/<name>` entries.
 * @module dsh-platinum
 */
export { PlatinumSandbox, DEFAULT_API_URL } from "./service.js";
export { PlatinumFileSystem } from "./fs.js";
export { PlatinumShellExecutor, ENV_OVERRIDES, clampTimeout, commandArgv } from "./shell.js";
export { PlatinumSpillStore } from "./spill-store.js";
//# sourceMappingURL=index.js.map