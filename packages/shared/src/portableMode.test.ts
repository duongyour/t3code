import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  applyPortableModeToProcessEnv,
  isPathWithinAnyRoot,
  isPortableModeEnv,
  PORTABLE_COMPILE_CACHE_DIRNAME,
  PORTABLE_DATA_DIR_NAME,
  PORTABLE_DIR_ENV,
  PORTABLE_ENV,
  PORTABLE_FLAG_FILE_NAME,
  PORTABLE_PROVIDER_HOME_DIRNAME,
  PORTABLE_PROVIDER_HOME_ENV,
  PORTABLE_T3_HOME_DIRNAME,
  PORTABLE_USER_DATA_DIRNAME,
  resolvePortableMode,
  resolvePortableModeFromDisk,
  resolvePortableProviderHome,
  resolvePortableRootDir,
  stripHostUsageDirectoryEnv,
} from "./portableMode.ts";

describe("portableMode", () => {
  it("stays disabled for unpackaged runs without env opt-in even if disk markers exist", () => {
    const state = resolvePortableMode({
      env: {},
      isPackaged: false,
      execPath: "C:\\Apps\\T3Code\\T3 Code.exe",
      platform: "win32",
      exists: () => true,
      isDirectory: () => true,
    });

    expect(state).toEqual({ enabled: false });
  });

  it("detects packaged portable mode from portable.flag or data directory beside executable", () => {
    const fromFlag = resolvePortableMode({
      env: {},
      isPackaged: true,
      execPath: "D:\\Portable\\T3 Code.exe",
      platform: "win32",
      exists: (target) => target === `D:\\Portable\\${PORTABLE_FLAG_FILE_NAME}`,
      isDirectory: () => false,
    });
    expect(fromFlag).toEqual({
      enabled: true,
      reason: "flag-file",
      rootDir: `D:\\Portable\\${PORTABLE_DATA_DIR_NAME}`,
      userDataDir: `D:\\Portable\\${PORTABLE_DATA_DIR_NAME}\\${PORTABLE_USER_DATA_DIRNAME}`,
      t3HomeDir: `D:\\Portable\\${PORTABLE_DATA_DIR_NAME}\\${PORTABLE_T3_HOME_DIRNAME}`,
      providerHomeDir: `D:\\Portable\\${PORTABLE_DATA_DIR_NAME}\\${PORTABLE_PROVIDER_HOME_DIRNAME}`,
      compileCacheDir: `D:\\Portable\\${PORTABLE_DATA_DIR_NAME}\\${PORTABLE_COMPILE_CACHE_DIRNAME}`,
    });

    const fromDataDir = resolvePortableMode({
      env: {},
      isPackaged: true,
      execPath: "D:\\Portable\\T3 Code.exe",
      platform: "win32",
      exists: () => false,
      isDirectory: (target) => target === `D:\\Portable\\${PORTABLE_DATA_DIR_NAME}`,
    });
    expect(fromDataDir.enabled).toBe(true);
    if (fromDataDir.enabled) {
      expect(fromDataDir.reason).toBe("data-dir");
      expect(fromDataDir.t3HomeDir).toBe(
        `D:\\Portable\\${PORTABLE_DATA_DIR_NAME}\\${PORTABLE_T3_HOME_DIRNAME}`,
      );
    }

    const withoutMarkers = resolvePortableMode({
      env: {},
      isPackaged: true,
      execPath: "D:\\Portable\\T3 Code.exe",
      platform: "win32",
      exists: () => false,
      isDirectory: () => false,
    });
    expect(withoutMarkers).toEqual({ enabled: false });
  });

  it("honors explicit env overrides, case-insensitive keys, and falsy kill-switch", () => {
    const disabledByFlag = resolvePortableMode({
      env: { [PORTABLE_ENV]: "0" },
      isPackaged: true,
      execPath: "D:\\Portable\\T3 Code.exe",
      platform: "win32",
      exists: () => true,
      isDirectory: () => true,
    });
    expect(disabledByFlag).toEqual({ enabled: false });

    const enabledByFlag = resolvePortableMode({
      env: { [PORTABLE_ENV]: "1" },
      isPackaged: false,
      execPath: "D:\\Dev\\electron.exe",
      platform: "win32",
      exists: () => false,
      isDirectory: () => false,
    });
    expect(enabledByFlag).toMatchObject({
      enabled: true,
      reason: "portable-flag-env",
      rootDir: `D:\\Dev\\${PORTABLE_DATA_DIR_NAME}`,
    });

    // Explicit T3CODE_PORTABLE_DIR wins even when T3CODE_PORTABLE=0 is inherited.
    const explicitDir = resolvePortableMode({
      env: {
        t3code_portable: "false",
        t3code_portable_dir: "E:\\CustomPortable",
        t3code_portable_provider_home: "E:\\CustomHome",
      },
      isPackaged: false,
      execPath: "D:\\Dev\\electron.exe",
      platform: "win32",
      exists: () => false,
      isDirectory: () => false,
    });
    expect(explicitDir).toEqual({
      enabled: true,
      reason: "portable-dir-env",
      rootDir: "E:\\CustomPortable",
      userDataDir: `E:\\CustomPortable\\${PORTABLE_USER_DATA_DIRNAME}`,
      t3HomeDir: `E:\\CustomPortable\\${PORTABLE_T3_HOME_DIRNAME}`,
      providerHomeDir: "E:\\CustomHome",
      compileCacheDir: `E:\\CustomPortable\\${PORTABLE_COMPILE_CACHE_DIRNAME}`,
    });
  });

  it("detects env helpers and applies normalized portable variables without overriding USERPROFILE", () => {
    expect(isPortableModeEnv({})).toBe(false);
    expect(isPortableModeEnv({ [PORTABLE_ENV]: "true" })).toBe(true);
    expect(isPortableModeEnv({ [PORTABLE_ENV]: "false" })).toBe(false);
    expect(isPortableModeEnv({ t3code_portable_dir: "D:\\Port\\data" })).toBe(true);
    expect(isPortableModeEnv({ t3code_portable_provider_home: "D:\\Port\\provider-home" })).toBe(
      true,
    );

    expect(resolvePortableRootDir({ t3code_portable_dir: "D:\\Port\\data" }, "win32")).toBe(
      "D:\\Port\\data",
    );
    expect(resolvePortableRootDir({}, "win32")).toBeUndefined();

    expect(resolvePortableProviderHome({}, "win32")).toBeUndefined();
    expect(resolvePortableProviderHome({ [PORTABLE_DIR_ENV]: "D:\\Port\\data" }, "win32")).toBe(
      `D:\\Port\\data\\${PORTABLE_PROVIDER_HOME_DIRNAME}`,
    );
    expect(
      resolvePortableProviderHome(
        {
          [PORTABLE_DIR_ENV]: "D:\\Port\\data",
          [PORTABLE_PROVIDER_HOME_ENV]: "D:\\OverrideHome",
        },
        "win32",
      ),
    ).toBe("D:\\OverrideHome");

    expect(
      stripHostUsageDirectoryEnv({
        HOME: "C:\\Users\\Host",
        userprofile: "C:\\Users\\Host",
        CODEX_HOME: "C:\\Users\\Host\\.codex",
        ANTIGRAVITY_DATA_DIR: "C:\\Users\\Host\\.gemini\\antigravity",
        T3CODE_PORTABLE_DIR: "D:\\Port\\data",
        PATH: "C:\\Windows\\System32",
      }),
    ).toEqual({
      T3CODE_PORTABLE_DIR: "D:\\Port\\data",
      PATH: "C:\\Windows\\System32",
    });

    expect(
      isPathWithinAnyRoot(
        "d:\\port\\data\\provider-home\\.codex\\sessions",
        ["D:\\Port\\data\\provider-home"],
        "win32",
      ),
    ).toBe(true);
    expect(isPathWithinAnyRoot("D:\\Port\\data-other\\file", ["D:\\Port\\data"], "win32")).toBe(
      false,
    );
    expect(isPathWithinAnyRoot("C:\\Users\\Host\\.claude", ["D:\\Port\\data"], "win32")).toBe(
      false,
    );

    const env: NodeJS.ProcessEnv = {
      USERPROFILE: "C:\\Users\\RealUser",
      t3code_home: "C:\\OldHome",
    };
    const state = resolvePortableMode({
      env: { [PORTABLE_DIR_ENV]: "D:\\Port\\data" },
      isPackaged: true,
      execPath: "D:\\Port\\T3 Code.exe",
      platform: "win32",
      exists: () => false,
      isDirectory: () => false,
    });
    applyPortableModeToProcessEnv(env, state);
    expect(env).toEqual({
      USERPROFILE: "C:\\Users\\RealUser",
      T3CODE_PORTABLE_DIR: "D:\\Port\\data",
      T3CODE_PORTABLE_PROVIDER_HOME: `D:\\Port\\data\\${PORTABLE_PROVIDER_HOME_DIRNAME}`,
      T3CODE_HOME: `D:\\Port\\data\\${PORTABLE_T3_HOME_DIRNAME}`,
      T3CODE_DISABLE_AUTO_UPDATE: "1",
    });
  });

  it.effect("resolvePortableModeFromDisk detects live portable.flag and data directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-portable-mode-" });
      const execPath = path.join(root, "T3 Code.exe");

      expect(resolvePortableModeFromDisk({ env: {}, isPackaged: true, execPath })).toEqual({
        enabled: false,
      });

      yield* fs.writeFileString(path.join(root, PORTABLE_FLAG_FILE_NAME), "");
      const fromFlag = resolvePortableModeFromDisk({ env: {}, isPackaged: true, execPath });
      expect(fromFlag).toMatchObject({
        enabled: true,
        reason: "flag-file",
        rootDir: path.join(root, PORTABLE_DATA_DIR_NAME),
      });

      yield* fs.remove(path.join(root, PORTABLE_FLAG_FILE_NAME));
      yield* fs.makeDirectory(path.join(root, PORTABLE_DATA_DIR_NAME));
      const fromData = resolvePortableModeFromDisk({ env: {}, isPackaged: true, execPath });
      expect(fromData).toMatchObject({
        enabled: true,
        reason: "data-dir",
        rootDir: path.join(root, PORTABLE_DATA_DIR_NAME),
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
