/**
 * What the core keeps on disk, for T3's client-runtime: the saved machines with their logins, and a cache of rows.
 * T3's own helpers decide what a record means; this file only reads and writes.
 *
 *   catalog.json            machines, addresses and logins, mode 600
 *   key.json                the device key, see key.ts
 *   cache/<machine>/        shell.json and config.json: rows and settings, to show something while a machine is away
 *
 * Threads are not cached: what was said in them does not stay on the headset.
 */
import { TokenStore } from "@t3tools/client-runtime/authorization";
import { ConnectionTransientError, CredentialStore, makePullRequestRoutingPermissions, ProfileStore, PullRequestRoutingPermissions } from "@t3tools/client-runtime/connection";
import * as P from "@t3tools/client-runtime/platform";
import { decodeStoredShellSnapshot } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readPrivate, writePrivate } from "../files.ts";
import { type Log, nameOf } from "../log.ts";

type Document = typeof P.ConnectionCatalogDocument.Type;
type Operation = ConstructorParameters<typeof P.ConnectionPersistenceError>[0]["operation"];
type Change = (d: Document) => Document;

const DocumentJson = Schema.fromJsonString(P.ConnectionCatalogDocument);
const decodeDocument = Schema.decodeSync(DocumentJson);
const encodeDocument = Schema.encodeSync(DocumentJson);

const persistence = (operation: Operation) => (e: unknown) => new P.ConnectionPersistenceError({ operation, message: nameOf(e) });

/** A catalog that makes no sense is set aside, never overwritten, and `lost` is told. One that cannot be read at all throws. */
export function layerCatalog(dir: string, lost: () => void) {
  const path = join(dir, "catalog.json");
  const stored = readPrivate(path);
  let doc: Document;
  try {
    doc = stored === undefined ? P.EMPTY_CONNECTION_CATALOG_DOCUMENT : decodeDocument(stored);
  } catch {
    // Without this every start would end here, and nobody could pair again.
    renameSync(path, `${path}.damaged-${Date.now()}`);
    doc = P.EMPTY_CONNECTION_CATALOG_DOCUMENT;
    lost();
  }
  const update = (change: Change): void => {
    const next = change(doc);
    writePrivate(path, encodeDocument(next));
    doc = next;
  };
  const get = <A>(read: (d: Document) => A) => Effect.sync(() => read(doc));
  const put = (operation: Operation, change: Change) => Effect.try({ try: () => update(change), catch: persistence(operation) });
  /** The connection stores report their failures as connection errors. */
  const keep = (change: Change) =>
    Effect.try({ try: () => update(change), catch: (e) => new ConnectionTransientError({ reason: "remote-unavailable", detail: `The login could not be stored: ${nameOf(e)}` }) });

  return Layer.mergeAll(
    Layer.succeed(P.Persistence.ConnectionTargetStore, P.Persistence.ConnectionTargetStore.of({
      list: get((d) => d.targets),
      listDisabled: get((d) => d.disabledEnvironmentIds),
      listRemoved: get((d) => d.removedEnvironmentIds ?? []),
      listPinned: get((d) => d.pinnedEnvironmentIds),
      listLastConnectedRoutes: get(P.lastConnectedRoutesFromCatalog),
    })),
    Layer.succeed(P.Persistence.ConnectionRegistrationStore, P.Persistence.ConnectionRegistrationStore.of({
      register: (registration, routes) => put("register-connection", (d) => P.registerConnectionInCatalog(d, registration, routes)),
      setRoutes: (id, routes) => put("set-connection-routes", (d) => P.setRoutesInCatalog(d, id, routes)),
      remove: (id, options) => put("remove-connection", (d) => P.removeConnectionFromCatalog(d, id, options)),
      setEnabled: (id, on) => put("set-connection-enabled", (d) => P.setConnectionEnabledInCatalog(d, id, on)),
      forgetRemoved: put("remove-connection", P.forgetRemovedConnectionsInCatalog),
      setPinned: (id, on) => put("set-connection-pinned", (d) => P.setConnectionPinnedInCatalog(d, id, on)),
      setLastConnectedRoute: (id, route) => put("set-connection-routes", (d) => P.setLastConnectedRouteInCatalog(d, id, route)),
    })),
    Layer.succeed(ProfileStore.ConnectionProfileStore, ProfileStore.make({
      get: (id) => get((d) => Option.fromUndefinedOr(d.profiles.find((p) => p.connectionId === id))),
      put: (profile) => keep((d) => ({ ...d, profiles: P.replaceCatalogValue(d.profiles, (p) => p.connectionId, profile) })),
      remove: (id) => keep((d) => ({ ...d, profiles: P.removeCatalogValue(d.profiles, (p) => p.connectionId, id) })),
    })),
    Layer.succeed(CredentialStore.ConnectionCredentialStore, CredentialStore.make({
      get: (id) => get((d) => Option.fromUndefinedOr(d.credentials.find((c) => c.connectionId === id)?.credential)),
      put: (connectionId, credential) =>
        keep((d) => ({ ...d, credentials: P.replaceCatalogValue(d.credentials, (c) => c.connectionId, { connectionId, credential }) })),
      remove: (id) => keep((d) => ({ ...d, credentials: P.removeCatalogValue(d.credentials, (c) => c.connectionId, id) })),
    })),
    Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, TokenStore.make({
      get: (id) => get((d) => Option.fromUndefinedOr(d.remoteDpopTokens.find((t) => t.environmentId === id))),
      put: (token) => keep((d) => P.putRemoteDpopTokenInCatalog(d, token)),
      remove: (id) => keep((d) => ({ ...d, remoteDpopTokens: P.removeCatalogValue(d.remoteDpopTokens, (t) => t.environmentId, id) })),
    })),
    // This client routes no pull requests; the registry asks for the service all the same.
    Layer.effect(PullRequestRoutingPermissions, makePullRequestRoutingPermissions({ read: Effect.succeed([]), write: () => Effect.void })),
  );
}

const StoredConfig = Schema.fromJsonString(Schema.Struct({ version: Schema.Literal(1), environmentId: EnvironmentId, config: ServerConfig }));
const decodeConfig = Schema.decodeUnknownEffect(StoredConfig);
const encodeConfig = Schema.encodeEffect(StoredConfig);

/** Rows and server settings. Settings too: without them the masks for groups and hidden tags would lapse while offline. */
export function layerCache(dir: string, log: Log) {
  // An id comes from a server, so it must not choose a path.
  const folder = (env: string): string => join(dir, "cache", createHash("sha256").update(env).digest("hex").slice(0, 32));
  const shell = (env: string): string => join(folder(env), "shell.json");
  const config = (env: string): string => join(folder(env), "config.json");
  const load = <A, E>(path: string, operation: Operation, decode: (raw: string) => Effect.Effect<Option.Option<A>, E>) =>
    Effect.try({ try: () => readPrivate(path), catch: persistence(operation) }).pipe(
      Effect.flatMap((raw) =>
        raw === undefined
          ? Effect.succeedNone
          : decode(raw).pipe(
              // A cache from another version is worth nothing; the server sends everything again.
              Effect.catch(() => Effect.sync(() => {
                log("cache: discarded, not readable");
                rmSync(path, { force: true });
                return Option.none<A>();
              })),
            ),
      ),
    );
  const save = (path: string, operation: Operation) => (text: string) => Effect.try({ try: () => writePrivate(path, text), catch: persistence(operation) });

  return Layer.sync(P.Persistence.EnvironmentCacheStore, () => {
    const encodeShell = P.makeStoredShellSnapshotEncoder({ rowsPerChunk: 16, yieldToHost: P.yieldToHostTimer });
    return P.Persistence.EnvironmentCacheStore.of({
      loadShell: (env) =>
        load(shell(env), "load-shell", (raw) =>
          decodeStoredShellSnapshot(raw).pipe(
            Effect.map((s) => (s.environmentId === env ? Option.some(s.origin === undefined ? s.snapshot : { ...s.snapshot, origin: s.origin }) : Option.none())),
          ),
        ),
      saveShell: (environmentId, snapshot, origin) =>
        encodeShell({ schemaVersion: P.ORCHESTRATION_CACHE_SCHEMA_VERSION, environmentId, snapshot, ...(origin === undefined ? {} : { origin }) }).pipe(
          Effect.mapError(persistence("save-shell")),
          Effect.flatMap(save(shell(environmentId), "save-shell")),
        ),
      loadServerConfig: (env) => load(config(env), "load-server-config", (raw) => decodeConfig(raw).pipe(Effect.map((s) => (s.environmentId === env ? Option.some(s.config) : Option.none())))),
      saveServerConfig: (environmentId, value) =>
        encodeConfig({ version: 1, environmentId, config: value }).pipe(Effect.mapError(persistence("save-server-config")), Effect.flatMap(save(config(environmentId), "save-server-config"))),
      clear: (env) => Effect.try({ try: () => rmSync(folder(env), { recursive: true, force: true }), catch: persistence("clear-environment") }),
      loadThread: () => Effect.succeedNone,
      saveThread: () => Effect.void,
      saveThreadIfNewer: () => Effect.succeed(false),
      removeThread: () => Effect.void,
      loadVcsRefs: () => Effect.succeedNone,
      saveVcsRefs: () => Effect.void,
      removeVcsRefs: () => Effect.void,
      clearVcsRefs: () => Effect.void,
    });
  });
}
