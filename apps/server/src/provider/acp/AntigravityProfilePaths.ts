// oxlint-disable effecttsgo/node-builtin-import -- lstat proves no managed component is a link.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export const ANTIGRAVITY_SHARED_SESSION_DIRS = new Set(["conversations", "brain", "annotations"]);

/**
 * Proves a native runtime entry is at its literal path below the canonical profile (or inside an
 * explicitly verified shared session directory under `<parent>/_shared-sessions/<dir>`): every
 * other component exists with the expected type and none is a link. A link could point at another
 * child's transcript or another session's database outside the allowed store.
 */
export async function antigravityManagedPath(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: NodeFS.Stats } | undefined> {
  let current = profileRoot;
  let info: NodeFS.Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = NodePath.join(current, segment);
    info = await NodeFSP.lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (info === undefined) return undefined;
    if (info.isSymbolicLink()) {
      const isAllowedSharedDir =
        index === 1 &&
        segments[0] === "antigravity-acp" &&
        ANTIGRAVITY_SHARED_SESSION_DIRS.has(segment);
      if (!isAllowedSharedDir) return undefined;
      const sharedRootPath = NodePath.join(NodePath.dirname(profileRoot), "_shared-sessions");
      const sharedDirPath = NodePath.join(sharedRootPath, segment);
      const sharedRootInfo = await NodeFSP.lstat(sharedRootPath).catch(() => undefined);
      const sharedDirInfo = await NodeFSP.lstat(sharedDirPath).catch(() => undefined);
      if (
        sharedRootInfo === undefined ||
        sharedRootInfo.isSymbolicLink() ||
        !sharedRootInfo.isDirectory() ||
        sharedDirInfo === undefined ||
        sharedDirInfo.isSymbolicLink() ||
        !sharedDirInfo.isDirectory()
      ) {
        return undefined;
      }
      const expectedTarget = await NodeFSP.realpath(sharedDirPath).catch(() => undefined);
      const actualTarget = await NodeFSP.realpath(current).catch(() => undefined);
      if (expectedTarget === undefined || actualTarget !== expectedTarget) return undefined;
      const targetInfo = await NodeFSP.lstat(actualTarget).catch(() => undefined);
      if (targetInfo === undefined || targetInfo.isSymbolicLink() || !targetInfo.isDirectory()) {
        return undefined;
      }
      if (expectFile) return undefined;
      current = actualTarget;
      info = targetInfo;
      continue;
    }
    if (expectFile ? !info.isFile() : !info.isDirectory()) {
      return undefined;
    }
  }
  if (info === undefined) return undefined;
  return (await NodeFSP.realpath(current).catch(() => undefined)) === current
    ? { path: current, info }
    : undefined;
}

export const antigravityProfileRoot = (profileDirectory: string) =>
  NodeFSP.realpath(profileDirectory).catch(() => undefined);
