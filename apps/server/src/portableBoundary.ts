import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isPathWithinAnyRoot,
  isPortableModeEnv,
  resolvePortableProviderHome,
  resolvePortableRootDir,
  stripHostUsageDirectoryEnv,
} from "@t3tools/shared/portableMode";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export interface PortableBoundary {
  readonly enabled: boolean;
  readonly readerHome: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly resolveAllowedRoots: Effect.Effect<ReadonlyArray<string>>;
  readonly isAllowedPath: (
    targetPath: string,
    allowedRoots: ReadonlyArray<string>,
  ) => Effect.Effect<boolean>;
  readonly withReaderProcess: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * Resolves the server's Portable containment roots and sanitized reader process context
 * without mutating non-Portable behavior.
 */
export const makePortableBoundary = Effect.fnUntraced(function* (input: {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly fallbackHome: string;
}): Effect.fn.Return<PortableBoundary, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const enabled = isPortableModeEnv(input.environment);
  const portableRootDir = enabled
    ? resolvePortableRootDir(input.environment, input.platform)
    : undefined;
  const portableProviderHome = enabled
    ? resolvePortableProviderHome(input.environment, input.platform)
    : undefined;
  const readerHome = enabled ? (portableProviderHome ?? input.stateDir) : input.fallbackHome;
  const environment = enabled ? stripHostUsageDirectoryEnv(input.environment) : input.environment;
  const baseRoots = enabled
    ? [
        ...new Set(
          [input.baseDir, input.stateDir, portableRootDir, portableProviderHome]
            .filter((value): value is string => value !== undefined)
            .map((value) => path.resolve(value)),
        ),
      ]
    : [];

  const resolveRealAncestry = Effect.fnUntraced(function* (targetPath: string) {
    let current = path.resolve(targetPath);
    const trailing: Array<string> = [];
    for (;;) {
      const real = yield* fileSystem.realPath(current).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.orElseSucceed(() => ({ ok: false as const })),
      );
      if (real.ok) {
        return trailing.length === 0 ? real.value : path.join(real.value, ...trailing);
      }
      const parent = path.dirname(current);
      if (parent === current) return null;
      trailing.unshift(path.basename(current));
      current = parent;
    }
  });

  const resolveAllowedRoots = Effect.suspend(() =>
    !enabled
      ? Effect.succeed<ReadonlyArray<string>>([])
      : Effect.gen(function* () {
          const roots = new Set<string>(baseRoots);
          for (const root of baseRoots) {
            const canonical = yield* resolveRealAncestry(root);
            if (canonical !== null) roots.add(canonical);
          }
          return [...roots];
        }),
  );

  const isAllowedPath = Effect.fnUntraced(function* (
    targetPath: string,
    allowedRoots: ReadonlyArray<string>,
  ) {
    const resolved = path.resolve(targetPath);
    if (!isPathWithinAnyRoot(resolved, allowedRoots, input.platform)) return false;
    const canonical = yield* resolveRealAncestry(resolved);
    if (canonical === null) return false;
    return isPathWithinAnyRoot(canonical, allowedRoots, input.platform);
  });

  const withReaderProcess = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    enabled
      ? effect.pipe(
          Effect.provideService(HostProcess.HomeDirectory, readerHome),
          Effect.provideService(HostProcess.Environment, environment),
        )
      : effect;

  return {
    enabled,
    readerHome,
    environment,
    resolveAllowedRoots,
    isAllowedPath,
    withReaderProcess,
  };
});
