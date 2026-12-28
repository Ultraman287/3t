/** What T3's client-runtime asks of a platform, for a Node process without a screen. All else is T3's own code, unchanged. */
import { Connection, ConnectionBlockedError, Connectivity, type NetworkStatus, Wakeups } from "@t3tools/client-runtime/connection";
import * as P from "@t3tools/client-runtime/platform";
import { DpopProof, ManagedRelay } from "@t3tools/client-runtime/relay";
import { BackgroundActivity, layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import * as ClientState from "@t3tools/client-runtime/state/client-state";
import { PullRequestDiffLoader } from "@t3tools/client-runtime/state/pull-requests";
import { ShellSnapshotLoader } from "@t3tools/client-runtime/state/shell";
import { BoundedThreadSnapshotLoader, ThreadHistoryController } from "@t3tools/client-runtime/state/threads";
import { RelayWebClientId } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { WakeReason } from "../backend.ts";
import type { Log } from "../log.ts";
import type { Tailnet } from "../tailnet.ts";
import { loadOrCreateKey } from "./key.ts";
import { layerCache, layerCatalog } from "./store.ts";
import { boundedFetch, type Unknowns } from "./wire.ts";

/** Events from outside as a stream. Every reader gets every value. */
class Signal<A> {
  #readers = new Set<(value: A) => void>();
  readonly stream: Stream.Stream<A> = Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const reader = (value: A): void => void Queue.offerUnsafe(queue, value);
        this.#readers.add(reader);
        return reader;
      }),
      (reader) => Effect.sync(() => this.#readers.delete(reader)),
    ).pipe(Effect.andThen(Effect.never)),
  );
  emit(value: A): void {
    for (const reader of this.#readers) reader(value);
  }
}

const WAKEUPS: Record<WakeReason, Wakeups.ConnectionWakeup> = {
  // The sockets may still be alive after a minute on the desk: T3 probes them and keeps the good ones.
  worn: "application-active-probe",
  resumed: "application-active-long",
  network: "network-changed",
};

/** What the headset knows about itself and T3 cannot see. */
export class Signals {
  readonly wakeups = new Signal<Wakeups.ConnectionWakeup>();
  readonly network = new Signal<NetworkStatus>();
  #status: NetworkStatus = networkStatus();
  #timer: NodeJS.Timeout;

  constructor() {
    this.#timer = setInterval(() => this.#look(), 5_000);
  }
  get status(): NetworkStatus {
    return this.#status;
  }
  wake(why: WakeReason): void {
    this.#look();
    this.wakeups.emit(WAKEUPS[why]);
  }
  close(): void {
    clearInterval(this.#timer);
  }
  #look(): void {
    const now = networkStatus();
    if (now === this.#status) return;
    this.#status = now;
    this.network.emit(now);
  }
}

/** Only an address that leads out of the machine counts as a network. */
function networkStatus(): NetworkStatus {
  const out = Object.values(networkInterfaces()).flat().some((a) => a !== undefined && !a.internal && !a.address.startsWith("fe80:"));
  return out ? "online" : "offline";
}

const caps = P.ClientCapabilities;
const blocked = (reason: "unsupported" | "authentication", detail: string) => Effect.fail(new ConnectionBlockedError({ reason, detail }));

const layerCapabilities = (label: string) =>
  Layer.mergeAll(
    Layer.succeed(caps.CloudSession, caps.CloudSession.of({ identity: Effect.succeedNone, clerkToken: blocked("authentication", "T3 Connect is not used here") })),
    Layer.succeed(caps.PrimaryEnvironmentAuth, caps.PrimaryEnvironmentAuth.of({ bearerToken: Effect.succeedNone })),
    Layer.succeed(caps.RelayDeviceIdentity, caps.RelayDeviceIdentity.of({ deviceId: Effect.succeedNone })),
    Layer.succeed(caps.ClientPresentation, caps.ClientPresentation.of({ metadata: { label, deviceType: "unknown", os: "Linux" } })),
    // An unofficial client does not count itself in T3's statistics.
    Layer.succeed(caps.AnalyticsDevice, { enabled: () => false, id: Effect.succeedNone }),
    Layer.succeed(caps.SshEnvironmentGateway, caps.SshEnvironmentGateway.of({
      provision: () => blocked("unsupported", "SSH is not used here"),
      prepare: () => blocked("unsupported", "SSH is not used here"),
      disconnect: () => Effect.void,
    })),
    Layer.succeed(P.PlatformConnectionSource.PlatformConnectionSource, P.PlatformConnectionSource.PlatformConnectionSource.of({ registrations: Stream.empty })),
  );

const digest = (algorithm: Digest.Algorithm, data: Uint8Array) =>
  Effect.sync(() => new Uint8Array(createHash(algorithm.name.toLowerCase().replace("-", "")).update(data).digest()));
const layerCrypto = Layer.mergeAll(
  Layer.succeed(SecureRandom.SecureRandom, SecureRandom.make((n) => new Uint8Array(randomBytes(n)))),
  Layer.succeed(Digest.Digest, Digest.Digest.of({ digest, digestHex: (a, d) => Effect.map(digest(a, d), Hex.encode) })),
);

/** Node's WebSocket takes request headers, so the login never stands in an address. */
const layerWebSocket = (unknowns: Unknowns, tailnet: Tailnet) => Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
  const o = options !== undefined && typeof options === "object" && !Array.isArray(options) ? { headers: (options as { headers?: unknown }).headers } : options;
  const dispatcher = tailnet.dispatcherFor(new URL(url).hostname);
  const socket = new (globalThis.WebSocket as unknown as new (u: string, o?: unknown) => WebSocket)(url, dispatcher === undefined ? o : Array.isArray(o) || typeof o === "string" ? { protocols: o, dispatcher } : { ...o, dispatcher });
  const { host } = new URL(url);
  socket.addEventListener("message", ({ data }) => typeof data === "string" && unknowns.read(host, data));
  return socket as never;
});

/** Leaves out of the server's configuration what a reader without settings, pickers or shortcuts never shows. */
const configOptions = {
  omitKeybindings: true, sparseSettings: true, usageLimitSources: true, hostPressure: true, usageLimitsCommand: true,
  providerCatalogsOnDemand: true, providerCatalogDigests: true, providerStatusDeltas: true, modelCapabilityProfiles: true,
} as const;

export interface HostOptions {
  dir: string;
  label: string;
  signals: Signals;
  log: Log;
  unknowns: Unknowns;
  tailnet: Tailnet;
  /** The saved machines were damaged and are set aside. */
  loginsLost(): void;
}

export function layerHost(o: HostOptions) {
  // The key signer comes with T3's relay client. The relay itself is never contacted: nobody is signed in to it, and
  // the address cannot resolve.
  const relay = ManagedRelay.layer({ relayUrl: "https://relay.invalid", clientId: RelayWebClientId }).pipe(
    Layer.provideMerge(DpopProof.layerSigner({ keyStore: "indexed-db", loadOrCreateKey: loadOrCreateKey(join(o.dir, "key.json")) })),
  );
  const activity = BackgroundActivity.makeBackgroundActivity({
    clientKind: "mobile", clientId: Effect.succeed(`frame-${randomUUID()}`), appState: { current: () => "active", onChange: () => () => {} },
  });
  const platform = Layer.mergeAll(
    layerWebSocket(o.unknowns, o.tailnet), layerRemoteHttpClient(boundedFetch(o.unknowns, o.tailnet.fetch)), layerCrypto, layerCatalog(o.dir, o.loginsLost), layerCache(o.dir, o.log), layerCapabilities(o.label),
    Connectivity.layer({ status: Effect.sync(() => o.signals.status), changes: o.signals.network.stream }),
    Wakeups.layer({ changes: o.signals.wakeups.stream }),
  );
  return ClientState.layer().pipe(
    Layer.provideMerge(Layer.mergeAll(activity.layerReporter, ShellSnapshotLoader.layer, BoundedThreadSnapshotLoader.layer, PullRequestDiffLoader.layer, ThreadHistoryController.layer)),
    Layer.provideMerge(Connection.layerWithOptions({ ...configOptions, directWebSocketHeaders: true, pingInterval: "10 seconds" })),
    Layer.provideMerge(Layer.mergeAll(relay.pipe(Layer.provideMerge(platform)), activity.layerObserver)),
    // T3's log lines quote addresses and ids. The core logs its own.
    Layer.provideMerge(Logger.layer([])),
  );
}
