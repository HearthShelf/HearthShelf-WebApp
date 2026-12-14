/**
 * Cloudflare Worker bindings + env for the control plane.
 * Bindings come from wrangler.toml; secrets from `wrangler secret put`.
 */
export interface Env {
  DB: D1Database

  /** Service binding to the isolated log-collector Worker (forward + admin read).
   *  Absent in local dev unless the collector is also running; callers treat it
   *  as optional and degrade to a no-op. */
  LOG_COLLECTOR?: Fetcher

  // vars (wrangler.toml [vars])
  CP_ISSUER: string
  CLERK_JWKS_URL: string
  /** Which identity provider to verify sessions against first: 'clerk'
   *  (default) or 'better-auth'. Both are tried during cutover so a browser
   *  holding an old session is not logged out mid-migration; flip this once
   *  Better Auth is live, then drop the Clerk secrets. */
  AUTH_PROVIDER?: 'clerk' | 'better-auth'
  /** Base URL of the Better Auth service, e.g. "https://auth.hearthshelf.com".
   *  Unset = Better Auth is not configured and is never tried. */
  BETTER_AUTH_URL?: string
  GRANT_TTL_SECONDS: string
  PAIRING_TTL_SECONDS: string
  /** Connect-domain base zone, e.g. "d.hearthshelf.com" (current) / a dedicated
   *  connect domain later. (Env name kept for compatibility.) */
  HSDIRECT_ZONE?: string
  /** Public base URL of the VPS cert broker, e.g. "https://ns1.d.hearthshelf.com:8443". */
  HSDIRECT_BROKER_URL?: string
  /** TTL (seconds) for cert-broker grant JWTs. Defaults to 300. */
  CERT_GRANT_TTL_SECONDS?: string
  /** TTL for an app's single-use introduction token. Short: it is spent
   *  immediately by an app that already holds it. Default 300s. */
  APP_INTRO_TTL_SECONDS?: string
  /** TTL for an app device-authorization user code. Default 900s. */
  APP_DEVICE_CODE_TTL_SECONDS?: string
  /** TTL (seconds) before an unredeemed server registration is swept. Default 7d. */
  ORPHAN_TTL_SECONDS?: string
  /** Comma-separated grant-signing `kid`s that servers must stop honouring.
   *
   *  Servers pin our JWKS to disk so grant verification survives an offline cold
   *  boot, which means a compromised signing key would otherwise be honoured
   *  indefinitely by any box that had been offline since. This list is delivered
   *  over the server_secret-authed version-report channel - deliberately NOT
   *  signed by the key being revoked. Set this when rotating out a key. */
  CP_REVOKED_KIDS?: string
  /** Minimum signing-key generation servers should accept. A blunter companion to
   *  CP_REVOKED_KIDS for revoking everything below a cutoff at once. */
  CP_MIN_KEY_GEN?: string
  /** Default From: address for outbound email, e.g. "no-reply@hearthshelf.com". */
  EMAIL_FROM: string
  /** Per-server monthly send cap for the hosted email relay. Defaults to 500. */
  EMAIL_RELAY_MONTHLY_CAP?: string
  /**
   * Comma-separated CORS allowlist of SPA origins (prod + any preview/localhost).
   * Optional; defaults to https://app.hearthshelf.com when unset.
   */
  APP_ORIGINS?: string
  /** GlitchTip DSN for this service's project (hs-control-plane). Unset = no
   *  reporting, which is a valid local-dev state. */
  GLITCHTIP_DSN?: string

  // secrets (wrangler secret put)
  /** Private signing key as a JSON JWK string (EdDSA / Ed25519). */
  CP_SIGNING_JWK: string
  /** Clerk secret key (sk_...), for backend Clerk API calls (invitations). */
  CLERK_SECRET_KEY: string
  /** Resend API key (re_...), for sending email from hearthshelf.com. */
  RESEND_API_KEY: string
  /** Shared internal token gating the log-collector's /ingest and /logs routes;
   *  sent as the x-cp-forward header. Same value as the collector's
   *  LOG_INTERNAL_TOKEN (never the VPS broker's LOG_INGEST_TOKEN). Optional - log forwarding/reads no-op when unset. */
  LOG_INTERNAL_TOKEN?: string
  /** Optional GitHub token (classic or fine-grained, public-repo read is enough)
   *  to lift the 60/hr unauthenticated rate limit on the Releases API poll. The
   *  release cache works without it; a token just avoids throttling. */
  GITHUB_TOKEN?: string

  /** Where GET /releases/mobile points each platform's "Update" button. The iOS
   *  URL flips from the TestFlight invite to the App Store page at public launch
   *  by changing the var - no app update needed. Defaults in routes/releases.ts. */
  MOBILE_IOS_STORE_URL?: string
  MOBILE_ANDROID_STORE_URL?: string
}

/** A server linked to the authenticated user, as returned to the SPA. */
export interface LinkedServerDTO {
  id: string
  name: string
  /** The PREFERRED address to reach this server: the user's own domain if they
   *  set one, otherwise the hs.direct host. The SPA connects here first. */
  url: string
  /** The hs.direct fallback host (`https://<hash>.<zone>`), present when this
   *  server has a hs.direct cert provisioned. The SPA falls back to this if `url`
   *  is unreachable. Equal to (or the same as) `url` when the server has no own
   *  domain. Absent when the server has never provisioned hs.direct. */
  fallback_url?: string
  /** A private LAN origin (e.g. http://192.168.1.50:8080) that reaches this server
   *  without leaving the local network - so it keeps working when the SERVER's own
   *  internet is down. Only ever present TOGETHER with `identity_key`; a LAN
   *  address that cannot be authenticated is withheld entirely.
   *
   *  Clients MUST verify the server's identity (see `identity_key`) before
   *  presenting a grant to this origin, and should only try it while on Wi-Fi. */
  local_url?: string
  /** Ed25519 public key (base64 SPKI DER) belonging to this server. The client
   *  challenges a candidate origin with a fresh nonce and checks the signature
   *  against this key, which it obtained from us over TLS. This is what makes the
   *  LAN path safe: a private IP is spoofable by any device on the network, but
   *  only the real server holds the matching private key. */
  identity_key?: string
  role: 'admin' | 'user'
  /** True for the user's chosen default server - the one a fresh device
   *  auto-connects to. At most one linked server has this set. */
  is_default?: boolean
}

/** Claims carried by a grant assertion (the JWT HS verifies offline). */
export interface GrantClaims {
  iss: string
  sub: string // clerk user id
  aud: string // target server_id
  /** Token type; boxes accept only 'grant' (or untyped) as a user grant. */
  typ: 'grant'
  email: string
  email_verified: true
  /** Clerk username; HS reconciles the ABS username to this. May be empty. */
  username: string
  role: 'admin' | 'user'
  /** public_url of the target server, for convenience/sanity-check on HS. */
  server_url: string
  iat: number
  exp: number
}
