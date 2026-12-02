// The only place Stash's frontend names a service address.
//
// Values come from the shared reader (@cloistr/collab-common/config), which
// resolves, highest first: /config.js written by the server at start
// (window.__CLOISTR_CONFIG__, see internal/server/runtimeconfig.go), then the
// build-time VITE_* variable. One image can therefore run as production or
// staging.
//
// FAIL CLOSED: Stash's own values have no production fallback. A value that
// nothing configured is empty, and using it throws MissingConfigError naming
// the setting, so a staging deployment that forgot a key errors instead of
// silently talking to production. (RELAY_URL, SIGNER_URL and DISCOVERY_URL
// still carry the shared reader's defaults until its fail-closed release.)
//
// Read once at import: index.html loads /config.js synchronously before the
// bundle, so the global is already set when this module evaluates.

import { getRuntimeConfig, getServiceConfig } from '@cloistr/collab-common/config'

const runtime = getRuntimeConfig()
// Vite fills import.meta.env at build time; plain Node (headless clients)
// has none, so read it optionally.
const viteEnv = (import.meta as { env?: Record<string, string | undefined> }).env
const config = getServiceConfig()

export const RELAY_URL: string = config.relayUrl
export const SIGNER_URL: string = config.signerUrl
export const DISCOVERY_URL: string = config.discoveryUrl

/** A setting Stash needs was not configured; it will not guess one. */
export class MissingConfigError extends Error {
  constructor(public readonly setting: string) {
    super(`Stash is not configured: ${setting} is missing, so it will not guess an address.`)
    this.name = 'MissingConfigError'
  }
}

/**
 * Host that serves blobs by hash (public, unencrypted copies). Read from the
 * runtime value directly instead of config.blossomUrl, because the shared
 * reader falls back to a third-party Blossom server. Priority: runtime, then
 * VITE_BLOSSOM_URL. No default: empty when neither is set.
 */
export const BLOB_HOST: string = runtime.blossomUrl || viteEnv?.VITE_BLOSSOM_URL || ''

/** BLOB_HOST, or MissingConfigError when nothing configured it. */
export function requireBlobHost(): string {
  if (!BLOB_HOST) throw new MissingConfigError('CLOISTR_BLOSSOM_URL')
  return BLOB_HOST
}

export const ENVIRONMENT: string = config.environment
