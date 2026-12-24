import {
  ApiQuotaError,
  DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT,
  type MainReplySuggestInput,
  type MainReplySuggestResult,
  type ModelSelection,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type TextGeneratorConfig,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TEXT_GENERATOR_DRIVERS } from "../textGeneration/textGeneratorDrivers.ts";
import * as ApiQuotaService from "./ApiQuotaService.ts";

const GOOGLE_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
const DEFAULT_GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash",
  "gemma-4-31b",
] as const;

const MAX_RECENT_MESSAGES = 6;
const MAX_TOTAL_CONTEXT_CHARS = 7_500;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const TRANSIENT_OVERLOAD_COOLDOWN_MS = 30_000;
const SUGGEST_TIMEOUT = "60 seconds";

const ReplyPayload = Schema.Struct({
  action: Schema.Literals(["reply", "pause_for_user", "done"]),
  reply: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
});
const decodeReplyPayload = Schema.decodeUnknownOption(ReplyPayload);

interface ThreadContextRow {
  readonly project_id: string;
  readonly payload_json: string;
  readonly deleted_at: string | null;
  readonly workspace_root: string | null;
}

const extractThreadWorktreePath = (payloadJson: string): string | null => {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    const raw = parsed.worktreePath;
    return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
};

const isGoogleBaseUrl = (baseUrl: string): boolean => {
  try {
    return new URL(baseUrl).hostname.toLowerCase().includes("googleapis.com");
  } catch {
    return false;
  }
};

const isDirectGeminiModel = (model: string): boolean => /(?:^|\/)(?:gemini|gemma)/i.test(model);

const stripGooglePrefix = (model: string): string => model.replace(/^google\//i, "").trim();

const extractMessageText = (type: string, payloadJson: string): string => {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    if (typeof parsed.text === "string") return parsed.text.trim();
    if (typeof parsed.message === "string") return parsed.message.trim();
    if (type === "user_message" && typeof parsed.content === "string") {
      return parsed.content.trim();
    }
    return "";
  } catch {
    return "";
  }
};

export const parseAssistantReply = (
  rawText: string,
  outputMode: "json" | "text_marker",
): {
  action: MainReplySuggestResult["action"];
  reply: string;
  reason: string;
} => {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (outputMode === "json") {
    try {
      const parsed = JSON.parse(cleaned) as unknown;
      const decoded = decodeReplyPayload(parsed);
      if (decoded._tag === "Some") {
        const action = decoded.value.action;
        const reply = (decoded.value.reply ?? "").trim();
        const reason = (decoded.value.reason ?? "").trim();
        if (action === "reply" && reply.length === 0) {
          return {
            action: "pause_for_user",
            reply: "",
            reason: reason || "Assistant returned an empty reply.",
          };
        }
        return { action, reply, reason };
      }
      return {
        action: "pause_for_user",
        reply: "",
        reason: "Assistant returned an unexpected JSON shape.",
      };
    } catch {
      return {
        action: "pause_for_user",
        reply: "",
        reason: "Assistant returned invalid JSON.",
      };
    }
  }

  // Strictly parse text_marker mode: exactly one marker line, and it must be the first non-empty line.
  const lines = cleaned.split(/\r?\n/).map((line) => line.trim());
  const firstNonEmpty = lines.find((line) => line.length > 0) ?? "";
  const parseMarkerLine = (
    line: string,
  ): { action: MainReplySuggestResult["action"]; body: string } | null => {
    const doneLine = /^DONE\s*:\s*(.*)$/i.exec(line);
    if (doneLine) return { action: "done", body: (doneLine[1] ?? "").trim() };
    const pauseLine = /^PAUSE\s*:\s*(.*)$/i.exec(line);
    if (pauseLine) return { action: "pause_for_user", body: (pauseLine[1] ?? "").trim() };
    const replyLine = /^REPLY\s*:\s*(.*)$/i.exec(line);
    if (replyLine) return { action: "reply", body: (replyLine[1] ?? "").trim() };
    return null;
  };
  const markers = lines
    .map(parseMarkerLine)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  if (markers.length === 0) {
    return {
      action: "pause_for_user",
      reply: "",
      reason:
        cleaned.length > 0
          ? "Assistant output did not match the expected REPLY:/PAUSE:/DONE: marker format."
          : "Assistant returned an empty reply.",
    };
  }
  const firstMarker = parseMarkerLine(firstNonEmpty);
  if (markers.length !== 1 || firstMarker === null) {
    return {
      action: "pause_for_user",
      reply: "",
      reason: "Assistant returned conflicting or misplaced control markers.",
    };
  }
  if (firstMarker.action === "done") {
    const reason = /^DONE\s*:\s*(.*)$/is.exec(cleaned)?.[1]?.trim() ?? firstMarker.body;
    return { action: "done", reply: "", reason };
  }
  if (firstMarker.action === "pause_for_user") {
    const reason = /^PAUSE\s*:\s*(.*)$/is.exec(cleaned)?.[1]?.trim() ?? firstMarker.body;
    return { action: "pause_for_user", reply: "", reason };
  }
  const reply = /^REPLY\s*:\s*(.+)$/is.exec(cleaned)?.[1]?.trim() ?? firstMarker.body;
  if (reply.length === 0) {
    return {
      action: "pause_for_user",
      reply: "",
      reason: "Assistant returned an empty reply.",
    };
  }
  return { action: "reply", reply: reply.slice(0, 1200), reason: "" };
};

const buildPrompt = (input: {
  readonly instructions: string;
  readonly messages: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>;
  readonly todoSummary?: string | undefined;
  readonly workersRunning?: boolean | undefined;
  readonly outputMode: "json" | "text_marker";
}): string => {
  const lines: string[] = [
    "You are a concise reply assistant helping the user respond to the MAIN coding-agent coordinator thread.",
    "",
    "INSTRUCTIONS:",
    input.instructions.trim() || DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT,
    "",
    input.outputMode === "json"
      ? 'Return ONLY valid JSON without markdown fences: {"action":"reply"|"pause_for_user"|"done","reply":"...","reason":"..."}'
      : 'Output format: start with "DONE: <reason>" if the goal is complete, "PAUSE: <reason>" if a human decision is required, or "REPLY: <short reply text>" to reply directly (no quotes or markdown fences).',
  ];
  if (input.workersRunning) {
    lines.push("", "STATUS: One or more sibling Worker threads are currently RUNNING.");
  }
  if (input.todoSummary && input.todoSummary.trim().length > 0) {
    lines.push("", "CURRENT GOAL / TODO_LIST:", input.todoSummary.trim().slice(0, 1500));
  }
  lines.push("", "RECENT CONVERSATION (oldest to newest):");
  for (const message of input.messages) {
    const label = message.role === "user" ? "USER" : "MAIN";
    lines.push(`[${label}]: ${message.text}`);
  }
  return lines.join("\n");
};

const cooldownDurationForError = (detail: string): number | null => {
  if (/429|rate.?limit|quota|usage.?limit|resource.?exhausted/i.test(detail)) {
    return RATE_LIMIT_COOLDOWN_MS;
  }
  if (/503|high demand|overloaded|try again later|temporarily unavailable/i.test(detail)) {
    return TRANSIENT_OVERLOAD_COOLDOWN_MS;
  }
  return null;
};

const findGeminiEnvEntry = (config: ProviderInstanceConfig | undefined) => {
  if (!config || !Array.isArray(config.environment)) return undefined;
  return config.environment.find(
    (entry) =>
      (entry.name === "GEMINI_API_KEY" || entry.name === "GOOGLE_API_KEY") &&
      (typeof entry.value === "string" ? entry.value.trim().length > 0 : true),
  );
};

interface DirectApiCandidate {
  readonly kind: "direct_api";
  readonly instanceId: string;
  readonly label: string;
  readonly driverKind: TextGeneratorConfig["kind"];
  readonly baseUrl: string;
  readonly apiKeyValue: TextGeneratorConfig["apiKey"];
  readonly model: string;
  readonly score: number;
}

interface ProviderCandidate {
  readonly kind: "provider";
  readonly instanceId: string;
  readonly selection: ModelSelection;
  readonly score: number;
}

export class MainReplyAssistantService extends Context.Service<
  MainReplyAssistantService,
  {
    readonly suggest: (
      input: MainReplySuggestInput,
    ) => Effect.Effect<MainReplySuggestResult, ApiQuotaError>;
  }
>()("t3/apiQuota/MainReplyAssistantService") {}

const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const sql = yield* SqlClient.SqlClient;
  const http = yield* HttpClient.HttpClient;
  const apiQuota = yield* ApiQuotaService.ApiQuotaService;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;

  const loadThreadContext = Effect.fn("MainReplyAssistantService.loadThreadContext")(function* (
    threadId: string,
  ) {
    const rows = yield* sql<ThreadContextRow>`
      SELECT t.project_id, t.payload_json, t.deleted_at, p.workspace_root
      FROM orchestration_v2_projection_threads t
      LEFT JOIN projection_projects p
        ON p.project_id = t.project_id AND p.deleted_at IS NULL
      WHERE t.thread_id = ${threadId}
      LIMIT 1
    `.pipe(
      Effect.mapError(
        (cause) => new ApiQuotaError({ message: "Failed to read thread context.", cause }),
      ),
    );
    const row = rows[0];
    if (!row || row.deleted_at !== null) {
      return yield* new ApiQuotaError({ message: "Thread not found." });
    }
    return {
      cwd:
        extractThreadWorktreePath(row.payload_json) ??
        (row.workspace_root && row.workspace_root.trim().length > 0
          ? row.workspace_root.trim()
          : process.cwd()),
    };
  });

  const loadRecentMessages = Effect.fn("MainReplyAssistantService.loadRecentMessages")(function* (
    threadId: string,
  ) {
    const rows = yield* sql<{ readonly type: string; readonly payload_json: string }>`
      SELECT i.type, i.payload_json
      FROM orchestration_v2_projection_turn_items i
      LEFT JOIN orchestration_v2_projection_runs r
        ON r.run_id = i.run_id AND r.thread_id = i.thread_id
      WHERE i.thread_id = ${threadId}
        AND i.type IN ('user_message', 'assistant_message')
        AND i.status = 'completed'
        AND (r.status IS NULL OR r.status != 'rolled_back')
      ORDER BY i.ordinal DESC, i.turn_item_id DESC
      LIMIT ${MAX_RECENT_MESSAGES}
    `.pipe(
      Effect.mapError(
        (cause) => new ApiQuotaError({ message: "Failed to read recent thread messages.", cause }),
      ),
    );
    const ordered = rows
      .toReversed()
      .map((row) => ({
        role: (row.type === "user_message" ? "user" : "assistant") as "user" | "assistant",
        text: extractMessageText(row.type, row.payload_json),
      }))
      .filter((entry) => entry.text.length > 0);

    let budget = MAX_TOTAL_CONTEXT_CHARS;
    const trimmed: Array<{ role: "user" | "assistant"; text: string }> = [];
    for (let index = ordered.length - 1; index >= 0 && budget > 0; index -= 1) {
      const entry = ordered[index]!;
      const cap = Math.min(budget, index === ordered.length - 1 ? 3_500 : 1_500);
      const text = entry.text.length > cap ? `${entry.text.slice(0, cap)}…` : entry.text;
      trimmed.unshift({ role: entry.role, text });
      budget -= text.length;
    }
    return trimmed;
  });

  const runDirectApiCandidate = Effect.fn("MainReplyAssistantService.runDirectApiCandidate")(
    function* (candidate: DirectApiCandidate, prompt: string) {
      const resolvedKey = yield* requireSettingsSecret(secrets, candidate.apiKeyValue).pipe(
        Effect.result,
      );
      if (resolvedKey._tag === "Failure") {
        const err = resolvedKey.failure;
        const message =
          typeof err === "object" &&
          err !== null &&
          "message" in err &&
          typeof err.message === "string"
            ? err.message
            : `Unable to resolve secret for ${candidate.label}.`;
        return {
          _tag: "Failure" as const,
          detail: message,
          secretError: true as const,
        };
      }
      const apiKey = resolvedKey.success;
      if (!apiKey.trim()) {
        return { _tag: "Failure" as const, detail: `${candidate.label} has no API key.` };
      }
      const driver = TEXT_GENERATOR_DRIVERS[candidate.driverKind];
      const generated = yield* driver
        .generateWithUsage(
          { baseUrl: candidate.baseUrl, apiKey, label: candidate.label },
          candidate.model,
          prompt,
        )
        .pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.result);

      if (generated._tag === "Success") {
        const replyResult = generated.success;
        yield* apiQuota.recordTurnUsage({
          instanceId: candidate.instanceId,
          model: candidate.model,
          requestCount: 1,
          ...(replyResult.inputTokens !== undefined
            ? { inputTokens: replyResult.inputTokens }
            : {}),
          ...(replyResult.outputTokens !== undefined
            ? { outputTokens: replyResult.outputTokens }
            : {}),
          ...(replyResult.totalTokens !== undefined
            ? { totalTokens: replyResult.totalTokens }
            : {}),
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        });
        const parsed = parseAssistantReply(replyResult.text, "json");
        return {
          _tag: "Success" as const,
          result: {
            ...parsed,
            generatorId: candidate.instanceId,
            model: candidate.model,
            ...(replyResult.inputTokens !== undefined
              ? { inputTokens: replyResult.inputTokens }
              : {}),
            ...(replyResult.outputTokens !== undefined
              ? { outputTokens: replyResult.outputTokens }
              : {}),
          } satisfies MainReplySuggestResult,
        };
      }
      const detail = generated.failure.detail;
      const cooldownMs = cooldownDurationForError(detail);
      if (cooldownMs !== null) {
        const cooldownNow = DateTime.toEpochMillis(yield* DateTime.now);
        yield* apiQuota.recordRateLimitCooldown({
          instanceId: candidate.instanceId,
          model: candidate.model,
          resetAtMs: cooldownNow + cooldownMs,
          nowMs: cooldownNow,
        });
      }
      return { _tag: "Failure" as const, detail };
    },
  );

  const runProviderCandidate = Effect.fn("MainReplyAssistantService.runProviderCandidate")(
    function* (candidate: ProviderCandidate, cwd: string, prompt: string) {
      const instanceId = ProviderInstanceId.make(candidate.instanceId);
      const outcome = yield* installationGate
        .execute(
          instanceId,
          registry.getInstance(instanceId).pipe(
            Effect.flatMap((instance) =>
              instance
                ? instance.textGeneration
                    .generateTranscriptionPostProcessing({
                      cwd,
                      prompt,
                      modelSelection: candidate.selection,
                    })
                    .pipe(
                      Effect.mapError(
                        (error) =>
                          new ApiQuotaError({
                            message: error.detail || "Provider reply generation failed.",
                            cause: error,
                          }),
                      ),
                    )
                : Effect.fail(
                    new ApiQuotaError({ message: `Provider '${instanceId}' not found.` }),
                  ),
            ),
          ),
        )
        .pipe(Effect.result);
      if (outcome._tag === "Success") {
        yield* apiQuota.recordTurnUsage({
          instanceId: candidate.instanceId,
          model: candidate.selection.model,
          requestCount: 1,
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        });
        const parsed = parseAssistantReply(outcome.success.transcription, "text_marker");
        return {
          _tag: "Success" as const,
          result: {
            ...parsed,
            generatorId: candidate.instanceId,
            model: candidate.selection.model,
          } satisfies MainReplySuggestResult,
        };
      }
      const detail = outcome.failure.message || "Provider reply generation failed.";
      const cooldownMs = cooldownDurationForError(detail);
      if (cooldownMs !== null) {
        const cooldownNow = DateTime.toEpochMillis(yield* DateTime.now);
        yield* apiQuota.recordRateLimitCooldown({
          instanceId: candidate.instanceId,
          model: candidate.selection.model,
          resetAtMs: cooldownNow + cooldownMs,
          nowMs: cooldownNow,
        });
      }
      return { _tag: "Failure" as const, detail };
    },
  );

  const suggest = Effect.fn("MainReplyAssistantService.suggest")(function* (
    input: MainReplySuggestInput,
  ) {
    if (input.workersRunning === true) {
      return {
        action: "pause_for_user" as const,
        reply: "",
        reason: "Sibling worker threads are still running.",
      };
    }
    const settings = yield* settingsService.getSettings.pipe(
      Effect.mapError(
        (cause) => new ApiQuotaError({ message: "Failed to read server settings.", cause }),
      ),
    );
    const threadContext = yield* loadThreadContext(input.threadId);
    const messages = yield* loadRecentMessages(input.threadId);
    if (messages.length === 0) {
      return {
        action: "pause_for_user" as const,
        reply: "",
        reason: "No completed messages in this thread yet.",
      };
    }

    const instructions =
      input.systemPrompt?.trim() ||
      settings.assistantPromptByThread[input.threadId]?.trim() ||
      DEFAULT_MAIN_REPLY_ASSISTANT_PROMPT;
    const savedSelection =
      input.modelSelection ?? settings.assistantModelSelectionByThread[input.threadId];
    const savedRotation = settings.assistantRotationByThread[input.threadId];
    const rotationEnabled = input.rotationEnabled ?? savedRotation?.enabled ?? false;
    const rotationGroupId =
      input.rotationGroupId !== undefined
        ? input.rotationGroupId
        : (savedRotation?.groupId ?? null);
    const hasExplicitGroup = rotationGroupId !== null && rotationGroupId.length > 0;
    const rotationGroup = hasExplicitGroup
      ? settings.accountRotationGroups.find((group) => group.id === rotationGroupId)
      : undefined;
    // Fail closed when the selected rotation group no longer exists.
    const allowlist = hasExplicitGroup ? new Set<string>(rotationGroup?.instanceIds ?? []) : null;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);

    const directCandidates: DirectApiCandidate[] = [];
    const seenDirectKeys = new Set<string>();
    const providerCandidates: ProviderCandidate[] = [];
    let discoverySecretError: string | null = null;

    const addDirectGeminiCandidates = (
      instanceId: string,
      label: string,
      apiKeyValue: TextGeneratorConfig["apiKey"],
      models: ReadonlyArray<string>,
      baseBonus = 0,
    ) =>
      Effect.forEach(models, (rawModel, idx) =>
        Effect.gen(function* () {
          const model = stripGooglePrefix(rawModel);
          const dedupeKey = `${instanceId}\0${model}`;
          if (seenDirectKeys.has(dedupeKey)) return;
          const status = yield* apiQuota.getRotationStatus({ instanceId, model, nowMs });
          if (status.managed && status.exhausted) return;
          seenDirectKeys.add(dedupeKey);
          directCandidates.push({
            kind: "direct_api",
            instanceId,
            label,
            driverKind: "openaiCompatible",
            baseUrl: GOOGLE_OPENAI_BASE_URL,
            apiKeyValue,
            model,
            score: (status.remainingPercent ?? 50) + baseBonus - idx * 0.01,
          });
        }),
      );

    const addGeminiRotationPeers = Effect.fn("MainReplyAssistantService.addGeminiRotationPeers")(
      function* (excludeId: string, preferredModel: string) {
        const normalizedPreferred = stripGooglePrefix(preferredModel);
        const rotationModels = [
          normalizedPreferred,
          ...DEFAULT_GEMINI_MODELS.filter((m) => m !== normalizedPreferred),
        ];
        for (const [instanceId, cfg] of Object.entries(settings.providerInstances)) {
          if (instanceId === excludeId || cfg.enabled === false) continue;
          if (allowlist && !allowlist.has(instanceId)) continue;
          const envEntry = findGeminiEnvEntry(cfg);
          if (!envEntry) continue;
          yield* addDirectGeminiCandidates(
            instanceId,
            cfg.displayName || instanceId,
            envEntry.value,
            rotationModels,
          );
        }
        for (const [generatorId, cfg] of Object.entries(settings.textGenerators)) {
          if (generatorId === excludeId || !cfg.enabled || !isGoogleBaseUrl(cfg.baseUrl)) continue;
          if (allowlist && !allowlist.has(generatorId)) continue;
          yield* addDirectGeminiCandidates(
            generatorId,
            cfg.label || generatorId,
            cfg.apiKey,
            rotationModels,
          );
        }
      },
    );

    if (savedSelection) {
      const selectedId = savedSelection.instanceId;
      const selectedConfig = settings.providerInstances[selectedId];
      const selectedGeminiEnv = findGeminiEnvEntry(selectedConfig);
      const selectedTextGen = settings.textGenerators[selectedId];
      const selectedAllowed = !allowlist || allowlist.has(selectedId);
      const selectedEnabled =
        selectedTextGen !== undefined ? selectedTextGen.enabled : selectedConfig?.enabled !== false;
      const isSelectedDirectGemini =
        selectedGeminiEnv !== undefined && isDirectGeminiModel(savedSelection.model);

      if (isSelectedDirectGemini && selectedGeminiEnv) {
        if (selectedAllowed && selectedEnabled) {
          const normalizedSelected = stripGooglePrefix(savedSelection.model);
          const selectedModels = rotationEnabled
            ? [normalizedSelected, ...DEFAULT_GEMINI_MODELS.filter((m) => m !== normalizedSelected)]
            : [normalizedSelected];
          yield* addDirectGeminiCandidates(
            selectedId,
            selectedConfig?.displayName || selectedId,
            selectedGeminiEnv.value,
            selectedModels,
            rotationEnabled ? 2 : 100,
          );
        }
        if (rotationEnabled) {
          yield* addGeminiRotationPeers(selectedId, savedSelection.model);
        }
      } else if (selectedTextGen !== undefined) {
        const isGoogle =
          selectedTextGen.kind === "openaiCompatible" && isGoogleBaseUrl(selectedTextGen.baseUrl);
        if (isGoogle) {
          if (selectedAllowed && selectedTextGen.enabled) {
            const normalizedSelected = stripGooglePrefix(savedSelection.model);
            const selectedModels = rotationEnabled
              ? [
                  normalizedSelected,
                  ...DEFAULT_GEMINI_MODELS.filter((m) => m !== normalizedSelected),
                ]
              : [normalizedSelected];
            yield* addDirectGeminiCandidates(
              selectedId,
              selectedTextGen.label || selectedId,
              selectedTextGen.apiKey,
              selectedModels,
              rotationEnabled ? 2 : 100,
            );
          }
          if (rotationEnabled) {
            yield* addGeminiRotationPeers(selectedId, savedSelection.model);
          }
        } else {
          if (selectedAllowed && selectedTextGen.enabled) {
            const status = yield* apiQuota.getRotationStatus({
              instanceId: selectedId,
              model: savedSelection.model,
              nowMs,
            });
            if (!(status.managed && status.exhausted)) {
              directCandidates.push({
                kind: "direct_api",
                instanceId: selectedId,
                label: selectedTextGen.label || selectedId,
                driverKind: selectedTextGen.kind,
                baseUrl: selectedTextGen.baseUrl,
                apiKeyValue: selectedTextGen.apiKey,
                model: savedSelection.model,
                score: (status.remainingPercent ?? 50) + (rotationEnabled ? 2 : 100),
              });
            }
          }
        }
      } else {
        if (selectedAllowed && selectedEnabled) {
          const primaryStatus = yield* apiQuota.getRotationStatus({
            instanceId: selectedId,
            model: savedSelection.model,
            nowMs,
          });
          if (!(primaryStatus.managed && primaryStatus.exhausted)) {
            providerCandidates.push({
              kind: "provider",
              instanceId: selectedId,
              selection: savedSelection,
              score: (primaryStatus.remainingPercent ?? 50) + (rotationEnabled ? 2 : 100),
            });
          }
        }
        if (rotationEnabled) {
          const selectedDriver = selectedConfig?.driver;
          for (const [instanceId, cfg] of Object.entries(settings.providerInstances)) {
            if (instanceId === selectedId || cfg.enabled === false) continue;
            if (allowlist && !allowlist.has(instanceId)) continue;
            if (selectedDriver !== undefined && cfg.driver !== selectedDriver) continue;
            const status = yield* apiQuota.getRotationStatus({
              instanceId,
              model: savedSelection.model,
              nowMs,
            });
            if (status.managed && status.exhausted) continue;
            providerCandidates.push({
              kind: "provider",
              instanceId,
              selection: {
                ...savedSelection,
                instanceId: ProviderInstanceId.make(instanceId),
              },
              score: status.remainingPercent ?? 50,
            });
          }
        }
      }
    } else {
      const preferred = input.preferredModel ? [stripGooglePrefix(input.preferredModel)] : [];
      const geminiModels = [
        ...preferred,
        ...DEFAULT_GEMINI_MODELS.filter((model) => !preferred.includes(model)),
      ];
      for (const [instanceId, cfg] of Object.entries(settings.providerInstances)) {
        if (cfg.enabled === false) continue;
        if (allowlist && !allowlist.has(instanceId)) continue;
        const envEntry = findGeminiEnvEntry(cfg);
        if (!envEntry) continue;
        yield* addDirectGeminiCandidates(
          instanceId,
          cfg.displayName || instanceId,
          envEntry.value,
          geminiModels,
        );
      }
      for (const [generatorId, cfg] of Object.entries(settings.textGenerators)) {
        if (!cfg.enabled) continue;
        if (allowlist && !allowlist.has(generatorId)) continue;
        const isGoogle = cfg.kind === "openaiCompatible" && isGoogleBaseUrl(cfg.baseUrl);
        if (isGoogle) {
          yield* addDirectGeminiCandidates(
            generatorId,
            cfg.label || generatorId,
            cfg.apiKey,
            geminiModels,
          );
          continue;
        }
        const resolvedKey = yield* requireSettingsSecret(secrets, cfg.apiKey).pipe(Effect.result);
        if (resolvedKey._tag === "Failure") {
          const err = resolvedKey.failure;
          const message =
            typeof err === "object" &&
            err !== null &&
            "message" in err &&
            typeof err.message === "string"
              ? err.message
              : `Unable to resolve secret for ${cfg.label || generatorId}.`;
          discoverySecretError = message;
          continue;
        }
        const apiKey = resolvedKey.success;
        if (!apiKey.trim()) continue;
        const driver = TEXT_GENERATOR_DRIVERS[cfg.kind];
        const listed = yield* driver
          .listModels({ baseUrl: cfg.baseUrl, apiKey, label: cfg.label || generatorId })
          .pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.orElseSucceed(() => []),
          );
        const picked =
          listed.find((entry) => /flash|mini|haiku|nano/i.test(entry.id))?.id ?? listed[0]?.id;
        if (!picked) continue;
        const status = yield* apiQuota.getRotationStatus({
          instanceId: generatorId,
          model: picked,
          nowMs,
        });
        if (status.managed && status.exhausted) continue;
        directCandidates.push({
          kind: "direct_api",
          instanceId: generatorId,
          label: cfg.label || generatorId,
          driverKind: cfg.kind,
          baseUrl: cfg.baseUrl,
          apiKeyValue: cfg.apiKey,
          model: picked,
          score: status.remainingPercent ?? 50,
        });
      }
      if (
        (directCandidates.length === 0 || rotationEnabled) &&
        settings.defaultModelSelection &&
        (!allowlist || allowlist.has(settings.defaultModelSelection.instanceId)) &&
        settings.providerInstances[settings.defaultModelSelection.instanceId]?.enabled !== false
      ) {
        const defaultStatus = yield* apiQuota.getRotationStatus({
          instanceId: settings.defaultModelSelection.instanceId,
          model: settings.defaultModelSelection.model,
          nowMs,
        });
        if (!(defaultStatus.managed && defaultStatus.exhausted)) {
          providerCandidates.push({
            kind: "provider",
            instanceId: settings.defaultModelSelection.instanceId,
            selection: settings.defaultModelSelection,
            score: 10,
          });
        }
      }
      if (!rotationEnabled && directCandidates.length > 1) {
        directCandidates.sort((left, right) => right.score - left.score);
        directCandidates.splice(1);
      }
    }

    // #28: When rotation is enabled and direct HTTP candidates are present, also allow falling
    // back to defaultModelSelection if every direct HTTP candidate fails (e.g. 503 overload).
    if (
      rotationEnabled &&
      directCandidates.length > 0 &&
      providerCandidates.length === 0 &&
      settings.defaultModelSelection &&
      (!allowlist || allowlist.has(settings.defaultModelSelection.instanceId)) &&
      settings.providerInstances[settings.defaultModelSelection.instanceId]?.enabled !== false
    ) {
      const defaultStatus = yield* apiQuota.getRotationStatus({
        instanceId: settings.defaultModelSelection.instanceId,
        model: settings.defaultModelSelection.model,
        nowMs,
      });
      if (!(defaultStatus.managed && defaultStatus.exhausted)) {
        providerCandidates.push({
          kind: "provider",
          instanceId: settings.defaultModelSelection.instanceId,
          selection: settings.defaultModelSelection,
          score: 10,
        });
      }
    }

    if (directCandidates.length === 0 && providerCandidates.length === 0) {
      return yield* new ApiQuotaError({
        message:
          discoverySecretError ??
          "No assistant account or API key available. Pick a model in the Assistant card.",
      });
    }

    directCandidates.sort((left, right) => right.score - left.score);
    providerCandidates.sort((left, right) => right.score - left.score);

    const runCandidates = Effect.gen(function* () {
      let lastError = "Failed to generate reply suggestion.";
      if (directCandidates.length > 0) {
        const jsonPrompt = buildPrompt({
          instructions,
          messages,
          todoSummary: input.todoSummary,
          workersRunning: input.workersRunning,
          outputMode: "json",
        });
        for (const candidate of directCandidates.slice(0, 8)) {
          const outcome = yield* runDirectApiCandidate(candidate, jsonPrompt);
          if (outcome._tag === "Success") return outcome.result;
          lastError = outcome.detail;
          if ("secretError" in outcome && outcome.secretError && !rotationEnabled) {
            return yield* new ApiQuotaError({ message: lastError });
          }
        }
      }
      if (providerCandidates.length > 0) {
        const markerPrompt = buildPrompt({
          instructions,
          messages,
          todoSummary: input.todoSummary,
          workersRunning: input.workersRunning,
          outputMode: "text_marker",
        });
        const cwd = threadContext.cwd;
        for (const candidate of providerCandidates.slice(0, 4)) {
          const latestStatus = yield* apiQuota.getRotationStatus({
            instanceId: candidate.instanceId,
            model: candidate.selection.model,
            nowMs: DateTime.toEpochMillis(yield* DateTime.now),
          });
          if (latestStatus.managed && latestStatus.exhausted) continue;
          const outcome = yield* runProviderCandidate(candidate, cwd, markerPrompt);
          if (outcome._tag === "Success") return outcome.result;
          lastError = outcome.detail;
        }
      }

      return yield* new ApiQuotaError({ message: lastError });
    });

    return yield* runCandidates.pipe(
      Effect.timeoutOrElse({
        duration: SUGGEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new ApiQuotaError({ message: "Reply assistant timed out after 60 seconds." }),
          ),
      }),
    );
  });

  const inFlightSuggestions = new Map<
    string,
    Deferred.Deferred<MainReplySuggestResult, ApiQuotaError>
  >();
  const recentSuggestions = new Map<
    string,
    { readonly result: MainReplySuggestResult; readonly expiresAtMs: number }
  >();
  const SUGGEST_DEDUPE_TTL_MS = 15_000;

  return MainReplyAssistantService.of({
    suggest: Effect.fn("MainReplyAssistantService.suggestWithTimeout")(function* (
      input: MainReplySuggestInput,
    ) {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const latestRunRows = yield* sql<{ readonly run_id: string }>`
        SELECT run_id
        FROM orchestration_v2_projection_runs
        WHERE thread_id = ${input.threadId}
        ORDER BY ordinal DESC
        LIMIT 1
      `.pipe(Effect.orElseSucceed(() => []));
      const dedupeKey = [
        input.threadId,
        latestRunRows[0]?.run_id ?? "none",
        input.workersRunning === undefined ? "<undef>" : String(input.workersRunning),
        input.preferredModel ?? "<undef>",
        input.modelSelection?.instanceId ?? "<undef>",
        input.modelSelection?.model ?? "<undef>",
        input.rotationEnabled === undefined ? "<undef>" : String(input.rotationEnabled),
        input.rotationGroupId === undefined
          ? "<undef>"
          : input.rotationGroupId === null
            ? "<null>"
            : `s:${input.rotationGroupId}`,
        input.todoSummary ?? "<undef>",
        input.systemPrompt ?? "<undef>",
      ].join("\0");
      const cached = recentSuggestions.get(dedupeKey);
      if (cached !== undefined && cached.expiresAtMs > nowMs) {
        return cached.result;
      }
      if (cached !== undefined) {
        recentSuggestions.delete(dedupeKey);
      }
      const existing = inFlightSuggestions.get(dedupeKey);
      if (existing !== undefined) {
        return yield* Deferred.await(existing);
      }
      const deferred = yield* Deferred.make<MainReplySuggestResult, ApiQuotaError>();
      const exit = yield* Effect.uninterruptibleMask((restore) => {
        // Set the entry and attach onExit inside the uninterruptible region so an early interrupt cannot orphan followers.
        inFlightSuggestions.set(dedupeKey, deferred);
        return restore(
          suggest(input).pipe(
            Effect.timeoutOrElse({
              duration: SUGGEST_TIMEOUT,
              orElse: () =>
                Effect.fail(
                  new ApiQuotaError({ message: "Reply assistant timed out after 60 seconds." }),
                ),
            }),
          ),
        ).pipe(
          Effect.onExit((settled) =>
            Deferred.done(deferred, settled).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (inFlightSuggestions.get(dedupeKey) === deferred) {
                    inFlightSuggestions.delete(dedupeKey);
                  }
                }),
              ),
            ),
          ),
          Effect.exit,
        );
      });
      if (Exit.isSuccess(exit)) {
        const doneMs = DateTime.toEpochMillis(yield* DateTime.now);
        if (recentSuggestions.size > 128) {
          const oldest = recentSuggestions.keys().next().value;
          if (oldest !== undefined) recentSuggestions.delete(oldest);
        }
        recentSuggestions.set(dedupeKey, {
          result: exit.value,
          expiresAtMs: doneMs + SUGGEST_DEDUPE_TTL_MS,
        });
        return exit.value;
      }
      return yield* Effect.failCause(exit.cause);
    }),
  });
});

export const layer = Layer.effect(MainReplyAssistantService, make);
