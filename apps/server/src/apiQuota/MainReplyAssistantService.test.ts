import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ApiQuotaError,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ApiQuotaService from "./ApiQuotaService.ts";
import * as MainReplyAssistantService from "./MainReplyAssistantService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettingsModule from "../serverSettings.ts";

const THREAD_ID = ThreadId.make("thread-main-reply-test");
const PROJECT_ID = ProjectId.make("project-main-reply-test");

function makeTestLayer(input: {
  readonly settings: ServerSettings;
  readonly onHttpPost?: (url: string, body: string) => { status: number; body: string };
}) {
  const settingsLayer = Layer.succeed(ServerSettingsModule.ServerSettingsService, {
    start: Effect.void,
    ready: Effect.void,
    getSettings: Effect.succeed(input.settings),
    updateSettings: () => Effect.succeed(input.settings),
    subscribeChanges: Effect.void,
  } as unknown as ServerSettingsModule.ServerSettingsService["Service"]);

  const secretsLayer = SecretResolver.layer.pipe(
    Layer.provide(settingsLayer),
    Layer.provide(NodeServices.layer),
  );

  const registryLayer = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getProviders: Effect.succeed([]),
  } as unknown as ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]);

  const installationGateLayer = Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, {
    assertReady: () => Effect.void,
  } as unknown as ProviderInstallationGate.ProviderInstallationGate["Service"]);

  const httpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const rawBody =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const reply = input.onHttpPost
          ? input.onHttpPost(request.url, rawBody)
          : {
              status: 200,
              body: JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        action: "reply",
                        reply: "Proceed with tests.",
                        reason: "",
                      }),
                    },
                  },
                ],
              }),
            };
        return HttpClientResponse.fromWeb(
          request,
          new Response(reply.body, {
            status: reply.status,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    ),
  );

  const persistenceLayer = SqlitePersistence.layerMemory;
  const apiQuotaLayer = ApiQuotaService.layer.pipe(Layer.provide(persistenceLayer));

  return MainReplyAssistantService.layer.pipe(
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(secretsLayer),
    Layer.provideMerge(registryLayer),
    Layer.provideMerge(installationGateLayer),
    Layer.provideMerge(httpLayer),
    Layer.provideMerge(apiQuotaLayer),
    Layer.provideMerge(persistenceLayer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeCrypto.layer),
  );
}

describe("MainReplyAssistantService", () => {
  it("parses REPLY:/PAUSE:/DONE: markers and fails closed to pause_for_user", () => {
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply("REPLY: Ship it.", "text_marker"),
      { action: "reply", reply: "Ship it.", reason: "" },
    );
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply("PAUSE: Need approval.", "text_marker"),
      { action: "pause_for_user", reply: "", reason: "Need approval." },
    );
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply("DONE: All checks pass.", "text_marker"),
      { action: "done", reply: "", reason: "All checks pass." },
    );
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply("unstructured chatter", "text_marker"),
      {
        action: "pause_for_user",
        reply: "",
        reason: "Assistant output did not match the expected REPLY:/PAUSE:/DONE: marker format.",
      },
    );
    assert.deepEqual(MainReplyAssistantService.parseAssistantReply("   ", "text_marker"), {
      action: "pause_for_user",
      reply: "",
      reason: "Assistant returned an empty reply.",
    });
    assert.deepEqual(MainReplyAssistantService.parseAssistantReply("not json", "json"), {
      action: "pause_for_user",
      reply: "",
      reason: "Assistant returned invalid JSON.",
    });
    assert.deepEqual(MainReplyAssistantService.parseAssistantReply("REPLY: Ship it.", "json"), {
      action: "pause_for_user",
      reply: "",
      reason: "Assistant returned invalid JSON.",
    });
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply(
        "REPLY: Ship it.\nPAUSE: Wait for signoff.",
        "text_marker",
      ),
      {
        action: "pause_for_user",
        reply: "",
        reason: "Assistant returned conflicting or misplaced control markers.",
      },
    );
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply(
        "Cần hỏi người dùng.\nREPLY: Tiếp tục",
        "text_marker",
      ),
      {
        action: "pause_for_user",
        reply: "",
        reason: "Assistant returned conflicting or misplaced control markers.",
      },
    );
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply("REPLY: A\nREPLY: B", "text_marker"),
      {
        action: "pause_for_user",
        reply: "",
        reason: "Assistant returned conflicting or misplaced control markers.",
      },
    );
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply(
        'Here is data: {"action":"reply","reply":"auto"}',
        "text_marker",
      ),
      {
        action: "pause_for_user",
        reply: "",
        reason: "Assistant output did not match the expected REPLY:/PAUSE:/DONE: marker format.",
      },
    );
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply("  PAUSE: Need review.", "text_marker"),
      {
        action: "pause_for_user",
        reply: "",
        reason: "Need review.",
      },
    );
    assert.deepEqual(
      MainReplyAssistantService.parseAssistantReply(
        'Result: {"action":"reply","reply":"auto"}',
        "json",
      ),
      {
        action: "pause_for_user",
        reply: "",
        reason: "Assistant returned invalid JSON.",
      },
    );
  });

  it.effect("rejects nonexistent and deleted threads", () => {
    const layer = makeTestLayer({ settings: DEFAULT_SERVER_SETTINGS });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* MainReplyAssistantService.MainReplyAssistantService;

      const missingError = yield* service.suggest({ threadId: THREAD_ID }).pipe(Effect.flip);
      assert.instanceOf(missingError, ApiQuotaError);
      assert.equal(missingError.message, "Thread not found.");

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES (
          ${PROJECT_ID}, 'Proj', '/tmp/proj', '[]', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          ${THREAD_ID}, ${PROJECT_ID}, 'Deleted thread', 'codex', 'full-access', 'default',
          '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '{}'
        )
      `;
      const deletedError = yield* service.suggest({ threadId: THREAD_ID }).pipe(Effect.flip);
      assert.equal(deletedError.message, "Thread not found.");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "filters rolled_back messages and never injects Gemini rotation peers for non-Google generators",
    () => {
      const requestedUrls: string[] = [];
      const requestedBodies: string[] = [];
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        textGenerators: {
          [ProviderInstanceId.make("local-openai")]: {
            kind: "openaiCompatible",
            enabled: true,
            label: "Local OpenAI",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "sk-openai-test",
          },
          [ProviderInstanceId.make("gemini-peer")]: {
            kind: "openaiCompatible",
            enabled: true,
            label: "Gemini Peer",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "gemini-peer-key",
          },
        },
        accountRotationByThread: {
          [THREAD_ID]: { enabled: true },
        },
      };
      const layer = makeTestLayer({
        settings,
        onHttpPost: (url, body) => {
          requestedUrls.push(url);
          requestedBodies.push(body);
          return {
            status: 503,
            body: JSON.stringify({ error: { message: "overloaded" } }),
          };
        },
      });
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* MainReplyAssistantService.MainReplyAssistantService;

        yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES (
          ${PROJECT_ID}, 'Proj', '/tmp/server-derived-proj', '[]', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json
        ) VALUES (
          ${THREAD_ID}, ${PROJECT_ID}, 'Active thread', 'codex', 'full-access', 'default',
          '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', NULL, '{"worktreePath":"/tmp/server-worktree"}'
        )
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json
        ) VALUES
          ('run-kept', ${THREAD_ID}, 1, 'codex', 'completed', '2026-07-01T00:00:00.000Z', '{}'),
          ('run-rolled-back', ${THREAD_ID}, 2, 'codex', 'rolled_back', '2026-07-01T00:00:01.000Z', '{}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES
          ('item-kept', ${THREAD_ID}, 'run-kept', 1, 'user_message', 'completed', '2026-07-01T00:00:00.000Z', '{"text":"Kept user prompt"}'),
          ('item-rolled', ${THREAD_ID}, 'run-rolled-back', 2, 'assistant_message', 'completed', '2026-07-01T00:00:01.000Z', '{"text":"Rolled back secret"}')
      `;

        const error = yield* service
          .suggest({
            threadId: THREAD_ID,
            modelSelection: {
              provider: "openai",
              instanceId: ProviderInstanceId.make("local-openai"),
              model: "gpt-4o-mini",
            } as never,
          })
          .pipe(Effect.flip);

        assert.instanceOf(error, ApiQuotaError);
        assert.equal(requestedUrls.length, 1);
        assert.equal(requestedUrls[0], "https://api.openai.com/v1/chat/completions");
        assert.include(requestedBodies[0]!, "Kept user prompt");
        assert.notInclude(requestedBodies[0]!, "Rolled back secret");
      }).pipe(Effect.provide(layer));
    },
  );
});
