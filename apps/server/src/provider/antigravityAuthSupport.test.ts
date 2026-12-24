import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AcpErrors from "effect-acp/errors";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
  type AntigravityAuthConfig,
  type AntigravityProfile,
  buildAntigravityAcpSpawnInput,
  isAntigravitySignInRequiredError,
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
  antigravityLoginResponse,
  parseAntigravityAuthorizationUrl,
  prepareAntigravityProfile,
} from "./antigravityAuthSupport.ts";

const authorizationUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?response_type=code" +
  "&client_id=test-client&redirect_uri=http%3A%2F%2F127.0.0.1%3A46353%2F" +
  "&state=test-opaque-state&code_challenge=test-challenge&code_challenge_method=S256";
const authLine = `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`;
const encode = (text: string) => new TextEncoder().encode(text);
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

describe("Antigravity process environment", () => {
  const profile: AntigravityProfile = {
    platform: "linux",
    geminiHome: "/t3/userdata/providers/antigravity/profile",
    acpDirectory: "/t3/userdata/providers/antigravity/profile/antigravity-acp",
    tokenPath: "/t3/userdata/providers/antigravity/profile/antigravity-acp/acp_token.json",
    browserCommand: "managed-browser-helper",
  };

  it("runs `agy acp` with an isolated profile without changing the base environment", () => {
    const baseEnv = {
      HOME: "/home/developer",
      PATH: "/usr/bin",
      TMPDIR: "/var/folders/xy/T/",
      GEMINI_API_KEY: "do-not-use-api-billing",
      google_api_key: "case-insensitive-api-key",
      GOOGLE_CLOUD_PROJECT: "do-not-use-project",
      GOOGLE_CLOUD_LOCATION: "do-not-use-location",
      GOOGLE_APPLICATION_CREDENTIALS: "/credentials.json",
      GOOGLE_CLOUD_QUOTA_PROJECT: "do-not-use-quota-project",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      AGY_ACP_CCPA_PROJECT: "do-not-use-consumer-project",
      AGY_ACP_ENABLE_OAUTH: "1",
      GEMINI_HOME: "/shared-gemini-home",
      gemini_home: "/alias-shared-home",
      AGY_ACP_FORCE_FILE_STORAGE: "0",
      agy_cli_disable_auto_update: "0",
      BROWSER: "open-real-browser",
      browser: "another-real-browser",
      PYTHONUNBUFFERED: "0",
      ELECTRON_RUN_AS_NODE: "0",
      CHROME_CRASHPAD_PIPE_NAME: "\\\\.\\pipe\\crashpad_50144_ZUJNJELFHHXPBIRT",
      chrome_crashpad_pipe_name: "\\\\.\\pipe\\crashpad_stale_alias",
      CUSTOM_SETTING: "keep-this",
    };
    const original = { ...baseEnv };
    const spawn = buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile,
      cwd: "/project",
      baseEnv,
    });

    expect(baseEnv).toEqual(original);
    expect(spawn).toEqual({
      command: "/usr/bin/agy",
      args: ["acp", "--gemini-dir", profile.geminiHome, "--app-data-dir", "antigravity-acp"],
      cwd: "/project",
      extendEnv: false,
      env: {
        HOME: "/home/developer",
        PATH: "/usr/bin",
        TMPDIR: "/var/folders/xy/T/",
        CUSTOM_SETTING: "keep-this",
        SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
        GEMINI_HOME: profile.geminiHome,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        BROWSER: profile.browserCommand,
        PYTHONUNBUFFERED: "1",
        ELECTRON_RUN_AS_NODE: "1",
      },
    });
  });

  it("passes only the configured method's credential and keeps the GCP pair out of the environment", () => {
    const baseEnv = { PATH: "/usr/bin", GOOGLE_API_KEY: "ambient-key" };
    const spawnFor = (auth: AntigravityAuthConfig) =>
      buildAntigravityAcpSpawnInput({
        installation: { executablePath: "/usr/bin/agy" },
        profile,
        cwd: "/project",
        baseEnv,
        auth,
      }).env ?? {};

    const geminiKey = spawnFor({
      authMethod: "gemini-api-key",
      apiKey: "gemini-secret",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(geminiKey.GEMINI_API_KEY).toBe("gemini-secret");
    expect(geminiKey.GOOGLE_API_KEY).toBeUndefined();
    expect(geminiKey.GOOGLE_CLOUD_PROJECT).toBeUndefined();

    const vertexKey = spawnFor({
      authMethod: "agent-platform",
      apiKey: "vertex-secret",
      gcpProject: "",
      gcpLocation: "",
    });
    expect(vertexKey.GOOGLE_API_KEY).toBe("vertex-secret");
    expect(vertexKey.GEMINI_API_KEY).toBeUndefined();

    const business = spawnFor({
      authMethod: "oauth-business",
      apiKey: "ignored",
      gcpProject: "proj",
      gcpLocation: "us-central1",
    });
    expect(business.GEMINI_API_KEY).toBeUndefined();
    expect(business.GOOGLE_API_KEY).toBeUndefined();

    // Only the Google account method has the `--login` sign-in that works without the keyring.
    for (const env of [geminiKey, vertexKey, business]) expect(env.SSH_CONNECTION).toBeUndefined();
    expect(
      spawnFor({ authMethod: "oauth-personal", apiKey: "", gcpProject: "", gcpLocation: "" })
        .SSH_CONNECTION,
    ).toBe("127.0.0.1 0 127.0.0.1 0");
  });
});

describe("Antigravity authorization URL", () => {
  it.effect(
    "rejects other origins, ambiguous state, and non-loopback redirects without retaining them",
    () =>
      Effect.gen(function* () {
        const invalidUrls = [
          authorizationUrl.replace("https:", "http:"),
          authorizationUrl.replace("accounts.google.com", "accounts.google.com.example.invalid"),
          authorizationUrl.replace("accounts.google.com", "secret@accounts.google.com"),
          authorizationUrl.replace("/o/oauth2/v2/auth", "/another-path"),
          `${authorizationUrl}#secret-fragment`,
          `${authorizationUrl}&state=another-state`,
          authorizationUrl.replace("test-opaque-state", ""),
          authorizationUrl.replace("test-opaque-state", "opaque%0astate"),
          authorizationUrl.replace("127.0.0.1", "localhost"),
          authorizationUrl.replace("127.0.0.1", "169.254.169.254"),
          authorizationUrl.replace("46353", "80"),
          authorizationUrl.replace("46353", "70000"),
          authorizationUrl.replace("46353%2F", "46353%2Fother"),
          authorizationUrl.replace("response_type=code", "response_type=token"),
          "not a URL containing secret-code",
        ];
        for (const invalidUrl of invalidUrls) {
          const result = yield* parseAntigravityAuthorizationUrl(invalidUrl).pipe(Effect.result);
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isSuccess(result)) continue;
          expect(result.failure._tag).toBe("AcpTransportError");
          expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
          expect(encodeUnknownJson(result.failure)).not.toContain("secret-code");
          expect(encodeUnknownJson(result.failure)).not.toContain(invalidUrl);
        }
      }),
  );
});

describe("Antigravity code sign-in", () => {
  const loginUrl =
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=login-state";

  it.effect("accepts the agy CLI's link and only a code or page URL for that sign-in", () =>
    Effect.gen(function* () {
      const pending = yield* parseAntigravityAuthorizationUrl(loginUrl, "code");
      expect(pending.redirectUri).toBe("https://antigravity.google/oauth-callback");
      for (const other of [
        loginUrl.replace("antigravity.google", "antigravity.google.example.invalid"),
        loginUrl.replace("/o/oauth2/auth", "/o/oauth2/v2/auth"),
      ]) {
        expect(
          Result.isFailure(
            yield* parseAntigravityAuthorizationUrl(other, "code").pipe(Effect.result),
          ),
        ).toBe(true);
      }
      expect(
        Result.isFailure(yield* parseAntigravityAuthorizationUrl(loginUrl).pipe(Effect.result)),
      ).toBe(true);

      const page = "https://antigravity.google/oauth-callback?state=login-state&code=4%2F0Ab-c";
      expect(antigravityLoginResponse(pending, " 4/0Ab-code_1.x~ ")).toBe("4/0Ab-code_1.x~");
      expect(antigravityLoginResponse(pending, page)).toBe(page);
      for (const invalid of [
        "",
        "4/0Ab code",
        "4/0Ab\nsecond line",
        page.replace("login-state", "other-state"),
        page.replace("antigravity.google", "evil.example"),
        page.replace("&code=4%2F0Ab-c", ""),
        `${page}&code=again`,
      ]) {
        expect(antigravityLoginResponse(pending, invalid)).toBeUndefined();
      }
    }),
  );
});

describe("Antigravity sign-in errors", () => {
  it("recognizes native auth-required errors and the blocked-login transport error", () => {
    expect(isAntigravitySignInRequiredError(AcpErrors.AcpRequestError.authRequired())).toBe(true);
    // The 1.5 CLI's `authenticate` answer when it has no sign-in and no display to open a browser on.
    expect(
      isAntigravitySignInRequiredError(
        AcpErrors.AcpRequestError.internalError(
          "No browser is available here (no graphical display is available to open a browser). Run `agy acp --login` in a terminal on this machine, then retry; or use a Gemini API key.",
        ),
      ),
    ).toBe(true);
    expect(
      isAntigravitySignInRequiredError(
        new AcpErrors.AcpTransportError({
          detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
          cause: undefined,
        }),
      ),
    ).toBe(true);
  });
});

describe("Antigravity stdout compatibility", () => {
  it.effect(
    "handles fragmented login lines between JSON messages without changing protocol bytes",
    () =>
      Effect.gen(function* () {
        const urls: string[] = [];
        const jsonBefore = '{"jsonrpc":"2.0","id":1,"result":{}}\r\n';
        const jsonAfter = '{"jsonrpc":"2.0","id":2,"result":{"text":"café"}}\n';
        const chunks = [
          encode(`${jsonBefore}${ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(0, 7)}`),
          encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX.slice(7)),
          encode(authorizationUrl.slice(0, 40)),
          encode(`${authorizationUrl.slice(40)}\r`),
          encode(`\n${jsonAfter}`),
        ];
        const result = yield* makeAntigravityStdoutTransform({
          onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
        })(Stream.fromIterable(chunks)).pipe(Stream.decodeText(), Stream.mkString);
        expect(result).toBe(`${jsonBefore}${jsonAfter}`);
        expect(urls).toEqual([authorizationUrl]);
      }),
  );

  it.effect("ends normal work with a safe sign-in error instead of waiting for OAuth", () =>
    Effect.gen(function* () {
      const result = yield* makeAntigravityStdoutTransform()(Stream.make(encode(authLine))).pipe(
        Stream.runDrain,
        Effect.result,
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isSuccess(result)) return;
      expect(result.failure).toMatchObject({
        _tag: "AcpTransportError",
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
      });
      expect(encodeUnknownJson(result.failure)).not.toContain(authorizationUrl);
      expect(encodeUnknownJson(result.failure)).not.toContain("test-opaque-state");
    }),
  );
});

describe("Antigravity stderr compatibility", () => {
  it.effect("rejects interactive sign-in during normal work", () =>
    Effect.gen(function* () {
      const handleStderr = makeAntigravityStderrHandler();
      const error = yield* handleStderr(
        `${ANTIGRAVITY_AUTH_STDOUT_PREFIX}${authorizationUrl}\n`,
      ).pipe(Effect.flip);
      expect(isAntigravitySignInRequiredError(error)).toBe(true);
    }),
  );

  it.effect("forwards a fragmented browser-helper URL without exposing other stderr", () =>
    Effect.gen(function* () {
      const urls: string[] = [];
      const markerLine = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}${encodeUnknownJson(authorizationUrl)}\n`;
      const handleStderr = makeAntigravityStderrHandler({
        onAuthorizationUrl: (url) => Effect.sync(() => void urls.push(url)),
      });

      yield* handleStderr(`native log\n${markerLine.slice(0, 12)}`);
      yield* handleStderr(markerLine.slice(12, 70));
      yield* handleStderr(`${markerLine.slice(70)}another native log\n`);

      expect(urls).toEqual([authorizationUrl]);
    }),
  );
});

it.layer(NodeServices.layer)("Antigravity profile preparation", (it) => {
  const prepareSpawn = Effect.fn(function* (
    bundles: ReadonlyArray<string>,
    baseEnv: NodeJS.ProcessEnv = {},
    platform: NodeJS.Platform = "linux",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped();
    const profile = yield* prepareAntigravityProfile({
      profileDirectory: path.join(directory, "profile"),
      userHome: path.join(directory, "home"),
      runtimeExecutablePath: process.execPath,
      platform,
      baseEnv,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        exists: (candidate) => Effect.succeed(bundles.includes(candidate)),
      }),
    );
    return buildAntigravityAcpSpawnInput({
      installation: { executablePath: "/usr/bin/agy" },
      profile,
      cwd: directory,
      baseEnv,
    }).env;
  });

  // A Windows Node path cannot preflight the browser helper as a POSIX host.
  const caTest = it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32");

  caTest(
    "launches Linux agents with the first available CA bundle, preferring absolute Nix paths",
    () =>
      Effect.gen(function* () {
        const systemBundles = ["/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];
        const nixBundle = "/nix/store/nss-cacert/etc/ssl/certs/ca-bundle.crt";
        expect((yield* prepareSpawn(systemBundles))?.SSL_CERT_FILE).toBe(systemBundles[0]);
        expect(
          (yield* prepareSpawn([nixBundle, ...systemBundles], { NIX_SSL_CERT_FILE: nixBundle }))
            ?.SSL_CERT_FILE,
        ).toBe(nixBundle);
        expect(
          (yield* prepareSpawn(systemBundles, { NIX_SSL_CERT_FILE: nixBundle }))?.SSL_CERT_FILE,
        ).toBe(systemBundles[0]);
        expect(
          (yield* prepareSpawn(["certs/local.pem", ...systemBundles], {
            NIX_SSL_CERT_FILE: "certs/local.pem",
          }))?.SSL_CERT_FILE,
        ).toBe(systemBundles[0]);
        expect((yield* prepareSpawn([]))?.SSL_CERT_FILE).toBeUndefined();
      }),
  );

  it.effect("runs the browser helper with installed Node in standalone builds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(directory, "profile"),
        baseEnv: { PATH: path.dirname(process.execPath) },
      });
      expect(profile.browserCommand).not.toContain("/packaged/t3");
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
    }).pipe(
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, "/packaged/t3"),
    ),
  );

  it.effect("preflights the no-browser helper and creates private directories only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: path.join(temporaryDirectory, "profile"),
      });

      expect(profile.geminiHome).toBe(path.join(temporaryDirectory, "profile"));
      expect(yield* fs.exists(profile.acpDirectory)).toBe(true);
      expect(yield* fs.exists(profile.tokenPath)).toBe(false);
      if ((yield* HostProcess.Platform) !== "win32") {
        expect((yield* fs.stat(profile.geminiHome)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(profile.acpDirectory)).mode & 0o777).toBe(0o700);
      }

      yield* fs.writeFileString(profile.tokenPath, "synthetic-token-fixture");
      yield* prepareAntigravityProfile({ profileDirectory: profile.geminiHome });
      expect(yield* fs.readFileString(profile.tokenPath)).toBe("synthetic-token-fixture");
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "links only the user's existing global skill directories without touching real content",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const configSkills = path.join(userHome, ".gemini", "config", "skills");
        const cliSkills = path.join(userHome, ".gemini", "antigravity-cli", "skills");
        const isLink = (link: string) =>
          fs.readLink(link).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          );
        yield* fs.makeDirectory(path.join(configSkills, "review"), { recursive: true });

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        const configLink = path.join(profileDirectory, "config", "skills");
        const cliLink = path.join(profileDirectory, "antigravity-cli", "skills");
        expect(yield* fs.readLink(configLink)).toBe(configSkills);
        expect(yield* isLink(cliLink)).toBe(false);
        expect(yield* fs.exists(path.join(configLink, "review"))).toBe(true);
        expect(yield* fs.exists(path.join(profileDirectory, "config", "mcp_config.json"))).toBe(
          false,
        );

        // The harness leaves an empty folder where the link was skipped.
        yield* fs.makeDirectory(cliLink, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect((yield* fs.stat(cliLink)).type).toBe("Directory");

        yield* fs.makeDirectory(cliSkills, { recursive: true });
        yield* fs.remove(configLink);
        yield* fs.makeDirectory(path.join(configLink, "own-skill"), { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(cliLink)).toBe(cliSkills);
        expect(yield* fs.exists(path.join(configLink, "own-skill"))).toBe(true);
        expect((yield* fs.stat(configLink)).type).toBe("Directory");

        yield* fs.remove(cliLink);
        yield* fs.symlink(path.join(temporaryDirectory, "elsewhere"), cliLink);
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(cliLink)).toBe(cliSkills);

        yield* fs.remove(cliSkills, { recursive: true });
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* isLink(cliLink)).toBe(false);
      }),
  );

  it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
    "links the user's global rule files and never replaces the profile's own",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
        const userHome = path.join(temporaryDirectory, "home");
        const profileDirectory = path.join(temporaryDirectory, "profile");
        const userGemini = path.join(userHome, ".gemini");
        yield* fs.makeDirectory(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
        yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
        yield* fs.writeFileString(
          path.join(userGemini, "config", "rules", "custom.md"),
          "global custom rule",
        );
        yield* fs.writeFileString(
          path.join(userGemini, "config", "skills.json"),
          JSON.stringify({ entries: [{ path: "/tmp/shared-skills" }] }),
        );

        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.readLink(path.join(profileDirectory, "AGENTS.md"))).toBe(
          path.join(userGemini, "AGENTS.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "GEMINI.md"))).toBe(
          path.join(userGemini, "GEMINI.md"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "config", "rules"))).toBe(
          path.join(userGemini, "config", "rules"),
        );
        expect(yield* fs.readLink(path.join(profileDirectory, "config", "skills.json"))).toBe(
          path.join(userGemini, "config", "skills.json"),
        );

        yield* fs.remove(path.join(userGemini, "AGENTS.md"));
        yield* fs.remove(path.join(userGemini, "config", "rules"), { recursive: true });
        yield* fs.remove(path.join(userGemini, "config", "skills.json"));
        yield* fs.remove(path.join(profileDirectory, "GEMINI.md"));
        yield* fs.writeFileString(path.join(profileDirectory, "GEMINI.md"), "profile's own rule");
        yield* prepareAntigravityProfile({ profileDirectory, userHome });
        expect(yield* fs.exists(path.join(profileDirectory, "AGENTS.md"))).toBe(false);
        expect(
          yield* fs.readLink(path.join(profileDirectory, "config", "rules")).pipe(
            Effect.as(true),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          ),
        ).toBe(false);
        expect(yield* fs.exists(path.join(profileDirectory, "config", "skills.json"))).toBe(false);
        expect(yield* fs.readFileString(path.join(profileDirectory, "GEMINI.md"))).toBe(
          "profile's own rule",
        );
      }),
  );

  it.effect("copies the user's global rule files on Windows and keeps the profile's own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const userHome = path.join(temporaryDirectory, "home");
      const profileDirectory = path.join(temporaryDirectory, "profile");
      const userGemini = path.join(userHome, ".gemini");
      const prepare = prepareAntigravityProfile({ profileDirectory, userHome, platform: "win32" });
      const profileAgents = path.join(profileDirectory, "AGENTS.md");
      const profileGemini = path.join(profileDirectory, "GEMINI.md");
      const profileSkillsJson = path.join(profileDirectory, "config", "skills.json");
      const userSkillsJson = path.join(userGemini, "config", "skills.json");
      yield* fs.makeDirectory(path.join(userGemini, "config", "rules"), { recursive: true });
      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "global agents rule");
      yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
      yield* fs.writeFileString(
        path.join(userGemini, "config", "rules", "custom.md"),
        "global custom rule",
      );
      yield* fs.writeFileString(userSkillsJson, '{"entries":[]}');
      const profileMcpConfig = path.join(profileDirectory, "config", "mcp_config.json");
      yield* fs.makeDirectory(path.dirname(profileMcpConfig), { recursive: true });
      yield* fs.writeFileString(profileMcpConfig, "");
      yield* fs.writeFileString(path.join(userGemini, "config", "mcp_config.json"), "{}");

      yield* prepare;
      expect(yield* fs.readFileString(profileMcpConfig)).toBe("{}");
      expect(yield* fs.readFileString(profileAgents)).toBe("global agents rule");
      expect(yield* fs.readFileString(profileGemini)).toBe("global gemini rule");
      expect(
        yield* fs.readFileString(path.join(profileDirectory, "config", "rules", "custom.md")),
      ).toBe("global custom rule");
      expect(yield* fs.readFileString(profileSkillsJson)).toBe('{"entries":[]}');

      yield* fs.writeFileString(path.join(userGemini, "AGENTS.md"), "edited agents rule");
      yield* fs.remove(path.join(userGemini, "GEMINI.md"));
      yield* fs.writeFileString(userSkillsJson, '{"entries":[{"path":"/skills"}]}');
      yield* prepare;
      expect(yield* fs.readFileString(profileAgents)).toBe("edited agents rule");
      expect(yield* fs.exists(profileGemini)).toBe(false);
      expect(yield* fs.readFileString(profileSkillsJson)).toBe('{"entries":[{"path":"/skills"}]}');

      yield* fs.writeFileString(profileGemini, "profile's own rule");
      yield* fs.writeFileString(path.join(userGemini, "GEMINI.md"), "global gemini rule");
      yield* fs.remove(userSkillsJson);
      yield* prepare;
      expect(yield* fs.readFileString(profileGemini)).toBe("profile's own rule");
      expect(yield* fs.exists(profileSkillsJson)).toBe(false);
    }),
  );

  it.effect("rewrites the GCP block on every launch and never stores the API key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const profile = yield* prepareAntigravityProfile({
        profileDirectory: temporaryDirectory,
        auth: {
          authMethod: "agent-platform",
          apiKey: "vertex-secret",
          gcpProject: "proj",
          gcpLocation: "us-central1",
        },
      });
      const settingsPath = path.join(profile.acpDirectory, "settings.json");
      const first = yield* fs.readFileString(settingsPath);
      expect(decodeJson(first)).toEqual({
        auth: { type: "agent-platform" },
        gcp: { project: "proj", location: "us-central1" },
      });
      expect(first).not.toContain("vertex-secret");

      yield* prepareAntigravityProfile({ profileDirectory: temporaryDirectory });
      expect(decodeJson(yield* fs.readFileString(settingsPath))).toEqual({
        auth: { type: "oauth-personal" },
      });
    }),
  );

  it.effect("links shared session dirs across accounts and migrates existing entries safely", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { antigravityManagedPath, antigravityProfileRoot } = yield* Effect.promise(
        () => import("./acp/AntigravityProfilePaths.ts"),
      );
      const temporaryDirectory = yield* fs.makeTempDirectoryScoped();
      const sharedSessionsDirectory = path.join(temporaryDirectory, "_shared-sessions");
      const profileA = path.join(temporaryDirectory, "profile-a");
      const profileB = path.join(temporaryDirectory, "profile-b");
      const acpA = path.join(profileA, "antigravity-acp");
      const acpB = path.join(profileB, "antigravity-acp");
      const conversationsA = path.join(acpA, "conversations");
      const conversationsB = path.join(acpB, "conversations");
      const brainA = path.join(acpA, "brain", "conv-1");
      const sharedConversations = path.join(sharedSessionsDirectory, "conversations");
      const sharedBrain = path.join(sharedSessionsDirectory, "brain", "conv-1");

      // Conflicting .pb + unique .pb + SQLite DB group
      yield* fs.makeDirectory(conversationsA, { recursive: true });
      yield* fs.writeFileString(path.join(conversationsA, "conv-1.pb"), "from-a");
      yield* fs.writeFileString(path.join(conversationsA, "conv-db.db"), "db-from-a");
      yield* fs.writeFileString(path.join(conversationsA, "conv-db.db-wal"), "wal-from-a");
      yield* fs.makeDirectory(sharedConversations, { recursive: true });
      yield* fs.writeFileString(path.join(sharedConversations, "conv-1.pb"), "shared-wins");
      yield* fs.writeFileString(path.join(sharedConversations, "conv-db.db"), "db-shared");
      yield* fs.makeDirectory(conversationsB, { recursive: true });
      yield* fs.writeFileString(path.join(conversationsB, "conv-2.pb"), "from-b");
      yield* fs.writeFileString(path.join(conversationsB, "new-db.db"), "");
      yield* fs.writeFileString(path.join(conversationsB, "new-db.db-wal"), "new-wal-from-b");

      // Nested brain directory with one conflicting file and one unique file
      yield* fs.makeDirectory(brainA, { recursive: true });
      yield* fs.writeFileString(path.join(brainA, "report.md"), "report-from-a");
      yield* fs.writeFileString(path.join(brainA, "planning.md"), "planning-from-a");
      yield* fs.makeDirectory(sharedBrain, { recursive: true });
      yield* fs.writeFileString(path.join(sharedBrain, "report.md"), "report-shared");

      // Isolated OAuth tokens must never be linked or overwritten
      yield* fs.writeFileString(path.join(acpA, "antigravity-oauth-token"), "token-a");
      yield* fs.writeFileString(path.join(acpB, "antigravity-oauth-token"), "token-b");

      // Run both profiles concurrently to exercise the migration lock.
      yield* Effect.all(
        [
          prepareAntigravityProfile({ profileDirectory: profileA, sharedSessionsDirectory }),
          prepareAntigravityProfile({ profileDirectory: profileB, sharedSessionsDirectory }),
        ],
        { concurrency: 2 },
      );

      // Both profiles see shared non-conflicting files.
      // Profile B has no unresolved DB conflict, so it links cleanly and migrates new-db atomically.
      expect(yield* fs.readFileString(path.join(sharedConversations, "conv-1.pb"))).toBe(
        "shared-wins",
      );
      expect(yield* fs.readFileString(path.join(sharedConversations, "conv-2.pb"))).toBe("from-b");
      expect(yield* fs.readFileString(path.join(conversationsB, "conv-1.pb"))).toBe("shared-wins");
      expect(yield* fs.readFileString(path.join(conversationsB, "conv-2.pb"))).toBe("from-b");

      // SQLite group conflict leaves shared DB untouched, never mixes in WAL from A,
      // AND keeps Profile A's conversations directory intact (not replaced by a junction).
      expect(yield* fs.readFileString(path.join(sharedConversations, "conv-db.db"))).toBe(
        "db-shared",
      );
      expect(yield* fs.exists(path.join(sharedConversations, "conv-db.db-wal"))).toBe(false);
      expect(yield* fs.readFileString(path.join(conversationsA, "conv-db.db"))).toBe("db-from-a");
      // Non-conflicting SQLite group from B is migrated atomically via staging.
      expect(yield* fs.readFileString(path.join(sharedConversations, "new-db.db"))).toBe("");
      expect(yield* fs.readFileString(path.join(sharedConversations, "new-db.db-wal"))).toBe(
        "new-wal-from-b",
      );

      // Because Profile A aborted on conversations/ DB conflict (all-or-nothing),
      // its brain/ directory was NOT touched or partially leaked into shared storage.
      expect(yield* fs.readFileString(path.join(sharedBrain, "report.md"))).toBe("report-shared");
      expect(yield* fs.exists(path.join(sharedBrain, "planning.md"))).toBe(false);
      expect(yield* fs.readFileString(path.join(brainA, "planning.md"))).toBe("planning-from-a");

      // OAuth tokens stay strictly isolated per profile.
      expect(yield* fs.readFileString(path.join(acpA, "antigravity-oauth-token"))).toBe("token-a");
      expect(yield* fs.readFileString(path.join(acpB, "antigravity-oauth-token"))).toBe("token-b");

      // All-or-nothing: unresolved DB in conversations/ keeps all three dirs isolated on Profile A.
      const entriesA = yield* fs.readDirectory(acpA);
      expect(entriesA.some((name) => name.startsWith("conversations.backup-"))).toBe(false);
      expect(entriesA.some((name) => name.startsWith("brain.backup-"))).toBe(false);

      // antigravityManagedPath accepts verified shared junctions on Profile B.
      const rootB = yield* Effect.promise(() => antigravityProfileRoot(profileB));
      expect(rootB).toBeDefined();
      const managedConv = yield* Effect.promise(() =>
        antigravityManagedPath(rootB!, ["antigravity-acp", "conversations", "conv-1.pb"], "file"),
      );
      expect(managedConv).toBeDefined();
      // Profile A's brain/ was NOT linked because conversations/ had an unresolved DB conflict.
      const brainAInfo = yield* Effect.promise(() =>
        import("node:fs/promises").then((m) => m.lstat(path.join(acpA, "brain"))),
      );
      expect(brainAInfo.isSymbolicLink()).toBe(false);

      // Re-running prepare on B is idempotent.
      yield* prepareAntigravityProfile({
        profileDirectory: profileB,
        sharedSessionsDirectory,
      });
      expect(yield* fs.readFileString(path.join(conversationsB, "conv-2.pb"))).toBe("from-b");
    }),
  );

  it.effect(
    "blocks orphan SQLite WAL mixing, recovers stale lock, and rejects symlinked shared root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        const NodeFSP = yield* Effect.promise(() => import("node:fs/promises"));
        const { linkAntigravitySharedSessions } = yield* Effect.promise(
          () => import("./antigravityAuthSupport.ts"),
        );
        const { antigravityManagedPath, antigravityProfileRoot } = yield* Effect.promise(
          () => import("./acp/AntigravityProfilePaths.ts"),
        );

        const temp = yield* fs.makeTempDirectoryScoped();
        const sharedRoot = path.join(temp, "_shared-sessions");
        const profileA = path.join(temp, "profile-a");
        const convA = path.join(profileA, "antigravity-acp", "conversations");
        const sharedConv = path.join(sharedRoot, "conversations");

        // Source has DB only; target has orphan WAL/SHM. Must NOT copy DB next to orphan WAL.
        yield* fs.makeDirectory(convA, { recursive: true });
        yield* fs.makeDirectory(sharedConv, { recursive: true });
        yield* fs.writeFileString(path.join(convA, "orphan-target.db"), "db-a");
        yield* fs.writeFileString(path.join(sharedConv, "orphan-target.db-wal"), "orphan-wal");
        // Source has orphan WAL without main DB. Must NOT migrate it into shared.
        yield* fs.writeFileString(path.join(convA, "orphan-src.db-wal"), "orphan-src-wal");

        // Stale lock left behind by a crashed process (dead PID).
        yield* fs.writeFileString(
          path.join(sharedRoot, ".migrate.lock"),
          JSON.stringify({ pid: 99999999, createdAtMs: 1_700_000_000_000 }),
        );

        const ok = yield* linkAntigravitySharedSessions({
          profileDirectory: profileA,
          sharedSessionsDirectory: sharedRoot,
          platform,
        });
        // Unresolved SQLite DB conflict keeps profileA/conversations intact, returns false,
        // AND proves the dead-PID stale lock was actually reclaimed and removed.
        expect(ok).toBe(false);
        expect(yield* fs.exists(path.join(sharedRoot, ".migrate.lock"))).toBe(false);
        expect(yield* fs.readFileString(path.join(convA, "orphan-target.db"))).toBe("db-a");
        expect(yield* fs.exists(path.join(sharedConv, "orphan-target.db"))).toBe(false);
        expect(yield* fs.exists(path.join(sharedConv, "orphan-src.db-wal"))).toBe(false);

        // Idempotent retry: identical DB + WAL already present at shared allows linking.
        const profileC = path.join(temp, "profile-c");
        const convC = path.join(profileC, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(convC, { recursive: true });
        yield* fs.writeFileString(path.join(convC, "same.db"), "same-db-bytes");
        yield* fs.writeFileString(path.join(convC, "same.db-wal"), "same-wal-bytes");
        yield* fs.writeFileString(path.join(sharedConv, "same.db"), "same-db-bytes");
        yield* fs.writeFileString(path.join(sharedConv, "same.db-wal"), "same-wal-bytes");
        const retryOk = yield* linkAntigravitySharedSessions({
          profileDirectory: profileC,
          sharedSessionsDirectory: sharedRoot,
          platform,
        });
        expect(retryOk).toBe(true);

        // M01-R5: If brain fails after conversations linked, conversations must be rolled back.
        const profileD = path.join(temp, "profile-d");
        const convD = path.join(profileD, "antigravity-acp", "conversations");
        const sharedD = path.join(temp, "shared-d");
        yield* fs.makeDirectory(convD, { recursive: true });
        yield* fs.writeFileString(path.join(convD, "conv-d.pb"), "keep-me-d");
        yield* fs.makeDirectory(sharedD, { recursive: true });
        // Put a file where _shared-sessions/brain directory should be so brain fails.
        yield* fs.writeFileString(path.join(sharedD, "brain"), "not-a-dir");
        const rollbackOk = yield* linkAntigravitySharedSessions({
          profileDirectory: profileD,
          sharedSessionsDirectory: sharedD,
          platform,
        });
        expect(rollbackOk).toBe(false);
        const convDInfo = yield* Effect.promise(() => NodeFSP.lstat(convD));
        expect(convDInfo.isSymbolicLink()).toBe(false);
        expect(yield* fs.readFileString(path.join(convD, "conv-d.pb"))).toBe("keep-me-d");

        // M02-R5: An empty/corrupt .migrate.lock.reclaim older than 60s is cleared safely.
        const reclaimPath = path.join(sharedD, ".migrate.lock.reclaim");
        const staleMainLock = path.join(sharedD, ".migrate.lock");
        yield* fs.writeFileString(reclaimPath, "");
        yield* fs.writeFileString(
          staleMainLock,
          JSON.stringify({ pid: 99999999, ownerToken: "dead", createdAtMs: 1_700_000_000_000 }),
        );
        yield* Effect.promise(() => NodeFSP.utimes(reclaimPath, 1_700_000_000, 1_700_000_000));
        yield* fs.remove(path.join(sharedD, "brain"));
        const afterReclaimOk = yield* linkAntigravitySharedSessions({
          profileDirectory: profileD,
          sharedSessionsDirectory: sharedD,
          platform,
        });
        expect(afterReclaimOk).toBe(true);
        expect(yield* fs.exists(staleMainLock)).toBe(false);
        expect(yield* fs.exists(reclaimPath)).toBe(false);

        // H01-R5 regression: if shared DB is a symlink pointing back to source DB, refuse migration.
        const profileE = path.join(temp, "profile-e");
        const convE = path.join(profileE, "antigravity-acp", "conversations");
        const sharedE = path.join(temp, "shared-e");
        const sharedConvE = path.join(sharedE, "conversations");
        yield* fs.makeDirectory(convE, { recursive: true });
        yield* fs.makeDirectory(sharedConvE, { recursive: true });
        const srcDbE = path.join(convE, "linked.db");
        const dstDbE = path.join(sharedConvE, "linked.db");
        yield* fs.writeFileString(srcDbE, "real-db-e");
        const symlinkCreated = yield* Effect.promise(() =>
          NodeFSP.symlink(srcDbE, dstDbE, "file")
            .then(() => true)
            .catch(() => false),
        );
        if (symlinkCreated) {
          const linkedOk = yield* linkAntigravitySharedSessions({
            profileDirectory: profileE,
            sharedSessionsDirectory: sharedE,
            platform,
          });
          expect(linkedOk).toBe(false);
          expect(yield* fs.readFileString(srcDbE)).toBe("real-db-e");
        }

        // A lock older than 60s held by a LIVE PID must NOT be stolen or deleted.
        const liveLockPath = path.join(sharedRoot, ".migrate.lock");
        yield* fs.writeFileString(
          liveLockPath,
          JSON.stringify({
            pid: process.pid,
            ownerToken: "live-owner",
            createdAtMs: 1_700_000_000_000,
          }),
        );
        const lockedAttempt = yield* linkAntigravitySharedSessions({
          profileDirectory: profileA,
          sharedSessionsDirectory: sharedRoot,
          platform,
        });
        expect(lockedAttempt).toBe(false);
        const stillThere = yield* fs.readFileString(liveLockPath);
        expect(stillThere).toContain("live-owner");
        yield* fs.remove(liveLockPath);

        // If _shared-sessions itself is a symlink pointing elsewhere, both checks must reject it.
        const evilShared = path.join(temp, "evil-shared");
        const profileB = path.join(temp, "profile-b");
        const fakeSharedRoot = path.join(temp, "fake-root", "_shared-sessions");
        yield* fs.makeDirectory(evilShared, { recursive: true });
        yield* fs.makeDirectory(path.dirname(fakeSharedRoot), { recursive: true });
        yield* Effect.promise(() =>
          NodeFSP.symlink(evilShared, fakeSharedRoot, platform === "win32" ? "junction" : "dir"),
        );
        const badOk = yield* linkAntigravitySharedSessions({
          profileDirectory: profileB,
          sharedSessionsDirectory: fakeSharedRoot,
          platform,
        });
        expect(badOk).toBe(false);

        const rootB = path.join(temp, "fake-root", "profile-b");
        const badConv = path.join(rootB, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(path.dirname(badConv), { recursive: true });
        yield* fs.makeDirectory(path.join(evilShared, "conversations"), { recursive: true });
        yield* Effect.promise(() =>
          NodeFSP.symlink(
            path.join(evilShared, "conversations"),
            badConv,
            platform === "win32" ? "junction" : "dir",
          ),
        );
        const resolvedRootB = yield* Effect.promise(() => antigravityProfileRoot(rootB));
        expect(resolvedRootB).toBeDefined();
        const rejected = yield* Effect.promise(() =>
          antigravityManagedPath(resolvedRootB!, ["antigravity-acp", "conversations"], "directory"),
        );
        expect(rejected).toBeUndefined();

        // requireSharedSessions: true fails loudly when shared storage cannot be verified.
        const exit = yield* Effect.exit(
          prepareAntigravityProfile({
            profileDirectory: profileB,
            sharedSessionsDirectory: fakeSharedRoot,
            requireSharedSessions: true,
          }),
        );
        expect(exit._tag).toBe("Failure");
      }),
  );

  it.effect("never deletes a .staging-* directory inside the source profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped();
      const profileDir = path.join(tempDir, "profile");
      const sharedRoot = path.join(tempDir, "shared");
      const sourceStaging = path.join(
        profileDir,
        "antigravity-acp",
        "conversations",
        ".staging-source-keep",
      );
      const sentinelFile = path.join(sourceStaging, "important.db");
      yield* fs.makeDirectory(sourceStaging, { recursive: true });
      yield* fs.writeFileString(sentinelFile, "keep-me");
      yield* fs.makeDirectory(sharedRoot, { recursive: true });

      yield* prepareAntigravityProfile({
        profileDirectory: profileDir,
        sharedSessionsDirectory: sharedRoot,
      });

      const backupEntries = yield* fs.readDirectory(path.join(profileDir, "antigravity-acp"));
      const backupDir = backupEntries.find((name) => name.startsWith("conversations.backup-"));
      const preservedInSource =
        (yield* fs.exists(sentinelFile)) ||
        (backupDir !== undefined &&
          (yield* fs.exists(
            path.join(
              profileDir,
              "antigravity-acp",
              backupDir,
              ".staging-source-keep",
              "important.db",
            ),
          )));
      expect(preservedInSource).toBe(true);
    }),
  );

  it.effect("blocks migration when a conflicting .pb conversation file differs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped();
      const profileDir = path.join(tempDir, "profile");
      const sharedRoot = path.join(tempDir, "shared");
      const srcConvDir = path.join(profileDir, "antigravity-acp", "conversations");
      const dstConvDir = path.join(sharedRoot, "conversations");
      yield* fs.makeDirectory(srcConvDir, { recursive: true });
      yield* fs.makeDirectory(dstConvDir, { recursive: true });
      const srcPb = path.join(srcConvDir, "session-1.pb");
      const dstPb = path.join(dstConvDir, "session-1.pb");
      yield* fs.writeFileString(srcPb, "source-bytes");
      yield* fs.writeFileString(dstPb, "different-shared-bytes");

      const result = yield* prepareAntigravityProfile({
        profileDirectory: profileDir,
        sharedSessionsDirectory: sharedRoot,
      });

      expect(result.sharedSessionsReady).toBe(false);
      expect(yield* fs.readFileString(srcPb)).toBe("source-bytes");
      expect(yield* fs.readFileString(dstPb)).toBe("different-shared-bytes");
    }),
  );

  it.effect(
    "recovers from a leftover migration journal inside targetDir without touching source",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const profileDir = path.join(tempDir, "profile");
        const sharedRoot = path.join(tempDir, "shared");
        const srcConvDir = path.join(profileDir, "antigravity-acp", "conversations");
        const dstConvDir = path.join(sharedRoot, "conversations");
        yield* fs.makeDirectory(srcConvDir, { recursive: true });
        yield* fs.makeDirectory(dstConvDir, { recursive: true });
        const srcDb = path.join(srcConvDir, "session-j.db");
        const partialWal = path.join(dstConvDir, "session-j.db-wal");
        const journalPath = path.join(dstConvDir, ".migrate-journal-session-j.db.json");
        yield* fs.writeFileString(srcDb, "");
        yield* fs.writeFileString(partialWal, "partial-wal-from-crash");
        yield* fs.writeFileString(
          journalPath,
          JSON.stringify({
            phase: "renaming",
            moved: [
              {
                dst: partialWal,
                fromStaging: path.join(dstConvDir, ".staging-session-j.db-x", "session-j.db-wal"),
              },
            ],
          }),
        );

        yield* prepareAntigravityProfile({
          profileDirectory: profileDir,
          sharedSessionsDirectory: sharedRoot,
        });

        expect(yield* fs.exists(journalPath)).toBe(false);
        expect(yield* fs.exists(partialWal)).toBe(false);
        expect(yield* fs.readFileString(path.join(dstConvDir, "session-j.db"))).toBe("");
      }),
  );

  it.effect("keeps destination files when recovering a committed migration journal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped();
      const profileDir = path.join(tempDir, "profile");
      const sharedRoot = path.join(tempDir, "shared");
      const srcConvDir = path.join(profileDir, "antigravity-acp", "conversations");
      const dstConvDir = path.join(sharedRoot, "conversations");
      yield* fs.makeDirectory(srcConvDir, { recursive: true });
      yield* fs.makeDirectory(dstConvDir, { recursive: true });
      const committedDb = path.join(dstConvDir, "session-c.db");
      const journalPath = path.join(dstConvDir, ".migrate-journal-session-c.db.json");
      yield* fs.writeFileString(path.join(srcConvDir, "session-c.db"), "committed-bytes");
      yield* fs.writeFileString(committedDb, "committed-bytes");
      yield* fs.writeFileString(
        journalPath,
        JSON.stringify({
          phase: "committed",
          moved: [
            { dst: committedDb, fromStaging: path.join(dstConvDir, ".staging-c", "session-c.db") },
          ],
        }),
      );

      yield* prepareAntigravityProfile({
        profileDirectory: profileDir,
        sharedSessionsDirectory: sharedRoot,
      });

      expect(yield* fs.exists(journalPath)).toBe(false);
      expect(yield* fs.readFileString(committedDb)).toBe("committed-bytes");
    }),
  );

  it.effect(
    "aborts migration and keeps source profile isolated when SQLite quick_check fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const profileDir = path.join(tempDir, "profile");
        const sharedRoot = path.join(tempDir, "shared");
        const srcConvDir = path.join(profileDir, "antigravity-acp", "conversations");
        const dstConvDir = path.join(sharedRoot, "conversations");
        yield* fs.makeDirectory(srcConvDir, { recursive: true });
        const badDb = path.join(srcConvDir, "corrupt.db");
        const corruptBytes = Buffer.concat([
          Buffer.from("SQLite format 3\0", "utf8"),
          Buffer.alloc(128, 0xff),
        ]);
        yield* fs.writeFile(badDb, corruptBytes);

        const linked = yield* prepareAntigravityProfile({
          profileDirectory: profileDir,
          sharedSessionsDirectory: sharedRoot,
        });

        expect(linked.sharedSessionsReady).toBe(false);
        expect(yield* fs.exists(badDb)).toBe(true);
        expect(yield* fs.exists(path.join(dstConvDir, "corrupt.db"))).toBe(false);
      }),
  );

  it.effect(
    "aborts migration and keeps source profile isolated when .db header is not SQLite",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();
        const profileDir = path.join(tempDir, "profile");
        const sharedRoot = path.join(tempDir, "shared");
        const srcConvDir = path.join(profileDir, "antigravity-acp", "conversations");
        const dstConvDir = path.join(sharedRoot, "conversations");
        yield* fs.makeDirectory(srcConvDir, { recursive: true });
        const badHeaderDb = path.join(srcConvDir, "bad-header.db");
        yield* fs.writeFileString(badHeaderDb, "NOT-A-SQLITE-FILE-HEADER");

        const linked = yield* prepareAntigravityProfile({
          profileDirectory: profileDir,
          sharedSessionsDirectory: sharedRoot,
        });

        expect(linked.sharedSessionsReady).toBe(false);
        expect(yield* fs.exists(badHeaderDb)).toBe(true);
        expect(yield* fs.exists(path.join(dstConvDir, "bad-header.db"))).toBe(false);
      }),
  );
});
