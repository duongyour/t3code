import { ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  quotaWindowFamily,
  selectSidebarQuotaWindows,
  selectSummaryQuotaWindows,
  summarizeAccountQuota,
} from "./accountQuota";

const NOW = Date.parse("2026-08-01T12:00:00.000Z");

describe("accountQuota helpers", () => {
  it("extracts 5h session windows and 5h+weekly summary windows for Antigravity", () => {
    const provider: Pick<ServerProvider, "driver" | "usageLimits"> = {
      driver: ProviderDriverKind.make("antigravity"),
      usageLimits: {
        checkedAt: "2026-08-01T11:59:00.000Z",
        windows: [
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude and GPT weekly",
            usedPercent: 10,
            resetsAt: "2026-08-07T12:00:00.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 86,
            resetsAt: "2026-08-05T12:00:00.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 0,
            resetsAt: "2026-08-01T16:00:00.000Z",
            windowDurationMins: 300,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 25,
            resetsAt: "2026-08-01T16:00:00.000Z",
            windowDurationMins: 300,
          },
        ],
      },
    };

    const status = summarizeAccountQuota(provider, NOW, false);
    expect(status?.kind).toBe("windows");
    if (status?.kind !== "windows") return;

    expect(status.windows.map((entry) => entry.window.id)).toEqual([
      "gemini-5h",
      "gemini-weekly",
      "3p-5h",
      "3p-weekly",
    ]);
    expect(status.minRemainingPercent).toBe(14);
    expect(status.tone).toBe("warning");
    expect(quotaWindowFamily(provider.driver, "gemini-5h")).toBe("gemini");
    expect(quotaWindowFamily(provider.driver, "3p-5h")).toBe("thirdParty");

    expect(selectSidebarQuotaWindows(status).map((entry) => entry.window.id)).toEqual([
      "gemini-5h",
      "3p-5h",
    ]);
    expect(
      selectSummaryQuotaWindows(provider.driver, status).map((entry) => entry.window.id),
    ).toEqual(["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"]);

    const usedMode = summarizeAccountQuota(provider, NOW, true);
    expect(usedMode?.kind).toBe("windows");
    if (usedMode?.kind !== "windows") return;
    expect(usedMode.windows[0]?.displayedPercent).toBe(0);
    expect(usedMode.windows[1]?.displayedPercent).toBe(86);
  });

  it("keeps primary 5h and weekly windows for Claude summary while dropping scoped weekly buckets", () => {
    const provider: Pick<ServerProvider, "driver" | "usageLimits"> = {
      driver: ProviderDriverKind.make("claudeAgent"),
      usageLimits: {
        checkedAt: "2026-08-01T11:59:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent: 95,
            resetsAt: "2026-08-01T14:00:00.000Z",
            windowDurationMins: 300,
          },
          {
            id: "seven_day",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            resetsAt: "2026-08-06T12:00:00.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "seven_day_sonnet",
            kind: "weekly",
            label: "Sonnet",
            usedPercent: 12,
            resetsAt: "2026-08-06T12:00:00.000Z",
            windowDurationMins: 10080,
          },
        ],
      },
    };

    const status = summarizeAccountQuota(provider, NOW, false);
    expect(status?.kind).toBe("windows");
    if (status?.kind !== "windows") return;

    expect(status.tone).toBe("error");
    expect(selectSidebarQuotaWindows(status).map((entry) => entry.window.id)).toEqual([
      "five_hour",
    ]);
    expect(
      selectSummaryQuotaWindows(provider.driver, status).map((entry) => entry.window.id),
    ).toEqual(["five_hour", "seven_day"]);
    expect(quotaWindowFamily(provider.driver, "five_hour")).toBe("default");
  });

  it("drops Codex individual balance when primary plan windows exist and surfaces non-window states", () => {
    const codex: Pick<ServerProvider, "driver" | "usageLimits"> = {
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt: "2026-08-01T11:59:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "session",
            label: "5h",
            usedPercent: 10,
            windowDurationMins: 300,
          },
          {
            id: "secondary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 20,
            windowDurationMins: 10080,
          },
          { id: "individual", kind: "other", label: "Credits", usedPercent: 100 },
        ],
      },
    };

    const codexStatus = summarizeAccountQuota(codex, NOW, false);
    expect(codexStatus?.kind).toBe("windows");
    if (codexStatus?.kind === "windows") {
      expect(codexStatus.windows.map((entry) => entry.window.id)).toEqual(["primary", "secondary"]);
    }

    expect(
      summarizeAccountQuota(
        {
          driver: ProviderDriverKind.make("antigravity"),
          usageLimits: {
            checkedAt: "2026-08-01T11:59:00.000Z",
            needsUsageAccess: true,
            windows: [],
          },
        },
        NOW,
        false,
      ),
    ).toEqual({
      kind: "needsUsageAccess",
      checkedAt: "2026-08-01T11:59:00.000Z",
    });

    expect(
      summarizeAccountQuota(
        {
          driver: ProviderDriverKind.make("antigravity"),
          usageLimits: {
            checkedAt: "2026-08-01T11:59:00.000Z",
            windows: [],
            unavailable: { reason: "probeFailed", message: "Could not read limits." },
          },
        },
        NOW,
        false,
      ),
    ).toEqual({
      kind: "unavailable",
      checkedAt: "2026-08-01T11:59:00.000Z",
      reason: "probeFailed",
      message: "Could not read limits.",
    });
  });
});
