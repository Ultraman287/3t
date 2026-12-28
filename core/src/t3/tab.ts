/** A browser tab that runs on the server, once or live. T3 streams it over a socket of its own, and asks only for reading. */
import { createPreviewStreamClient, PREVIEW_STREAM_BASE_PATH, type PreviewStreamClient } from "@t3tools/client-runtime/preview/server-browser-stream";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import * as Effect from "effect/Effect";
import { AssetError } from "../assets.ts";
import type { Look } from "../watch.ts";

type DeviceHubAccess = Effect.Success<ReturnType<typeof resolveDeviceHubAccess>>;

/** About what a card can show. The server scales down, so a larger page costs no more. */
const FRAME = { maxWidth: 1600, maxHeight: 1200 };
const WAIT_MS = 15_000;

export const accessOf = (prepared: PreparedConnection) => resolveDeviceHubAccess({ prepared, hubBasePath: PREVIEW_STREAM_BASE_PATH });

export const captureTab = (prepared: PreparedConnection, threadId: string, tabId: string) =>
  accessOf(prepared).pipe(
    Effect.flatMap((access) =>
      Effect.tryPromise({
        try: () =>
          new Promise<Uint8Array>((resolve, reject) => {
            const finish = (end: () => void): void => {
              clearTimeout(timer);
              // Stopped after this call returns: the client reports events while it is still starting.
              queueMicrotask(() => client.stop());
              end();
            };
            const fail = (reason: "offline" | "scope" | "gone" | "other") => (): void => finish(() => reject(new AssetError(reason)));
            const timer = setTimeout(fail("offline"), WAIT_MS);
            const client = createPreviewStreamClient(
              { access, threadId, tabId, ...FRAME, interactive: false },
              {
                onFrame: (jpeg) => finish(() => resolve(new Uint8Array(jpeg))),
                onViewport: () => {},
                onConnectedChange: () => {},
                onUnauthorized: fail("scope"),
                onGone: fail("gone"),
                onHostSetup: fail("other"),
                onUnavailable: fail("other"),
              },
            );
          }),
        catch: (e) => e as AssetError,
      }),
    ),
  );

/** So many refusals in a row, without a picture between them, are T3's answer. */
const REFUSED = 3;

/**
 * The same tab as long as it is looked at, and only looked at: `interactive: false` gives up every right to touch it.
 * T3's client connects again by itself, except when its access has run out: then `access` is asked for a new one.
 */
export function watchTab(access: () => Promise<DeviceHubAccess>, threadId: string, tabId: string): Look {
  return (eye) => {
    let ended = false;
    let refused = 0;
    let client: PreviewStreamClient | undefined;
    let again: NodeJS.Timeout | undefined;
    const end = (text: string) => (): void => {
      eye.failed(text);
      // The client reports events while it is still starting.
      queueMicrotask(() => client?.stop());
    };
    const retry = (): void => {
      clearTimeout(again);
      if (!ended) again = setTimeout(begin, 1_000 * 2 ** Math.min(refused, 4));
    };
    const begin = (): void => {
      access().then((given) => {
        if (ended) return;
        client = createPreviewStreamClient({ access: given, threadId, tabId, ...FRAME, interactive: false }, {
          onFrame: (jpeg) => {
            refused = 0;
            eye.picture(new Uint8Array(jpeg));
          },
          onViewport: () => {},
          onConnectedChange: (on) => eye.connected(on),
          onUnauthorized: () => {
            queueMicrotask(() => client?.stop());
            if (++refused >= REFUSED) return eye.failed("This login may not see that browser");
            retry();
          },
          onGone: end("The agent has closed this browser tab"),
          onHostSetup: end("The browser on that machine is not set up yet. Open T3 there"),
          onUnavailable: end("The browser on that machine cannot start"),
        });
      }, retry);
    };
    begin();
    return () => {
      ended = true;
      clearTimeout(again);
      client?.stop();
    };
  };
}
