// oxlint-disable-next-line effecttsgo/node-builtin-import -- Non-Effect async lock/staging helpers use randomUUID.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import type { AntigravityAuthMethod, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "./Drivers/AntigravitySkills.ts";

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";
export const ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE =
  "Sign in to Antigravity in Settings before you continue.";

const maxAuthorizationUrlLength = 16_384;
const maxBrowserHelperLineLength =
  Math.max(ANTIGRAVITY_AUTH_BROWSER_MARKER.length, ANTIGRAVITY_AUTH_STDOUT_PREFIX.length) +
  maxAuthorizationUrlLength +
  2;
const maxStdoutLineBytes = 16 * 1024 * 1024;
const authPrefixBytes = new TextEncoder().encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
const decodeUrl = Schema.decodeUnknownEffect(Schema.URLFromString);
const decodeBrowserHelperUrl = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const ProfileSettingsFile = Schema.Struct({
  auth: Schema.Struct({ type: Schema.String }),
  gcp: Schema.optional(
    Schema.Struct({
      project: Schema.optional(Schema.String),
      location: Schema.optional(Schema.String),
    }),
  ),
});
const encodeProfileSettings = Schema.encodeSync(Schema.fromJsonString(ProfileSettingsFile));
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

// Python splits BROWSER on path separators before parsing quotes. Exit 0 on EPIPE to prevent browser fallback after cancellation.
const browserHelperSource =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;
const browserPreflightUrl = "https://example.invalid/t3-antigravity-browser-preflight";

const removedEnvironmentKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  // An inherited pipe whose owner exited makes Electron-as-Node print Crashpad errors to stderr.
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export interface AntigravityProfile {
  readonly platform: NodeJS.Platform;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly tokenPath: string;
  readonly browserCommand: string;
  readonly caBundlePath?: string;
  readonly sharedSessionsReady?: boolean;
}

const verifiedBrowserPreflights = new Set<string>();

export interface AntigravityAuthConfig {
  readonly authMethod: AntigravityAuthMethod;
  readonly apiKey: string;
  readonly gcpProject: string;
  readonly gcpLocation: string;
}

const ANTIGRAVITY_PERSONAL_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

export function antigravityAuthUsesBrowser(authMethod: AntigravityAuthMethod): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

export function antigravityAuthLabel(authMethod: AntigravityAuthMethod): string {
  switch (authMethod) {
    case "oauth-personal":
      return "Google account";
    case "oauth-business":
      return "Gemini Enterprise";
    case "gemini-api-key":
      return "Gemini API key";
    case "agent-platform":
      return "Agent Platform";
  }
}

export function antigravityAuthConfigIssue(auth: AntigravityAuthConfig): string | null {
  switch (auth.authMethod) {
    case "oauth-personal":
      return null;
    case "oauth-business":
      return auth.gcpProject && auth.gcpLocation
        ? null
        : "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.";
    case "gemini-api-key":
      return auth.apiKey ? null : "Enter a Gemini API key in the Antigravity provider settings.";
    case "agent-platform":
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : "Agent Platform needs an API key, or a GCP project and location, in the Antigravity provider settings.";
  }
}

/**
 * `auth.type` names the selected method so a native logout clears only that method's credentials
 * instead of every stored token. Never holds a credential.
 */
function antigravityProfileSettings(auth: AntigravityAuthConfig): string {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  return `${encodeProfileSettings({
    auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  })}\n`;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

function authSupportError(detail: string) {
  return new AcpErrors.AcpTransportError({ detail, cause: undefined });
}

// The 1.5 CLI answers `authenticate` with this internal error when it has no sign-in and no display.
const NATIVE_CLI_NO_BROWSER_PREFIX = "No browser is available here";

export function isAntigravitySignInRequiredError(error: unknown): boolean {
  return (
    (isAcpRequestError(error) &&
      (error.code === -32000 ||
        (error.code === -32603 && error.errorMessage.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX)))) ||
    (isAcpTransportError(error) && error.detail === ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)
  );
}

export interface AntigravityInstanceDirectories {
  readonly profile: string;
  /** Per-process temp folders from earlier releases; the driver only sweeps leftovers here. */
  readonly runtimeTemp: string;
}

/** Hashes the instance ID so case-only differences stay separate on case-insensitive filesystems. */
export const resolveAntigravityInstanceDirectories = Effect.fn(
  "resolveAntigravityInstanceDirectories",
)(function* (stateDir: string, instanceId: ProviderInstanceId) {
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const key = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(instanceId)));
  return {
    profile: path.join(stateDir, "providers", "antigravity", key),
    runtimeTemp: path.join(stateDir, "antigravity-tmp", key.slice(0, 12)),
  } satisfies AntigravityInstanceDirectories;
});

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function antigravityEnvironment(
  profile: AntigravityProfile,
  baseEnv: NodeJS.ProcessEnv,
  auth: AntigravityAuthConfig,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    // Windows treats environment keys as case-insensitive. Remove aliases too.
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  // Put the GCP pair in settings.json because GOOGLE_API_KEY takes precedence in the environment.
  const credential =
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? { GEMINI_API_KEY: auth.apiKey }
      : auth.authMethod === "agent-platform" && auth.apiKey
        ? { GOOGLE_API_KEY: auth.apiKey }
        : {};
  return {
    ...environment,
    ...credential,
    ...(profile.caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: profile.caBundlePath }
      : {}),
    // The 1.5 CLI ignores AGY_ACP_FORCE_FILE_STORAGE and keeps Google sign-ins in one OS keyring
    // entry for every profile, unless it believes it runs over SSH. Sign-in then uses `--login`.
    ...(auth.authMethod === "oauth-personal"
      ? { SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0" }
      : {}),
    GEMINI_HOME: profile.geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: profile.browserCommand,
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
  };
}

/** Bundled Python may look for certificates at paths absent on this Linux distribution. */
export const resolveAntigravityCaBundle = Effect.fn("resolveAntigravityCaBundle")(function* (
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
) {
  if (platform !== "linux") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Relative paths would resolve differently when the agent runs in the project directory.
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (
      candidate &&
      path.isAbsolute(candidate) &&
      (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return candidate;
    }
  }
  return undefined;
});

/**
 * `agy usage` ignores GEMINI_HOME and reads its sign-in under `$HOME/.gemini`, so `home` points it
 * at a private copy of the instance's token. Without `home` the CLI reads the sign-in it stores
 * itself: macOS finds the Keychain through the real HOME.
 */
export function antigravityUsageEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  home: string | undefined,
  caBundlePath: string | undefined,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  return {
    ...environment,
    ...(caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: caBundlePath }
      : {}),
    ...(home === undefined
      ? {}
      : { HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" }),
    // Keep the older storage hint for runtimes that predate AGY_CLI_FORCE_FILE_TOKEN_STORAGE.
    SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

class AntigravitySkillLinkError extends Schema.TaggedError<AntigravitySkillLinkError>()(
  "AntigravitySkillLinkError",
  { link: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not link Antigravity user configuration at ${this.link}.`;
  }
}

const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "skills.json"],
  ["config", "mcp_config.json"],
] as const;

/** Private GEMINI_HOME isolates credentials and hooks; link global skills, rules and MCP servers from the real ~/.gemini. */
const linkAntigravityUserConfig = Effect.fn("linkAntigravityUserConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform: NodeJS.Platform;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userGemini = path.join(input.userHome, ".gemini");
  const links = antigravityUserSkillDirectories(path, input.profileDirectory);
  const targets = antigravityUserSkillDirectories(path, userGemini);
  const directoryType = input.platform === "win32" ? "junction" : "dir";
  for (const [link, target, type] of [
    [links[0], targets[0], directoryType],
    [links[1], targets[1], directoryType],
    [
      path.join(input.profileDirectory, "config", "rules"),
      path.join(userGemini, "config", "rules"),
      directoryType,
    ],
    // File symlinks need elevation or Developer Mode on Windows, so config files are copied there.
    ...(input.platform === "win32"
      ? []
      : antigravityUserConfigFiles.map(
          (segments) =>
            [
              path.join(input.profileDirectory, ...segments),
              path.join(userGemini, ...segments),
              "file",
            ] as const,
        )),
  ] as const) {
    yield* Effect.gen(function* () {
      // The harness creates these folders itself, and mkdir fails on a dangling link.
      if (!(yield* fs.exists(target))) {
        const linked = yield* fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (linked) yield* fs.remove(link);
        return;
      }
      const existing = yield* fs.readLink(link).pipe(
        Effect.map((value): string | undefined => path.resolve(path.dirname(link), value)),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        // An empty folder or file is the harness's placeholder from a launch without the link
        // (the CLI writes a 0-byte mcp_config.json). rmdir refuses a non-empty folder.
        Effect.catch((error) =>
          Effect.tryPromise({
            try: async () => {
              const info = await NodeFSP.lstat(link);
              if (info.isFile() && info.size === 0) return NodeFSP.unlink(link);
              return NodeFSP.rmdir(link);
            },
            catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
          }).pipe(
            Effect.as(undefined),
            Effect.mapError(() => error),
          ),
        ),
      );
      if (existing === target) return;
      if (existing !== undefined) {
        yield* fs.remove(link);
      }
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(target, link, type),
        catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Antigravity user configuration is not linked into the profile.", {
          link,
          target,
          error,
        }),
      ),
    );
  }
});

const RuleCopiesJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeRuleCopies = Schema.decodeUnknownOption(RuleCopiesJson);
const encodeRuleCopies = Schema.encodeSync(RuleCopiesJson);

/** Copies refresh each launch; the recorded copy keeps a file the profile owns or edited untouched. */
const copyAntigravityUserConfigFiles = Effect.fn("copyAntigravityUserConfigFiles")(
  function* (input: {
    readonly profileDirectory: string;
    readonly userHome: string;
  }): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(input.profileDirectory, ".t3-rule-copies.json");
    const readOptional = (file: string) =>
      fs.readFileString(file).pipe(Effect.orElseSucceed((): string | undefined => undefined));
    const manifestText = yield* readOptional(manifestPath);
    const copies: Record<string, string> = {
      ...Option.getOrElse(decodeRuleCopies(manifestText), () => ({})),
    };
    for (const segments of antigravityUserConfigFiles) {
      const key = segments.join("/");
      const link = path.join(input.profileDirectory, ...segments);
      const target = path.join(input.userHome, ".gemini", ...segments);
      yield* Effect.gen(function* () {
        const current = yield* readOptional(link);
        if (current !== undefined && current !== "" && current !== copies[key]) {
          delete copies[key];
          return;
        }
        const source = yield* readOptional(target);
        if (source === undefined) {
          if (current !== undefined) yield* fs.remove(link);
          delete copies[key];
          return;
        }
        yield* fs.makeDirectory(path.dirname(link), { recursive: true });
        yield* fs.writeFileString(link, source);
        copies[key] = source;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity user configuration is not copied into the profile.", {
            link,
            target,
            error,
          }),
        ),
      );
    }
    yield* fs
      .writeFileString(manifestPath, encodeRuleCopies(copies))
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Antigravity rule copy record could not be written.", { error }),
        ),
      );
  },
);

export const ANTIGRAVITY_SHARED_SESSION_DIRS = ["conversations", "brain", "annotations"] as const;

const SQLITE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

function sqliteGroupBase(fileName: string): string | undefined {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".db") || lower.endsWith(".sqlite") || lower.endsWith(".sqlite3")) {
    return fileName;
  }
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      const base = fileName.slice(0, -suffix.length);
      const baseLower = base.toLowerCase();
      if (
        baseLower.endsWith(".db") ||
        baseLower.endsWith(".sqlite") ||
        baseLower.endsWith(".sqlite3")
      ) {
        return base;
      }
    }
  }
  return undefined;
}

async function snapshotDirStats(
  dirPath: string,
  join: (...segments: string[]) => string,
  prefix = "",
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const entries = await NodeFSP.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const child = await snapshotDirStats(full, join, rel);
      for (const [k, v] of child) result.set(k, v);
    } else if (entry.isFile()) {
      const st = await NodeFSP.stat(full);
      result.set(rel, `${st.size}:${st.mtimeMs}`);
    } else {
      result.set(rel, "special");
    }
  }
  return result;
}

const FILE_COMPARE_CHUNK_BYTES = 64 * 1024;

async function filesHaveSameContents(a: string, b: string): Promise<boolean> {
  const [statA, statB] = await Promise.all([NodeFSP.stat(a), NodeFSP.stat(b)]);
  if (statA.size !== statB.size) return false;
  if (statA.size === 0) return true;
  const handleA = await NodeFSP.open(a, "r");
  try {
    const handleB = await NodeFSP.open(b, "r");
    try {
      const bufA = Buffer.allocUnsafe(Math.min(FILE_COMPARE_CHUNK_BYTES, statA.size));
      const bufB = Buffer.allocUnsafe(bufA.length);
      let offset = 0;
      while (offset < statA.size) {
        const toRead = Math.min(bufA.length, statA.size - offset);
        const [resA, resB] = await Promise.all([
          handleA.read(bufA, 0, toRead, offset),
          handleB.read(bufB, 0, toRead, offset),
        ]);
        if (resA.bytesRead !== resB.bytesRead || resA.bytesRead === 0) return false;
        if (!bufA.subarray(0, resA.bytesRead).equals(bufB.subarray(0, resB.bytesRead))) {
          return false;
        }
        offset += resA.bytesRead;
      }
      return true;
    } finally {
      await handleB.close().catch(() => undefined);
    }
  } finally {
    await handleA.close().catch(() => undefined);
  }
}

async function copyFileExclusiveSafe(
  source: string,
  target: string,
): Promise<"copied" | "identical" | "conflict"> {
  try {
    await NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
    return "copied";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      return (await filesHaveSameContents(source, target)) ? "identical" : "conflict";
    }
    throw error;
  }
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.tmp-${NodeCrypto.randomUUID()}`;
  await NodeFSP.writeFile(tempPath, content, { mode: 0o600 });
  try {
    await NodeFSP.rename(tempPath, filePath);
  } catch (error) {
    await NodeFSP.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function mergeDirectoryExclusive(
  sourceDir: string,
  targetDir: string,
  join: (...segments: string[]) => string,
): Promise<{ readonly hadConflict: boolean; readonly hasUnresolvedDatabase: boolean }> {
  await NodeFSP.mkdir(targetDir, { recursive: true, mode: 0o700 });
  // Recover leftover journals before removing staging dirs, only inside targetDir.
  const initialTargetEntries = await NodeFSP.readdir(targetDir, { withFileTypes: true }).catch(
    () => [],
  );
  const resolvedTargetDir = await NodeFSP.realpath(targetDir).catch(() => targetDir);
  for (const targetEntry of initialTargetEntries) {
    if (
      targetEntry.isFile() &&
      targetEntry.name.startsWith(".migrate-journal-") &&
      targetEntry.name.endsWith(".json")
    ) {
      const journalPath = join(targetDir, targetEntry.name);
      const journalBase = targetEntry.name.slice(".migrate-journal-".length, -".json".length);
      try {
        const raw = await NodeFSP.readFile(journalPath, "utf8");
        const journal = JSON.parse(raw) as {
          readonly phase?: unknown;
          readonly moved?: ReadonlyArray<{
            readonly dst?: unknown;
            readonly fromStaging?: unknown;
          }>;
        };
        if (journal.phase !== "committed" && Array.isArray(journal.moved)) {
          for (const item of journal.moved) {
            if (typeof item?.dst !== "string" || typeof item?.fromStaging !== "string") continue;
            const dstName = item.dst.split(/[\\/]/).at(-1) ?? "";
            if (sqliteGroupBase(dstName) !== journalBase) continue;
            const resolvedDstParent = await NodeFSP.realpath(join(item.dst, "..")).catch(
              () => undefined,
            );
            if (resolvedDstParent !== resolvedTargetDir) continue;
            const stagingDir = join(item.fromStaging, "..");
            const stagingName = stagingDir.split(/[\\/]/).at(-1) ?? "";
            if (!stagingName.startsWith(`.staging-${journalBase}-`)) continue;
            const resolvedStagingParent = await NodeFSP.realpath(join(stagingDir, "..")).catch(
              () => undefined,
            );
            if (resolvedStagingParent !== resolvedTargetDir) continue;
            const stagingStillExists =
              (await NodeFSP.lstat(item.fromStaging).catch(() => undefined)) !== undefined;
            if (!stagingStillExists) {
              await NodeFSP.unlink(item.dst).catch(() => undefined);
            }
          }
        }
      } catch {
        // Ignore malformed journal and remove it below so retry can proceed cleanly.
      }
      await NodeFSP.unlink(journalPath).catch(() => undefined);
    }
  }
  for (const targetEntry of initialTargetEntries) {
    if (targetEntry.isDirectory() && targetEntry.name.startsWith(".staging-")) {
      await NodeFSP.rm(join(targetDir, targetEntry.name), { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }
  const entries = await NodeFSP.readdir(sourceDir, { withFileTypes: true });
  let hadConflict = false;
  let hasUnresolvedDatabase = false;

  const sqliteGroups = new Map<string, Array<NodeFS.Dirent>>();
  const regularEntries: Array<NodeFS.Dirent> = [];
  for (const entry of entries) {
    if (entry.isFile()) {
      const base = sqliteGroupBase(entry.name);
      if (base !== undefined) {
        const group = sqliteGroups.get(base) ?? [];
        group.push(entry);
        sqliteGroups.set(base, group);
        continue;
      }
    }
    regularEntries.push(entry);
  }

  // Copy each SQLite DB + its WAL/SHM/journal sidecars via a staging directory so a crash cannot expose a partial group.
  for (const [base, groupEntries] of sqliteGroups) {
    const hasMainDatabase = groupEntries.some((entry) => entry.name === base);
    if (!hasMainDatabase) {
      hadConflict = true;
      hasUnresolvedDatabase = true;
      continue;
    }
    const candidateNames = [base, ...SQLITE_SIDECAR_SUFFIXES.map((suffix) => `${base}${suffix}`)];
    const sourceNames = new Set(groupEntries.map((entry) => entry.name));
    const existingTargetNames = new Set<string>();
    let targetHasNonRegularFile = false;
    for (const candidateName of candidateNames) {
      const targetInfo = await NodeFSP.lstat(join(targetDir, candidateName)).catch(() => undefined);
      if (targetInfo !== undefined) {
        if (targetInfo.isSymbolicLink() || !targetInfo.isFile()) {
          targetHasNonRegularFile = true;
          break;
        }
        existingTargetNames.add(candidateName);
      }
    }
    if (targetHasNonRegularFile) {
      hadConflict = true;
      hasUnresolvedDatabase = true;
      continue;
    }
    if (existingTargetNames.size > 0) {
      // Idempotent retry: treat the group as already migrated if both sides have the exact same members and bytes.
      const sameMemberSet =
        existingTargetNames.size === sourceNames.size &&
        [...sourceNames].every((name) => existingTargetNames.has(name));
      let allIdentical = sameMemberSet;
      if (allIdentical) {
        for (const entry of groupEntries) {
          const identical = await filesHaveSameContents(
            join(sourceDir, entry.name),
            join(targetDir, entry.name),
          ).catch(() => false);
          if (!identical) {
            allIdentical = false;
            break;
          }
        }
      }
      if (allIdentical) {
        continue;
      }
      hadConflict = true;
      hasUnresolvedDatabase = true;
      continue;
    }
    const stagingDir = join(targetDir, `.staging-${base}-${NodeCrypto.randomUUID()}`);
    const journalPath = join(targetDir, `.migrate-journal-${base}.json`);
    const copiedTargets: Array<string> = [];
    const movedJournal: Array<{ readonly dst: string; readonly fromStaging: string }> = [];
    let committed = false;
    try {
      await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });
      const beforeStats = new Map<string, { readonly size: number; readonly mtimeMs: number }>();
      for (const entry of groupEntries) {
        const src = join(sourceDir, entry.name);
        const st = await NodeFSP.stat(src);
        beforeStats.set(entry.name, { size: st.size, mtimeMs: st.mtimeMs });
        const staged = join(stagingDir, entry.name);
        await NodeFSP.copyFile(src, staged, NodeFS.constants.COPYFILE_EXCL);
      }
      // Abort if any source file or sidecar changed while copying (active writer detected).
      let sourceChanged = false;
      const afterNames = (await NodeFSP.readdir(sourceDir).catch(() => [])).filter(
        (name) => sqliteGroupBase(name) === base,
      );
      if (afterNames.length !== beforeStats.size) {
        sourceChanged = true;
      } else {
        for (const [name, prev] of beforeStats) {
          const st = await NodeFSP.stat(join(sourceDir, name)).catch(() => undefined);
          if (st === undefined || st.size !== prev.size || st.mtimeMs !== prev.mtimeMs) {
            sourceChanged = true;
            break;
          }
        }
      }
      if (sourceChanged) {
        hadConflict = true;
        hasUnresolvedDatabase = true;
        continue;
      }
      const stagedMainPath = join(stagingDir, base);
      const mainStats = await NodeFSP.stat(stagedMainPath);
      const lowerBase = base.toLowerCase();
      const isMainDbExtension =
        lowerBase.endsWith(".db") ||
        lowerBase.endsWith(".sqlite") ||
        lowerBase.endsWith(".sqlite3");
      const headerBuf = await NodeFSP.open(stagedMainPath, "r").then(async (fh) => {
        try {
          const buf = Buffer.alloc(16);
          const { bytesRead } = await fh.read(buf, 0, 16, 0);
          return buf.subarray(0, bytesRead);
        } finally {
          await fh.close();
        }
      });
      const hasSqliteHeader = headerBuf.toString("utf8") === "SQLite format 3\0";
      if (isMainDbExtension && mainStats.size > 0 && !hasSqliteHeader) {
        hadConflict = true;
        hasUnresolvedDatabase = true;
        continue;
      }
      if (hasSqliteHeader) {
        let quickCheckOk = false;
        try {
          const nodeSqlite = (await import("node:sqlite")) as typeof import("node:sqlite");
          const db = new nodeSqlite.DatabaseSync(stagedMainPath, { readOnly: true });
          try {
            const row = db.prepare("PRAGMA quick_check").get() as
              | { readonly quick_check?: string }
              | undefined;
            quickCheckOk = row?.quick_check === "ok";
          } finally {
            db.close();
          }
        } catch {
          quickCheckOk = false;
        }
        if (!quickCheckOk) {
          hadConflict = true;
          hasUnresolvedDatabase = true;
          continue;
        }
      }
      // Re-verify source metadata immediately before cutover so backups are kept if anything changed.
      let cutoverSourceChanged = false;
      const cutoverNames = (await NodeFSP.readdir(sourceDir).catch(() => [])).filter(
        (name) => sqliteGroupBase(name) === base,
      );
      if (cutoverNames.length !== beforeStats.size) {
        cutoverSourceChanged = true;
      } else {
        for (const [name, prev] of beforeStats) {
          const st = await NodeFSP.stat(join(sourceDir, name)).catch(() => undefined);
          if (st === undefined || st.size !== prev.size || st.mtimeMs !== prev.mtimeMs) {
            cutoverSourceChanged = true;
            break;
          }
        }
      }
      if (cutoverSourceChanged) {
        hadConflict = true;
        hasUnresolvedDatabase = true;
        continue;
      }
      // Write the journal atomically before renaming any staged file into targetDir.
      await writeFileAtomic(
        journalPath,
        JSON.stringify({ phase: "renaming", moved: movedJournal }),
      );
      // Move sidecars first and main DB file last so an incomplete DB is never visible.
      const ordered = [
        ...groupEntries.filter((entry) => entry.name !== base),
        ...groupEntries.filter((entry) => entry.name === base),
      ];
      for (const entry of ordered) {
        const staged = join(stagingDir, entry.name);
        const dst = join(targetDir, entry.name);
        movedJournal.push({ dst, fromStaging: staged });
        await writeFileAtomic(
          journalPath,
          JSON.stringify({ phase: "renaming", moved: movedJournal }),
        );
        await NodeFSP.rename(staged, dst);
        copiedTargets.push(dst);
      }
      await writeFileAtomic(
        journalPath,
        JSON.stringify({ phase: "committed", moved: movedJournal }),
      );
      committed = true;
      const journalUnlinked = await NodeFSP.unlink(journalPath)
        .then(() => true)
        .catch(() => false);
      if (!journalUnlinked) {
        hadConflict = true;
      }
    } catch (error) {
      if (!committed) {
        await Promise.all(copiedTargets.map((dst) => NodeFSP.unlink(dst).catch(() => undefined)));
        await NodeFSP.unlink(journalPath).catch(() => undefined);
      }
      throw error;
    } finally {
      await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  for (const entry of regularEntries) {
    const src = join(sourceDir, entry.name);
    const dst = join(targetDir, entry.name);
    if (entry.isSymbolicLink()) {
      hadConflict = true;
      continue;
    }
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".staging-")) {
        // Never delete entries from sourceDir; mark conflict so the backup preserves it.
        hadConflict = true;
        continue;
      }
      const dstInfo = await NodeFSP.lstat(dst).catch(() => undefined);
      if (dstInfo !== undefined && (dstInfo.isSymbolicLink() || !dstInfo.isDirectory())) {
        hadConflict = true;
        continue;
      }
      const child = await mergeDirectoryExclusive(src, dst, join);
      if (child.hadConflict) hadConflict = true;
      if (child.hasUnresolvedDatabase) hasUnresolvedDatabase = true;
      continue;
    }
    if (entry.isFile()) {
      const dstInfo = await NodeFSP.lstat(dst).catch(() => undefined);
      if (dstInfo !== undefined && dstInfo.isSymbolicLink()) {
        hadConflict = true;
        continue;
      }
      const outcome = await copyFileExclusiveSafe(src, dst);
      if (outcome === "conflict") {
        hadConflict = true;
        if (entry.name.toLowerCase().endsWith(".pb")) {
          hasUnresolvedDatabase = true;
        }
      }
    }
  }

  return { hadConflict, hasUnresolvedDatabase };
}

const STALE_MIGRATION_LOCK_MS = 60_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

async function isStaleMigrationLock(lockPath: string): Promise<boolean> {
  try {
    const raw = await NodeFSP.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: unknown; createdAtMs?: unknown };
    // Never steal a lock held by a process that is still alive, regardless of age.
    if (typeof parsed.pid === "number") {
      return !isProcessAlive(parsed.pid);
    }
    if (
      typeof parsed.createdAtMs === "number" &&
      // oxlint-disable-next-line effecttsgo/global-date -- Runs inside non-Effect async lock helper.
      Date.now() - parsed.createdAtMs > STALE_MIGRATION_LOCK_MS
    ) {
      return true;
    }
    return false;
  } catch {
    const stat = await NodeFSP.lstat(lockPath).catch(() => undefined);
    if (stat === undefined) return true;
    // oxlint-disable-next-line effecttsgo/global-date -- Runs inside non-Effect async lock helper.
    return Date.now() - stat.mtimeMs > STALE_MIGRATION_LOCK_MS;
  }
}

async function tryReclaimStaleLock(lockPath: string): Promise<void> {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimToken = NodeCrypto.randomUUID();
  let reclaimHandle: NodeFSP.FileHandle | undefined;
  try {
    reclaimHandle = await NodeFSP.open(reclaimPath, "wx");
    try {
      await reclaimHandle.writeFile(
        // oxlint-disable-next-line effecttsgo/global-date -- Runs inside non-Effect async lock helper.
        JSON.stringify({ pid: process.pid, ownerToken: reclaimToken, createdAtMs: Date.now() }),
      );
    } catch (writeError) {
      await reclaimHandle.close().catch(() => undefined);
      reclaimHandle = undefined;
      await NodeFSP.unlink(reclaimPath).catch(() => undefined);
      throw writeError;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      // Clear only a dead-PID reclaim lock, or an empty/corrupt reclaim lock older than the stale threshold.
      try {
        const raw = await NodeFSP.readFile(reclaimPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown };
        if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
          await NodeFSP.unlink(reclaimPath).catch(() => undefined);
        }
      } catch {
        const stat = await NodeFSP.lstat(reclaimPath).catch(() => undefined);
        // oxlint-disable-next-line effecttsgo/global-date -- Runs inside non-Effect async lock helper.
        if (stat !== undefined && Date.now() - stat.mtimeMs > STALE_MIGRATION_LOCK_MS) {
          await NodeFSP.unlink(reclaimPath).catch(() => undefined);
        }
      }
    }
    return;
  }
  try {
    // Re-verify staleness inside the exclusive reclaim guard so a freshly acquired lock is never unlinked.
    if (await isStaleMigrationLock(lockPath)) {
      await NodeFSP.unlink(lockPath).catch(() => undefined);
    }
  } finally {
    await reclaimHandle.close().catch(() => undefined);
    try {
      const raw = await NodeFSP.readFile(reclaimPath, "utf8");
      const parsed = JSON.parse(raw) as { ownerToken?: unknown };
      if (parsed.ownerToken === reclaimToken) {
        await NodeFSP.unlink(reclaimPath).catch(() => undefined);
      }
    } catch {
      // Already removed or replaced.
    }
  }
}

async function withSharedMigrationLock<A>(
  sharedSessionsDirectory: string,
  lockPath: string,
  run: () => Promise<A>,
  maxAttempts = 50,
): Promise<{ readonly acquired: true; readonly value: A } | { readonly acquired: false }> {
  await NodeFSP.mkdir(sharedSessionsDirectory, { recursive: true, mode: 0o700 });
  const rootInfo = await NodeFSP.lstat(sharedSessionsDirectory).catch(() => undefined);
  if (rootInfo === undefined || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { acquired: false };
  }
  const ownerToken = NodeCrypto.randomUUID();
  let handle: NodeFSP.FileHandle | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      handle = await NodeFSP.open(lockPath, "wx");
      try {
        await handle.writeFile(
          // oxlint-disable-next-line effecttsgo/global-date -- Runs inside non-Effect async lock helper.
          JSON.stringify({ pid: process.pid, ownerToken, createdAtMs: Date.now() }),
        );
      } catch (writeError) {
        await handle.close().catch(() => undefined);
        handle = undefined;
        await NodeFSP.unlink(lockPath).catch(() => undefined);
        throw writeError;
      }
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw error;
      if (await isStaleMigrationLock(lockPath)) {
        await tryReclaimStaleLock(lockPath);
        continue;
      }
      // oxlint-disable-next-line effecttsgo/global-timers -- Runs inside non-Effect async lock retry loop.
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  if (handle === undefined) return { acquired: false };
  try {
    return { acquired: true, value: await run() };
  } finally {
    await handle.close().catch(() => undefined);
    try {
      const currentRaw = await NodeFSP.readFile(lockPath, "utf8");
      const current = JSON.parse(currentRaw) as { ownerToken?: unknown };
      if (current.ownerToken === ownerToken) {
        await NodeFSP.unlink(lockPath).catch(() => undefined);
      }
    } catch {
      // Lock was already removed or replaced; leave it alone.
    }
  }
}

/** Share conversation state across Antigravity accounts while keeping each account's OAuth token isolated. */
export const linkAntigravitySharedSessions = Effect.fn("linkAntigravitySharedSessions")(
  function* (input: {
    readonly profileDirectory: string;
    readonly sharedSessionsDirectory: string;
    readonly platform: NodeJS.Platform;
  }): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
    const path = yield* Path.Path;
    const acpDirectory = path.join(input.profileDirectory, "antigravity-acp");
    const sharedRoot = path.resolve(input.sharedSessionsDirectory);
    const lockPath = path.join(sharedRoot, ".migrate.lock");
    const directoryType = input.platform === "win32" ? "junction" : "dir";

    const alreadyLinked = yield* Effect.tryPromise({
      try: async () => {
        const sharedRootStat = await NodeFSP.lstat(sharedRoot).catch(() => undefined);
        if (
          sharedRootStat === undefined ||
          sharedRootStat.isSymbolicLink() ||
          !sharedRootStat.isDirectory()
        ) {
          return false;
        }
        for (const dirName of ANTIGRAVITY_SHARED_SESSION_DIRS) {
          const target = path.resolve(sharedRoot, dirName);
          const targetStat = await NodeFSP.lstat(target).catch(() => undefined);
          if (
            targetStat === undefined ||
            targetStat.isSymbolicLink() ||
            !targetStat.isDirectory()
          ) {
            return false;
          }
          const link = path.join(acpDirectory, dirName);
          const linkStat = await NodeFSP.lstat(link).catch(() => undefined);
          if (linkStat === undefined || !linkStat.isSymbolicLink()) {
            return false;
          }
          const [targetReal, linkReal] = await Promise.all([
            NodeFSP.realpath(target).catch(() => undefined),
            NodeFSP.realpath(link).catch(() => undefined),
          ]);
          if (targetReal === undefined || linkReal !== targetReal) {
            return false;
          }
        }
        return true;
      },
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
    if (alreadyLinked) return true;

    const result = yield* Effect.tryPromise({
      try: () =>
        withSharedMigrationLock(sharedRoot, lockPath, async () => {
          const sharedRootStat = await NodeFSP.lstat(sharedRoot).catch(() => undefined);
          if (
            sharedRootStat === undefined ||
            sharedRootStat.isSymbolicLink() ||
            !sharedRootStat.isDirectory()
          ) {
            return false;
          }
          let allVerified = true;
          const createdLinks: Array<{
            readonly link: string;
            readonly backupPath?: string;
            readonly keepBackup: boolean;
          }> = [];
          const rollbackCreatedLinks = async () => {
            for (const item of [...createdLinks].reverse()) {
              await NodeFSP.unlink(item.link).catch(() => undefined);
              if (item.backupPath !== undefined) {
                await NodeFSP.rename(item.backupPath, item.link).catch(() => undefined);
              }
            }
          };
          for (const dirName of ANTIGRAVITY_SHARED_SESSION_DIRS) {
            const link = path.join(acpDirectory, dirName);
            const target = path.resolve(sharedRoot, dirName);
            let backupPath: string | undefined;
            let keepBackup = false;
            try {
              await NodeFSP.mkdir(target, { recursive: true, mode: 0o700 });
              const targetStat = await NodeFSP.lstat(target).catch(() => undefined);
              if (
                targetStat === undefined ||
                targetStat.isSymbolicLink() ||
                !targetStat.isDirectory()
              ) {
                allVerified = false;
                break;
              }
              const targetReal = await NodeFSP.realpath(target);
              const existingStat = await NodeFSP.lstat(link).catch(() => undefined);
              if (existingStat !== undefined) {
                if (existingStat.isSymbolicLink()) {
                  const currentReal = await NodeFSP.realpath(link).catch(() => undefined);
                  if (currentReal === targetReal) continue;
                  await NodeFSP.unlink(link);
                } else if (existingStat.isDirectory()) {
                  const beforeBackupSnapshot = await snapshotDirStats(link, path.join).catch(
                    () => null,
                  );
                  const { hadConflict, hasUnresolvedDatabase } = await mergeDirectoryExclusive(
                    link,
                    target,
                    path.join,
                  );
                  if (hasUnresolvedDatabase) {
                    // All-or-nothing: keep all three directories isolated if conversations has an unresolved DB conflict.
                    allVerified = false;
                    break;
                  }
                  keepBackup = hadConflict;
                  // oxlint-disable-next-line effecttsgo/global-date -- Runs inside non-Effect async junction helper.
                  backupPath = `${link}.backup-${Date.now()}`;
                  await NodeFSP.rename(link, backupPath);
                  const afterBackupSnapshot = await snapshotDirStats(backupPath, path.join).catch(
                    () => null,
                  );
                  if (
                    beforeBackupSnapshot === null ||
                    afterBackupSnapshot === null ||
                    beforeBackupSnapshot.size !== afterBackupSnapshot.size ||
                    [...beforeBackupSnapshot].some(([k, v]) => afterBackupSnapshot.get(k) !== v)
                  ) {
                    const rolledBack = await NodeFSP.rename(backupPath, link)
                      .then(() => true)
                      .catch(() => false);
                    if (rolledBack) {
                      backupPath = undefined;
                    } else {
                      keepBackup = true;
                    }
                    allVerified = false;
                    break;
                  }
                } else {
                  allVerified = false;
                  break;
                }
              }
              await NodeFSP.mkdir(path.dirname(link), { recursive: true });
              await NodeFSP.symlink(target, link, directoryType);
              const verifiedReal = await NodeFSP.realpath(link).catch(() => undefined);
              if (verifiedReal !== targetReal) {
                await NodeFSP.unlink(link).catch(() => undefined);
                if (backupPath !== undefined) {
                  await NodeFSP.rename(backupPath, link).catch(() => undefined);
                }
                allVerified = false;
                break;
              }
              createdLinks.push({
                link,
                ...(backupPath === undefined ? {} : { backupPath }),
                keepBackup,
              });
            } catch (error) {
              if (backupPath !== undefined) {
                const linkExists = await NodeFSP.lstat(link)
                  .then(() => true)
                  .catch(() => false);
                if (!linkExists) {
                  await NodeFSP.rename(backupPath, link).catch(() => undefined);
                }
              }
              allVerified = false;
              // oxlint-disable-next-line effecttsgo/global-console -- Runs inside non-Effect async junction helper.
              console.warn("Antigravity shared session directory could not be linked.", {
                link,
                target,
                error,
              });
              break;
            }
          }
          if (!allVerified) {
            await rollbackCreatedLinks();
            return false;
          }
          // Only delete non-conflicting backups after all three shared junctions are verified.
          for (const item of createdLinks) {
            if (item.backupPath !== undefined && !item.keepBackup) {
              await NodeFSP.rm(item.backupPath, { recursive: true }).catch(() => undefined);
            }
          }
          return true;
        }),
      catch: (cause) => new AntigravitySkillLinkError({ link: sharedRoot, cause }),
    }).pipe(
      Effect.map((locked) => (locked.acquired ? locked.value : false)),
      Effect.catch((error) =>
        Effect.logWarning("Antigravity shared session migration lock failed.", {
          sharedRoot,
          error,
        }).pipe(Effect.as(false)),
      ),
    );
    return result;
  },
);

export const prepareAntigravityProfile = Effect.fn("prepareAntigravityProfile")(function* (input: {
  readonly profileDirectory: string;
  readonly sharedSessionsDirectory?: string;
  readonly requireSharedSessions?: boolean;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
}) {
  const auth = input.auth ?? ANTIGRAVITY_PERSONAL_AUTH;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome =
    input.userHome ??
    resolveAntigravityUserHome(
      platform,
      input.baseEnv ?? process.env,
      yield* HostProcess.HomeDirectory,
    );
  const runtimeExecutablePath =
    input.runtimeExecutablePath ??
    (yield* resolveNodeExecutable("Antigravity sign-in", input.baseEnv).pipe(
      Effect.mapError(
        (cause) =>
          new AcpErrors.AcpTransportError({
            detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
            cause,
          }),
      ),
    ));
  const helperExecutable =
    platform === "win32" ? runtimeExecutablePath.replaceAll("\\", "/") : runtimeExecutablePath;
  const browserArguments = [helperExecutable, "-e", browserHelperSource, "--", "%s"];
  const browserCommand = browserArguments.map(quoteBrowserArgument).join(" ");
  if (
    browserCommand.includes(platform === "win32" ? ";" : ":") ||
    helperExecutable.includes("\r") ||
    helperExecutable.includes("\n") ||
    helperExecutable.includes("\0") ||
    helperExecutable.includes("%s")
  ) {
    return yield* authSupportError(
      "The T3 runtime path cannot be used to suppress Antigravity browser launches.",
    );
  }

  const geminiHome = path.resolve(input.profileDirectory);
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.baseEnv ?? process.env);
  const profile: AntigravityProfile = {
    platform,
    geminiHome,
    acpDirectory,
    tokenPath: path.join(acpDirectory, "acp_token.json"),
    browserCommand,
    ...(caBundlePath === undefined ? {} : { caBundlePath }),
  };
  const environment = antigravityEnvironment(profile, input.baseEnv ?? process.env, auth);
  const helperStat = yield* fs.stat(helperExecutable).pipe(Effect.orElseSucceed(() => null));
  const helperFingerprint =
    helperStat === null
      ? "unknown"
      : `${Option.getOrNull(helperStat.mtime)?.getTime() ?? 0}:${String(helperStat.size)}`;
  const preflightCacheKey = `${platform}\0${helperExecutable}\0${helperFingerprint}\0${browserCommand}`;
  if (!verifiedBrowserPreflights.has(preflightCacheKey)) {
    yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          helperExecutable,
          ["-e", browserHelperSource, "--", browserPreflightUrl],
          {
            env: environment,
            extendEnv: false,
            shell: false,
            forceKillAfter: "2 seconds",
          },
        ),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 4_096 }),
          collectUint8StreamText({ stream: child.stderr, maxBytes: 4_096 }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (
        Number(exitCode) !== 0 ||
        stdout.bytes !== 0 ||
        stdout.truncated ||
        stderr.truncated ||
        stderr.text !== `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"${browserPreflightUrl}"\n`
      ) {
        return yield* authSupportError("Antigravity browser suppression could not be verified.");
      }
      verifiedBrowserPreflights.add(preflightCacheKey);
      if (verifiedBrowserPreflights.size > 64) {
        const oldest = verifiedBrowserPreflights.values().next().value;
        if (oldest !== undefined) verifiedBrowserPreflights.delete(oldest);
      }
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () =>
          Effect.fail(authSupportError("Antigravity browser suppression verification timed out.")),
      }),
      Effect.mapError((error) =>
        error._tag === "AcpTransportError"
          ? error
          : authSupportError("Antigravity browser suppression could not be verified."),
      ),
    );
  }

  for (const directory of [geminiHome, acpDirectory]) {
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(() =>
          authSupportError("The Antigravity profile directory could not be created."),
        ),
      );
    if (platform !== "win32") {
      yield* fs
        .chmod(directory, 0o700)
        .pipe(
          Effect.mapError(() =>
            authSupportError("The Antigravity profile directory permissions could not be set."),
          ),
        );
    }
  }
  yield* fs
    .writeFileString(path.join(acpDirectory, "settings.json"), antigravityProfileSettings(auth))
    .pipe(
      Effect.mapError(() =>
        authSupportError("The Antigravity profile settings could not be written."),
      ),
    );
  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome, platform });
  let sharedSessionsReady: boolean | undefined;
  if (input.sharedSessionsDirectory !== undefined) {
    sharedSessionsReady = yield* linkAntigravitySharedSessions({
      profileDirectory: geminiHome,
      sharedSessionsDirectory: input.sharedSessionsDirectory,
      platform,
    });
    if (!sharedSessionsReady && input.requireSharedSessions === true) {
      return yield* authSupportError("Antigravity shared session storage could not be verified.");
    }
  }
  if (platform === "win32") {
    yield* copyAntigravityUserConfigFiles({ profileDirectory: geminiHome, userHome });
  }
  return sharedSessionsReady === undefined ? profile : { ...profile, sharedSessionsReady };
});

export function buildAntigravityAcpSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
  readonly logFile?: string | undefined;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: input.installation.executablePath,
    args: [
      "acp",
      "--gemini-dir",
      input.profile.geminiHome,
      "--app-data-dir",
      // The CLI joins this beneath gemini-dir, including when the value is absolute.
      "antigravity-acp",
      ...(input.logFile === undefined ? [] : ["--log-file", input.logFile]),
    ],
    cwd: input.cwd,
    env: antigravityEnvironment(
      input.profile,
      input.baseEnv ?? process.env,
      input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,
    ),
    extendEnv: false,
  };
}

/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

export const parseAntigravityAuthorizationUrl = Effect.fn("parseAntigravityAuthorizationUrl")(
  function* (
    authorizationUrl: string,
    kind: "loopback" | "code" = "loopback",
  ): Effect.fn.Return<AntigravityAuthorizationUrl, AcpErrors.AcpError> {
    const invalidUrl = () =>
      authSupportError("Antigravity returned an invalid Google sign-in URL.");
    if (authorizationUrl.length > maxAuthorizationUrlLength || /\s/.test(authorizationUrl)) {
      return yield* invalidUrl();
    }
    const url = yield* decodeUrl(authorizationUrl).pipe(Effect.mapError(invalidUrl));
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (
      url.origin !== "https://accounts.google.com" ||
      url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.getAll("response_type").length !== 1 ||
      url.searchParams.get("response_type") !== "code" ||
      state === null ||
      state.length === 0 ||
      state.length > 512 ||
      /\s/.test(state) ||
      redirectUri === null ||
      (kind === "loopback"
        ? !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)
        : redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI)
    ) {
      return yield* invalidUrl();
    }
    if (kind === "code") return { authorizationUrl, redirectUri, state };
    const redirect = yield* decodeUrl(redirectUri).pipe(Effect.mapError(invalidUrl));
    if (Number(redirect.port) < 1_024) return yield* invalidUrl();
    return { authorizationUrl, redirectUri, state };
  },
);

/**
 * What `agy acp --login` reads after its link: the code the Antigravity page shows, or that page's
 * URL, which must answer this sign-in. Undefined for anything else, including any line break.
 */
export function antigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > maxAuthorizationUrlLength || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url === null ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined;
  }
  return value;
}

export function makeAntigravityStdoutTransform(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  const handleLine = Effect.fn("antigravityAuthSupport.handleStdoutLine")(function* (
    line: Uint8Array,
  ) {
    if (!authPrefixBytes.every((byte, index) => line[index] === byte)) return [line];
    const message = new TextDecoder().decode(line).replace(/\r?\n$/, "");
    const request = yield* parseAntigravityAuthorizationUrl(
      message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length),
    );
    if (!input.onAuthorizationUrl) {
      return yield* authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE);
    }
    yield* input.onAuthorizationUrl(request.authorizationUrl);
    return [];
  });

  return (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ): Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpErrors.AcpError> =>
    Stream.suspend(() => {
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const finishLine = () => {
        const line = Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        return line;
      };
      return stdout.pipe(
        Stream.mapEffect(
          Effect.fn("antigravityAuthSupport.splitStdoutLines")(function* (chunk: Uint8Array) {
            const lines: Uint8Array[] = [];
            let offset = 0;
            while (offset < chunk.byteLength) {
              const newline = chunk.indexOf(10, offset);
              const end = newline === -1 ? chunk.byteLength : newline + 1;
              const part = chunk.subarray(offset, end);
              if (pendingBytes + part.byteLength > maxStdoutLineBytes) {
                return yield* authSupportError(
                  "Antigravity sent a protocol line that is too large.",
                );
              }
              pending.push(part);
              pendingBytes += part.byteLength;
              if (newline !== -1) lines.push(finishLine());
              offset = end;
            }
            return lines;
          }),
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.concat(
          Stream.suspend(() => (pendingBytes > 0 ? Stream.succeed(finishLine()) : Stream.empty)),
        ),
        Stream.mapEffect(handleLine),
        Stream.flatMap(Stream.fromIterable),
      );
    });
}

export function makeAntigravityStderrHandler(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  let pending = "";
  // Untraced: this runs for every stderr line.
  const handleLine = Effect.fnUntraced(function* (line: string) {
    const message = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (message.length > maxBrowserHelperLineLength) return;
    const url = message.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
      ? Effect.succeed(message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length))
      : message.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)
        ? decodeBrowserHelperUrl(message.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
        : undefined;
    if (url === undefined) return;
    yield* url.pipe(
      Effect.flatMap(parseAntigravityAuthorizationUrl),
      Effect.matchEffect({
        onFailure: () => Effect.void,
        onSuccess: (request) =>
          input.onAuthorizationUrl
            ? input.onAuthorizationUrl(request.authorizationUrl)
            : Effect.fail(authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)),
      }),
    );
  });

  return Effect.fn("antigravityAuthSupport.handleStderr")(function* (text: string) {
    const lines = `${pending}${text}`.split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > maxBrowserHelperLineLength) pending = "";
    yield* Effect.forEach(lines, handleLine, { discard: true });
  });
}
