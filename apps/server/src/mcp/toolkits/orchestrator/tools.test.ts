import { expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { OrchestratorToolkit } from "./tools.ts";

it("refuses a t3_thread_update whose fields do not fit its action", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  expect(Exit.isFailure(decode({ action: "rename" }))).toBe(true);
  expect(Exit.isFailure(decode({ action: "regenerate_title", title: "New" }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "rename", title: "New", environmentId: undefined }))).toBe(
    true,
  );
});

it("requires an explicit target and keeps identity fields out of title actions", () => {
  const decode = Schema.decodeUnknownExit(
    OrchestratorToolkit.tools.t3_thread_update.parametersSchema,
  );
  const identity = { role: "Audit", tag: "Tester" };
  for (const input of [
    { action: "set_identity", identity },
    { action: "clear_identity" },
    { action: "set_identity", threadId: "w" },
    { action: "clear_identity", threadId: "w", identity },
    { action: "rename", title: "x", identity },
  ])
    expect(Exit.isFailure(decode(input))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "set_identity", threadId: "w", identity }))).toBe(true);
  expect(Exit.isSuccess(decode({ action: "clear_identity", threadId: "w" }))).toBe(true);
});
