/** A machine and why it is not reachable, in the protocol's words. The table is in docs/PROTOCOL.md, section 3. */
import type { ConnectionAttemptError, SupervisorConnectionState } from "@t3tools/client-runtime/connection";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import type { Env } from "../protocol.ts";
import { defined, short } from "./item.ts";

export interface EnvInput {
  id: string;
  label: string;
  baseUrl: string | undefined;
  state: SupervisorConnectionState;
  descriptor: ExecutionEnvironmentDescriptor | undefined;
  /** The rows are live, not from the cache. */
  live: boolean;
  /** When it was last connected in this run. After that a new attempt is a reconnection. */
  seenMs: number | undefined;
  scopes: readonly string[] | undefined;
  hidden: number;
  overLimit: number;
}

type Trouble = { reason: NonNullable<Env["reason"]>; fix: NonNullable<Env["fix"]> };

export function mapEnv(i: EnvInput): Env {
  const failure = i.state.lastFailure;
  const online = i.state.phase === "connected";
  const phase = phaseOf(i);
  const quiet = phase === "online" || phase === "syncing" || (phase === "connecting" && failure === null);
  const trouble = quiet ? undefined : troubleOf(i, failure);
  return defined<Env>({
    id: i.id, name: short(i.descriptor?.label ?? i.label) || i.id, icon: iconOf(i.descriptor), phase,
    reason: trouble?.reason, fix: trouble?.fix, detail: quiet || failure === null ? undefined : withoutAddresses(failure.detail),
    away_is_normal: i.descriptor?.alwaysOn === false || undefined, attempt: online ? undefined : i.state.attempt || undefined,
    retry_at_ms: online || i.state.retryAt === null ? undefined : Math.round(i.state.retryAt), seen_ms: i.seenMs,
    scopes: i.scopes && [...i.scopes].slice(0, 32), server_version: i.descriptor && short(i.descriptor.serverVersion),
    insecure: i.baseUrl?.startsWith("http:") || undefined, hidden: i.hidden || undefined, over_limit: i.overLimit || undefined,
  });
}

function phaseOf(i: EnvInput): Env["phase"] {
  switch (i.state.phase) {
    case "connected":
      return i.live ? "online" : "syncing";
    case "blocked":
      return "blocked";
    case "offline":
      return "offline";
    case "available":
      return i.state.desired ? "connecting" : "offline";
    default:
      return i.state.lastFailure === null && i.seenMs === undefined ? "connecting" : "reconnecting";
  }
}

function troubleOf(i: EnvInput, failure: ConnectionAttemptError | null): Trouble {
  if (i.state.network === "offline") return { reason: "headset_offline", fix: "wait" };
  if (failure === null) return i.state.phase === "offline" ? { reason: "headset_offline", fix: "wait" } : { reason: "unreachable", fix: "wait" };
  if (failure._tag === "ConnectionBlockedError") {
    switch (failure.reason) {
      case "authentication":
        // Without a cause the server only said no. `detail` then has its neutral words.
        return { reason: failure.hop === "device" ? "not_paired" : (AUTH[failure.failureCause ?? ""] ?? "expired"), fix: "pair" };
      case "permission":
        return { reason: "permission", fix: "pair" };
      case "unsupported":
        return failure.serverUpdateRequired || TOO_OLD.test(failure.detail) ? { reason: "server_too_old", fix: "update_server" } : { reason: "server_too_new", fix: "update_app" };
      case "configuration":
        return { reason: "configuration", fix: "pair" };
      default:
        return { reason: "other", fix: "retry" };
    }
  }
  switch (failure.reason) {
    case "approval-pending":
      return { reason: "approval_pending", fix: "approve_on_server" };
    case "timeout":
      return { reason: "timeout", fix: "wait" };
    case "network":
    case "transport":
    case "endpoint-unavailable":
      return { reason: "unreachable", fix: "wait" };
    default:
      return { reason: "server_error", fix: "retry" };
  }
}

/** T3 sets the flag only for servers that can update themselves; for the others just its words differ. The core asks for English. */
const TOO_OLD = /requires a newer server/i;

const AUTH: Partial<Record<string, Trouble["reason"]>> = {
  session_expired: "expired", session_revoked: "revoked", missing_credential: "not_paired",
  // The key or the clock is wrong, not the login; pairing again replaces both sides' idea of it.
  dpop_proof_rejected: "configuration", clock_skew: "configuration",
};

/** T3's words are for people, but may quote an address, and an address may carry a credential. */
export const withoutAddresses = (s: string): string => short(s.replace(/\b(?:https?|wss?|t3code):\/\/\S+/gi, "(address)"));

function iconOf(d: ExecutionEnvironmentDescriptor | undefined): Env["icon"] {
  const known = ["server", "cloud", "linux", "desktop", "laptop", "mac-mini", "mac-studio"] as const;
  const named = (d as { icon?: unknown } | undefined)?.icon;
  return known.find((k) => k === named) ?? (d?.platform.os === "linux" ? "linux" : undefined);
}
