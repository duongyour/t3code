// oxlint-disable-next-line effecttsgo/node-builtin-import -- Deterministic case-safe directory hash for managed Codex shadow homes.
import * as NodeCrypto from "node:crypto";
import type { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { resolveCodexHomeLayout } from "./Drivers/CodexHomeLayout.ts";

export function resolveCodexShadowHomePath(
  path: Path.Path,
  stateDir: string,
  instanceId: ProviderInstanceId,
): string {
  const hash = NodeCrypto.createHash("sha256").update(instanceId).digest("hex").slice(0, 32);
  return path.join(path.resolve(stateDir), "providers", "codex", hash, "shadow");
}

export const resolveManagedCodexHomeLayout = Effect.fn("resolveManagedCodexHomeLayout")(function* (
  stateDir: string,
  instanceId: ProviderInstanceId,
  config: CodexSettings,
) {
  const path = yield* Path.Path;
  const shadowHomePath =
    config.shadowHomePath.trim() ||
    (instanceId === "codex" ? "" : resolveCodexShadowHomePath(path, stateDir, instanceId));
  return yield* resolveCodexHomeLayout({
    ...config,
    shadowHomePath,
  });
});
