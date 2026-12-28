/**
 * Pairing with one server. T3's own onboarding asks for every right a link can give; this client asks for reading threads and files, and for
 * sending only when that is switched on, so the same steps are made here. Nothing is stored before the last step.
 */
import { bootstrapRemoteBearerSession, exchangeRemoteDpopAccessToken } from "@t3tools/client-runtime/authorization";
import {
  BearerConnectionCredential, BearerConnectionProfile, BearerConnectionRegistration, BearerConnectionTarget, DpopConnectionCredential, EnvironmentRegistry,
  orchestrationProtocolCompatibilityError,
} from "@t3tools/client-runtime/connection";
import { environmentEndpointUrl, fetchRemoteEnvironmentDescriptor } from "@t3tools/client-runtime/environment";
import * as P from "@t3tools/client-runtime/platform";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { readPairingAppLink, resolveRemotePairingTarget } from "@t3tools/shared/remote";
import * as Effect from "effect/Effect";
import type { Pairing } from "../backend.ts";
import { LIMITS } from "../protocol.ts";
import { isTailnetHost, type TailnetState } from "../tailnet.ts";
import { byteLength } from "../text.ts";

export const OPERATE = "orchestration:operate";
/** For pictures that an agent names by their path. T3 has no smaller right for that than reading files. */
export const FILES = "filesystem:read";
/** Never more than these. T3 grants those of them that the link allows, so the link decides. */
const scopes = (acts: boolean) => (acts ? (["orchestration:read", FILES, OPERATE] as const) : (["orchestration:read", FILES] as const));

export type Failure = NonNullable<Pairing["reason"]>;
export class PairingError extends Error {
  readonly _tag = "PairingError";
  readonly reason: Failure;
  readonly text: string;
  constructor(reason: Failure, text: string) {
    super(reason);
    this.reason = reason;
    this.text = text;
  }
}

export interface PairingInput {
  url: string;
  /** Asks for the right to send as well. */
  acts: boolean;
  tailnet: TailnetState;
  /** Known and not blocked: pairing it again would only replace a login that works. */
  alreadyPaired(env: string): boolean;
  step(step: Pairing["step"], more?: Partial<Pairing>): void;
}

/** The address a link names, without its code, or a refusal that does not quote the link. */
function targetOf(url: string) {
  try {
    // `t3 pair` also prints the link wrapped for T3's own apps.
    const target = resolveRemotePairingTarget({ pairingUrl: readPairingAppLink(url) ?? url });
    return { ...target, insecure: target.httpBaseUrl.startsWith("http:") };
  } catch {
    throw new PairingError("bad_link", "This is not a T3 pairing link");
  }
}

export const pair = Effect.fnUntraced(function* (input: PairingInput) {
  input.step("checking");
  const target = yield* Effect.try({ try: () => targetOf(input.url), catch: (e) => e as PairingError });
  const insecure = target.insecure ? { insecure: true } : {};
  // Before the code is spent, and before anything goes to whoever has that address on this network.
  if (isTailnetHost(new URL(target.httpBaseUrl).hostname) && input.tailnet !== "on" && input.tailnet !== "missing") {
    return yield* Effect.fail(new PairingError("needs_tailnet", "This address is only reachable through Tailscale, which is not connected here"));
  }
  input.step("reaching", insecure);
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl: target.httpBaseUrl }).pipe(
    Effect.mapError((e) => {
      const why = unreachable(e);
      const alone = input.tailnet === "missing" && isTailnetHost(new URL(target.httpBaseUrl).hostname);
      return alone ? new PairingError("needs_tailnet", "This address is only reachable through Tailscale, which is not installed here") : why;
    }),
  );
  const mismatch = orchestrationProtocolCompatibilityError(descriptor);
  if (mismatch !== null) {
    // Checked before the code is spent, so that the same link works after the update.
    return yield* Effect.fail(
      (descriptor.orchestrationProtocolVersion ?? 1) < ORCHESTRATION_PROTOCOL_VERSION
        ? new PairingError("server_too_old", `This machine runs T3 ${descriptor.serverVersion}, which is too old`)
        : new PairingError("server_too_new", `This machine runs T3 ${descriptor.serverVersion}. This app needs an update`),
    );
  }
  const env = descriptor.environmentId;
  // Such a machine could not be named to the interface, not even to forget it. The code is not spent yet.
  if (byteLength(env) > LIMITS.id) return yield* Effect.fail(new PairingError("other", "This machine has an id that this app cannot use"));
  if (input.alreadyPaired(env)) return yield* Effect.fail(new PairingError("already_paired", "This machine is already paired"));

  input.step("redeeming", { name: descriptor.label, ...insecure });
  const { metadata } = yield* P.ClientCapabilities.ClientPresentation;
  const grant = { httpBaseUrl: target.httpBaseUrl, credential: target.credential, clientMetadata: metadata, scopes: scopes(input.acts) };
  const credential = yield* descriptor.capabilities.accessTokenRenewal === true
    ? Effect.gen(function* () {
        const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
        const dpopProof = yield* signer
          .createProof({ method: "POST", url: environmentEndpointUrl(target.httpBaseUrl, "/oauth/token") })
          .pipe(Effect.mapError(() => new PairingError("cannot_store", "The device key cannot be stored on this headset")));
        const access = yield* exchangeRemoteDpopAccessToken({ ...grant, dpopProof }).pipe(Effect.mapError(refused));
        return new DpopConnectionCredential({ accessToken: access.access_token, expiresAtEpochMs: Date.now() + access.expires_in * 1_000 });
      })
    : // An older server cannot renew a login. This one ends after its time and then needs pairing again.
      bootstrapRemoteBearerSession(grant).pipe(Effect.mapError(refused), Effect.map((access) => new BearerConnectionCredential({ token: access.access_token })));

  input.step("saving", { name: descriptor.label, ...insecure });
  const connectionId = `bearer:${env}:${new URL(target.httpBaseUrl).origin}`;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  yield* registry
    .register(
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({ environmentId: env, label: descriptor.label, connectionId }),
        profile: new BearerConnectionProfile({ connectionId, environmentId: env, label: descriptor.label, httpBaseUrl: target.httpBaseUrl, wsBaseUrl: target.wsBaseUrl }),
        credential,
      }),
    )
    .pipe(
      Effect.andThen(registry.setCompatibility(env, null)),
      Effect.andThen(registry.setEnabled(env, true)),
      Effect.andThen(registry.retryNow(env)),
      Effect.mapError(() => new PairingError("cannot_store", "The login could not be stored on this headset")),
      Effect.tap(() => Effect.sync(() => input.step("done", { env, name: descriptor.label, ...insecure }))),
      // Stopped halfway, a login would be on the disk after "cancelled". A late cancel therefore meets a finished pairing.
      Effect.uninterruptible,
    );
});

type HttpError = { _tag?: string; reason?: string; credentialFailureReason?: string; status?: number };

function unreachable(e: unknown): PairingError {
  const tag = String((e as HttpError)._tag);
  return /Timeout/i.test(tag) ? new PairingError("timeout", "The machine did not answer in time") : new PairingError("unreachable", "The machine cannot be reached from this headset");
}

/** The server answered the code. Its words are not repeated, because they may name the code. */
function refused(e: unknown): PairingError {
  const { _tag = "", reason = "", credentialFailureReason = "" } = e as HttpError;
  const all = `${_tag} ${reason} ${credentialFailureReason}`;
  if (/Timeout/i.test(all)) return new PairingError("timeout", "The machine did not answer in time. The link may be used up");
  if (/expired/i.test(all)) return new PairingError("expired", "This link has expired. Make a new one in T3");
  if (/scope/i.test(all)) return new PairingError("no_read_scope", "This link does not allow reading. Make a new one in T3");
  // T3 gives one answer for a code that is wrong, used or too old.
  if (/AuthInvalid|invalid_credential|Unauthorized/i.test(all)) return new PairingError("used", "This link was used already or has expired. Make a new one in T3");
  if (/Forbidden|denied/i.test(all)) return new PairingError("denied", "The machine refused this link");
  return new PairingError("other", "Pairing did not work. Make a new link in T3 and try again");
}
