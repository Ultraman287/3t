/**
 * The P-256 key that ties the login to this headset. With it T3 hands out a login that renews itself; a copied login
 * alone is worthless. The key never leaves the state folder.
 */
import type { DpopProof } from "@t3tools/client-runtime/relay";
import * as Effect from "effect/Effect";
import { createPrivateKey, generateKeyPairSync, type JsonWebKey, sign } from "node:crypto";
import { readPrivate, writePrivate } from "../files.ts";

export const loadOrCreateKey = (path: string): Effect.Effect<DpopProof.DpopProofKey, Error> =>
  Effect.try({
    try: () => {
      const stored = readPrivate(path);
      const jwk = stored === undefined ? create(path) : (JSON.parse(stored) as JsonWebKey);
      const key = createPrivateKey({ key: jwk, format: "jwk" });
      return {
        publicJwk: { kty: "EC" as const, crv: "P-256" as const, x: jwk.x!, y: jwk.y! },
        // JOSE wants the two numbers side by side, not the DER structure that is Node's default.
        sign: (data: Uint8Array) => Effect.sync(() => new Uint8Array(sign("sha256", data, { key, dsaEncoding: "ieee-p1363" }))),
      };
    },
    // The original error may quote the file.
    catch: () => new Error("The device key cannot be read or stored"),
  });

function create(path: string): JsonWebKey {
  const jwk = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" });
  writePrivate(path, JSON.stringify(jwk));
  return jwk;
}
