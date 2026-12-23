import { msg } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";

export interface ThreadIdentityEntry {
  readonly role: string;
  readonly tag?: string | undefined;
}

export const PRESET_THREAD_IDENTITY_ROLES = [
  {
    id: "main" as const,
    role: "MAIN",
    description: msg("Orchestrator"),
  },
  {
    id: "worker" as const,
    role: "Worker",
    description: msg("Executor"),
  },
  {
    id: "review" as const,
    role: "Review",
    description: msg("Reviewer"),
  },
  {
    id: "audit" as const,
    role: "Audit",
    description: msg("Auditor"),
  },
  {
    id: "qa" as const,
    role: "QA",
    description: msg("Tester"),
  },
] as const;

export function describeThreadIdentityRole(role: string, resolve: MessageResolver): string {
  const normalized = role.trim().toLowerCase();
  if (normalized === "main") return resolve(msg("Orchestrator"));
  if (normalized === "worker") return resolve(msg("Executor"));
  if (normalized === "review") return resolve(msg("Reviewer"));
  if (normalized === "audit") return resolve(msg("Auditor"));
  if (normalized === "qa" || normalized === "test") return resolve(msg("Tester"));
  return role;
}

export { normalizeIdentityToken, resolveThreadIdentityTag } from "@t3tools/shared/threadIdentity";
