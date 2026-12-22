// oxlint-disable effecttsgo/node-builtin-import -- Portable marker detection runs synchronously at Electron startup before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const PORTABLE_DATA_DIR_NAME = "data";
export const PORTABLE_FLAG_FILE_NAME = "portable.flag";
export const PORTABLE_ENV = "T3CODE_PORTABLE";
export const PORTABLE_DIR_ENV = "T3CODE_PORTABLE_DIR";
export const PORTABLE_PROVIDER_HOME_ENV = "T3CODE_PORTABLE_PROVIDER_HOME";
export const PORTABLE_USER_DATA_DIRNAME = "electron-userdata";
export const PORTABLE_T3_HOME_DIRNAME = "t3-home";
export const PORTABLE_PROVIDER_HOME_DIRNAME = "provider-home";
export const PORTABLE_COMPILE_CACHE_DIRNAME = "compile-cache";

export type PortableActivationReason =
  | "portable-dir-env"
  | "portable-flag-env"
  | "flag-file"
  | "data-dir";

export interface PortableModePaths {
  readonly enabled: true;
  readonly reason: PortableActivationReason;
  readonly rootDir: string;
  readonly userDataDir: string;
  readonly t3HomeDir: string;
  readonly providerHomeDir: string;
  readonly compileCacheDir: string;
}

export type PortableModeState = { readonly enabled: false } | PortableModePaths;

const TRUTHY_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSY_VALUES = new Set(["0", "false", "no", "off"]);

export function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === "string") {
    return direct;
  }
  const upper = name.toUpperCase();
  return Object.entries(env).findLast(([key]) => key.toUpperCase() === upper)?.[1];
}

function trimNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function setEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string, value: string): void {
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key !== name && key.toUpperCase() === upper) {
      delete env[key];
    }
  }
  env[name] = value;
}

function pathModuleForPlatform(platform: NodeJS.Platform): NodePath.PlatformPath {
  return platform === "win32" ? NodePath.win32 : NodePath.posix;
}

function buildPortablePaths(
  rootDir: string,
  reason: PortableActivationReason,
  providerHomeOverride: string | undefined,
  pathApi: Pick<NodePath.PlatformPath, "join" | "resolve">,
): PortableModePaths {
  const resolvedRoot = pathApi.resolve(rootDir);
  return {
    enabled: true,
    reason,
    rootDir: resolvedRoot,
    userDataDir: pathApi.join(resolvedRoot, PORTABLE_USER_DATA_DIRNAME),
    t3HomeDir: pathApi.join(resolvedRoot, PORTABLE_T3_HOME_DIRNAME),
    providerHomeDir: providerHomeOverride
      ? pathApi.resolve(providerHomeOverride)
      : pathApi.join(resolvedRoot, PORTABLE_PROVIDER_HOME_DIRNAME),
    compileCacheDir: pathApi.join(resolvedRoot, PORTABLE_COMPILE_CACHE_DIRNAME),
  };
}

export interface ResolvePortableModeInput {
  readonly env: NodeJS.ProcessEnv;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly platform?: NodeJS.Platform;
  readonly exists: (targetPath: string) => boolean;
  readonly isDirectory: (targetPath: string) => boolean;
}

/**
 * Resolves portable paths purely from environment variables, packaged binary layout, and filesystem probes.
 */
export function resolvePortableMode(input: ResolvePortableModeInput): PortableModeState {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Default platform matches Node host when omitted by callers.
  const pathApi = pathModuleForPlatform(input.platform ?? process.platform);
  const providerHomeOverride = trimNonEmpty(
    readEnvCaseInsensitive(input.env, PORTABLE_PROVIDER_HOME_ENV),
  );
  const explicitPortableDir = trimNonEmpty(readEnvCaseInsensitive(input.env, PORTABLE_DIR_ENV));
  if (explicitPortableDir !== undefined) {
    return buildPortablePaths(
      explicitPortableDir,
      "portable-dir-env",
      providerHomeOverride,
      pathApi,
    );
  }

  const portableFlagEnv = trimNonEmpty(
    readEnvCaseInsensitive(input.env, PORTABLE_ENV),
  )?.toLowerCase();
  if (portableFlagEnv !== undefined && FALSY_VALUES.has(portableFlagEnv)) {
    return { enabled: false };
  }

  const exeDir = pathApi.dirname(pathApi.resolve(input.execPath));
  const exeDataDir = pathApi.join(exeDir, PORTABLE_DATA_DIR_NAME);

  if (portableFlagEnv !== undefined && TRUTHY_VALUES.has(portableFlagEnv)) {
    return buildPortablePaths(exeDataDir, "portable-flag-env", providerHomeOverride, pathApi);
  }

  if (!input.isPackaged) {
    return { enabled: false };
  }

  if (input.exists(pathApi.join(exeDir, PORTABLE_FLAG_FILE_NAME))) {
    return buildPortablePaths(exeDataDir, "flag-file", providerHomeOverride, pathApi);
  }

  if (input.isDirectory(exeDataDir)) {
    return buildPortablePaths(exeDataDir, "data-dir", providerHomeOverride, pathApi);
  }

  return { enabled: false };
}

export function isPortableModeEnv(env: NodeJS.ProcessEnv): boolean {
  if (trimNonEmpty(readEnvCaseInsensitive(env, PORTABLE_DIR_ENV)) !== undefined) {
    return true;
  }
  const flag = trimNonEmpty(readEnvCaseInsensitive(env, PORTABLE_ENV))?.toLowerCase();
  if (flag !== undefined && FALSY_VALUES.has(flag)) {
    return false;
  }
  if (trimNonEmpty(readEnvCaseInsensitive(env, PORTABLE_PROVIDER_HOME_ENV)) !== undefined) {
    return true;
  }
  return flag !== undefined && TRUTHY_VALUES.has(flag);
}

const HOST_USAGE_DIRECTORY_ENV_KEYS = new Set([
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "OPENCODE_DATA_DIR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "ANTIGRAVITY_DATA_DIR",
  "GEMINI_CLI_HOME",
  "MUSE_HOME",
]);

export function resolvePortableRootDir(
  env: NodeJS.ProcessEnv,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Default platform matches Node host when omitted.
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const portableDir = trimNonEmpty(readEnvCaseInsensitive(env, PORTABLE_DIR_ENV));
  return portableDir === undefined
    ? undefined
    : pathModuleForPlatform(platform).resolve(portableDir);
}

export function stripHostUsageDirectoryEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (HOST_USAGE_DIRECTORY_ENV_KEYS.has(key.toUpperCase())) continue;
    next[key] = value;
  }
  return next;
}

export function isPathWithinAnyRoot(
  targetPath: string,
  roots: ReadonlyArray<string>,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Default platform matches Node host when omitted.
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (roots.length === 0) return false;
  const pathApi = pathModuleForPlatform(platform);
  const normalize = (value: string) => {
    const stripped = platform === "win32" && value.startsWith("\\\\?\\") ? value.slice(4) : value;
    const resolved = pathApi.resolve(stripped);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const candidate = normalize(targetPath);
  return roots.some((root) => {
    const base = normalize(root);
    const relative = pathApi.relative(base, candidate);
    return (
      relative === "" ||
      (relative !== ".." &&
        !relative.startsWith(`..${pathApi.sep}`) &&
        !pathApi.isAbsolute(relative))
    );
  });
}

export function resolvePortableProviderHome(
  env: NodeJS.ProcessEnv,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Default platform matches Node host when omitted.
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pathApi = pathModuleForPlatform(platform);
  const explicitProviderHome = trimNonEmpty(
    readEnvCaseInsensitive(env, PORTABLE_PROVIDER_HOME_ENV),
  );
  if (explicitProviderHome !== undefined) {
    return pathApi.resolve(explicitProviderHome);
  }
  const portableDir = trimNonEmpty(readEnvCaseInsensitive(env, PORTABLE_DIR_ENV));
  if (portableDir !== undefined) {
    return pathApi.join(pathApi.resolve(portableDir), PORTABLE_PROVIDER_HOME_DIRNAME);
  }
  return undefined;
}

export function applyPortableModeToProcessEnv(
  env: NodeJS.ProcessEnv,
  state: PortableModeState,
): void {
  if (!state.enabled) {
    return;
  }
  setEnvCaseInsensitive(env, PORTABLE_DIR_ENV, state.rootDir);
  setEnvCaseInsensitive(env, PORTABLE_PROVIDER_HOME_ENV, state.providerHomeDir);
  setEnvCaseInsensitive(env, "T3CODE_HOME", state.t3HomeDir);
  setEnvCaseInsensitive(env, "T3CODE_DISABLE_AUTO_UPDATE", "1");
}

function safeExistsSync(targetPath: string): boolean {
  try {
    return NodeFS.existsSync(targetPath);
  } catch {
    return false;
  }
}

function safeIsDirectorySync(targetPath: string): boolean {
  try {
    return NodeFS.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Synchronously resolves portable mode from live disk markers at Electron startup.
 */
export function resolvePortableModeFromDisk(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly isPackaged: boolean;
  readonly execPath: string;
  readonly platform?: NodeJS.Platform;
}): PortableModeState {
  return resolvePortableMode({
    ...input,
    exists: safeExistsSync,
    isDirectory: safeIsDirectorySync,
  });
}
