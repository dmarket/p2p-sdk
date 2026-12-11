import type { Health } from "./health/tracker.js";

/** The outcome of a push, as the API reports it. `reason` is the SDK's own and never echoes the secret. */
export type PushOutcome =
  | { readonly type: "held" }
  | {
      /** `invalid` is the push's own fault; `conflict` another account's; `unavailable` may pass if pushed again. */
      readonly type: "invalid" | "conflict" | "unavailable";
      readonly error: string;
      readonly reason: string;
    };

/**
 * What a token push does with the Steam proxy: `undefined` (the push named none) keeps the held one, a URL replaces it,
 * `null` asks for none. Once the account holds a proxy, `null` is refused while the process runs; across a restart a
 * proxy is required only by `steam.proxyRequired` (or, for the account `default` while the config does not set it, a
 * 1.x pin file in the data directory), and then a token without one is refused.
 */
export type SteamProxy = string | null | undefined;

/** The 1.x pushes and health of one Seller account, as a 1.x bot sees them. Implemented by the account runtime. */
export interface ManagementActions {
  putDmarketKey(publicKey: string, secretKey: string): Promise<PushOutcome>;
  putSteamToken(accessToken: string, proxy: SteamProxy): Promise<PushOutcome>;
  health(): Health;
}
