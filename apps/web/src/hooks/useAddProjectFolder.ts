import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  PROJECT_TRACKED_FOLDERS_MAX,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { msg, useMessages } from "gt-react";

import { getEnvironmentBrowsePlatform } from "../components/CommandPalette.logic";
import { resolveTrackedFolderInput } from "../components/settings/trackedFolders.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { readLocalApi } from "../localApi";
import { readProjects } from "../state/entities";
import { readEnvironment, readPrimaryEnvironmentId } from "../state/environments";
import { projectEnvironment } from "../state/projects";
import { readEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { resolveProjectPickerTarget } from "../wslPaths";

function sameFolderPath(left: string, right: string, platform: string): boolean {
  const normalizedLeft = left.replaceAll("\\", "/").replace(/\/+$/, "");
  const normalizedRight = right.replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "Win32" || platform === "Windows"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

export function findThreadProject(
  environmentId: EnvironmentId,
  projectId: ProjectId | null | undefined,
): EnvironmentProject | null {
  if (!projectId) return null;
  return (
    readProjects().find(
      (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
    ) ?? null
  );
}

export function useAddProjectFolder() {
  const m = useMessages();
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });

  return async (project: EnvironmentProject | null | undefined) => {
    if (!project) return;
    const api = readLocalApi();
    if (!api) return;
    if (!readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to add folder")),
          description: m(msg("This connection cannot change projects.")),
        }),
      );
      return;
    }
    if ((project.trackedFolders?.length ?? 0) >= PROJECT_TRACKED_FOLDERS_MAX) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to add folder")),
          description: m(msg("This project already has the maximum number of folders.")),
        }),
      );
      return;
    }
    if (!window.desktopBridge?.pickFolder) {
      toastManager.add({
        type: "info",
        title: m(msg("Folder picker unavailable")),
        description: m(msg("Add folders from Project settings in the web app.")),
      });
      return;
    }
    const environment = readEnvironment(project.environmentId);
    const primaryEnvironmentId = readPrimaryEnvironmentId();
    const browsePlatform = getEnvironmentBrowsePlatform(
      environment?.serverConfig?.environment.platform.os,
    );
    const desktopWslState =
      project.environmentId === primaryEnvironmentId && browsePlatform === "Linux"
        ? ((await window.desktopBridge.getWslState().catch(() => null)) ?? null)
        : null;
    let desktopInstanceId: string | null = null;
    if (
      environment !== null &&
      environment.displayUrl !== null &&
      isDesktopLocalConnectionTarget(environment.entry.target)
    ) {
      try {
        desktopInstanceId =
          window.desktopBridge
            .getLocalEnvironmentBootstraps()
            .find((bootstrap) => bootstrap.httpBaseUrl === environment.displayUrl)?.id ?? null;
      } catch {
        desktopInstanceId = null;
      }
    }
    const pickerTargetEnvironmentId = resolveProjectPickerTarget({
      browseEnvironmentId: project.environmentId,
      primaryEnvironmentId,
      desktopInstanceId,
      wslConfiguration: desktopWslState,
    });
    const picked = await settlePromise(() =>
      api.dialogs.pickFolder({
        ...(project.workspaceRoot ? { initialPath: project.workspaceRoot } : {}),
        ...(pickerTargetEnvironmentId ? { targetEnvironmentId: pickerTargetEnvironmentId } : {}),
      }),
    );
    if (picked._tag === "Failure" || !picked.value) return;

    const folder = resolveTrackedFolderInput({
      query: picked.value,
      listedDirectoryPath: null,
      exactEntryPath: picked.value,
      platform: browsePlatform,
    });
    if (!folder) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to add folder")),
          description: m(msg("Choose a valid folder path.")),
        }),
      );
      return;
    }
    const currentProject = findThreadProject(project.environmentId, project.id) ?? project;
    if ((currentProject.trackedFolders?.length ?? 0) >= PROJECT_TRACKED_FOLDERS_MAX) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to add folder")),
          description: m(msg("This project already has the maximum number of folders.")),
        }),
      );
      return;
    }
    if (
      sameFolderPath(folder.path, currentProject.workspaceRoot, browsePlatform) ||
      (currentProject.trackedFolders ?? []).some((existing) =>
        sameFolderPath(existing.path, folder.path, browsePlatform),
      )
    ) {
      toastManager.add({
        type: "info",
        title: m(msg("Folder already added")),
        description: folder.name,
      });
      return;
    }
    const result = await updateProject({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        trackFolders: [{ path: folder.path, name: folder.name }],
      },
    });
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: m(msg("Folder added")),
        description: folder.name,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: m(msg("Failed to add folder")),
          description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
        }),
      );
    }
  };
}
