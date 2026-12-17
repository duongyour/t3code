// oxlint-disable effecttsgo/node-builtin-import -- enables Node's module compile cache at process start, before any Effect runtime exists
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { resolvePortableModeFromDisk } from "@t3tools/shared/portableMode";
import { enablePreparedServerCache } from "../../../scripts/lib/server-compile-cache.ts";

// Linux /tmp is shared; macOS and Windows temp dirs are per user.
// AppImage mounts change paths each launch, so Node's path-keyed cache would miss and accumulate copies.
try {
  if (!process.env.APPIMAGE || process.env.ELECTRON_RUN_AS_NODE === "1") {
    const portableMode = resolvePortableModeFromDisk({
      env: process.env,
      isPackaged:
        process.env.ELECTRON_RUN_AS_NODE !== "1" &&
        !process.defaultApp &&
        !/[\\/]node_modules[\\/]electron[\\/]/i.test(process.execPath),
      execPath: process.execPath,
    });
    const cacheRoot =
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Loads before any Effect runtime.
      process.platform === "linux"
        ? process.env.XDG_CACHE_HOME || NodePath.join(NodeOS.homedir(), ".cache")
        : NodeOS.tmpdir();
    const directory = portableMode.enabled
      ? portableMode.compileCacheDir
      : NodePath.join(cacheRoot, "t3code", "compile-cache");
    const prepared =
      process.env.ELECTRON_RUN_AS_NODE === "1" &&
      enablePreparedServerCache(process.argv[1] ?? "", directory);
    if (!prepared && !process.env.APPIMAGE) {
      NodeModule.enableCompileCache(directory);
    }
  }
} catch {}
