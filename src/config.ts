/**
 * Configuration, server URL normalization and host validation.
 *
 * The host check is the SDK's SSRF / credential-exfiltration guard: Basic
 * credentials are only ever sent to `<one-label>.vsax.net` (or a caller
 * supplied suffix) over HTTPS on port 443.
 */

import { KaseyaVsaxConfigError } from './errors.js';

/** Host suffix accepted by default for tenant hosts. */
export const DEFAULT_ALLOWED_HOST_SUFFIX = '.vsax.net';
/** Path prefix of the REST API. */
export const API_PATH_PREFIX = '/api/v3';

const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Breaker state for one credential. */
export interface AuthCircuitState {
  /** Consecutive 401 count. */
  failures: number;
  /** Timestamp (ms) at which the circuit tripped, if open. */
  trippedAt?: number;
  /**
   * Timestamp (ms) until which a half-open probe request holds the circuit. While it is in the future,
   * other callers are rejected; once it passes (e.g. the prober crashed) a new probe may be claimed.
   */
  probeUntil?: number;
  /**
   * Credential generation. `resetAuthCircuit()` increments it; verdicts from requests admitted under an
   * older generation are ignored. Shared stores must persist this field.
   */
  generation?: number;
  /**
   * Failure threshold pinned for a shared key by the first recorded 401, so clients sharing the key use
   * one policy. Cleared when the circuit closes. Shared stores must persist this field.
   */
  failureThreshold?: number;
  /** Cooldown (ms) pinned for a shared key together with `failureThreshold`. Shared stores must persist this field. */
  cooldownMs?: number;
  /**
   * Unique ownership token of the current half-open probe. Release, renewal and verdicts match this token,
   * not the lease deadline. Shared stores must persist this field.
   */
  probeToken?: string;
  /** Client clock (ms) of the last write to this entry. Used to expire inactive entries. Shared stores must persist this field. */
  updatedAt?: number;
  /** Admitted logical calls for this key that have not settled, including retries. Shared stores must persist it. */
  inFlight?: number;
  /** Subset of inFlight admitted before the latest reset. Shared stores must persist it across transitions. */
  preResetInFlight?: number;
  /** Legacy fence deadline (ms) when preResetInFlight is unknown. Without a deadline the fence never expires. */
  retainUntil?: number;
}

/**
 * Storage for auth circuit breaker state, shareable across client instances. Keys are
 * `${host}:${sha256hex(tokenId)}`; they never contain the token id or secret.
 * Implementations must store and return every field of {@link AuthCircuitState} unchanged.
 */
export interface AuthCircuitStore {
  /** Read the state for a key. */
  get(key: string): AuthCircuitState | undefined;
  /** Write state, preserving omitted counts. Throw without changing the key if the write fails. */
  set(key: string, state: AuthCircuitState): void;
  /** Clear breaker state, preserving outstanding reservations and their generation. */
  delete(key: string): void;
  /** Optional capacity query. Admission reserves a slot through acquire. */
  hasCapacity?(key: string): boolean;
  /**
   * Reserve one logical call synchronously, returning false if full.
   * Use the supplied client clock (ms) for reclamation only when space is needed.
   */
  acquire(key: string, now?: number): boolean;
  /**
   * Release one reservation on settlement, also reducing the reset fence count for older calls.
   * The client ignores exceptions from release to preserve the request outcome.
   */
  release(key: string, admittedGeneration: number): void;
  /**
   * Reclaim idle entries, stale untripped failures and inactive reset markers using the client clock (ms).
   * Preserve outstanding calls, active fences, live probes and all tripped circuits, including half-open ones.
   */
  reclaim?(now: number): void;
}

/** Maximum entries kept by the in-memory circuit store. */
export const AUTH_CIRCUIT_STORE_MAX_ENTRIES = 10_000;

/** Default cooldown (ms), used when an entry has no pinned cooldown. */
const DEFAULT_COOLDOWN_MS = 300_000;

/**
 * In-memory {@link AuthCircuitStore} with a hard cap of 10k entries.
 * Reservations count toward the cap. Only capacity pressure or explicit reclamation expires stale state.
 * Only a full store admitting a new key may reclaim unoccupied half-open circuits as a last resort.
 */
export function createAuthCircuitStore(): AuthCircuitStore {
  const map = new Map<string, AuthCircuitState>();
  const fenceActive = (v: AuthCircuitState, now?: number): boolean => {
    if ((v.generation ?? 0) === 0) return false;
    if (v.preResetInFlight !== undefined) return v.preResetInFlight > 0;
    return now === undefined || v.retainUntil === undefined || now < v.retainUntil;
  };
  const idle = (v: AuthCircuitState): boolean =>
    (v.inFlight ?? 0) === 0 &&
    v.failures === 0 &&
    v.trippedAt === undefined &&
    v.probeUntil === undefined &&
    !fenceActive(v);

  const closedMarker = (v: AuthCircuitState): AuthCircuitState => {
    const marker: AuthCircuitState = { failures: 0, generation: v.generation };
    if (v.preResetInFlight !== undefined) marker.preResetInFlight = v.preResetInFlight;
    if (v.inFlight !== undefined) marker.inFlight = v.inFlight;
    if (v.retainUntil !== undefined) marker.retainUntil = v.retainUntil;
    if (v.updatedAt !== undefined) marker.updatedAt = v.updatedAt;
    return marker;
  };

  const reclaim = (now: number, pressure = false): void => {
    for (const [key, v] of map) {
      if ((v.inFlight ?? 0) > 0 || v.trippedAt !== undefined || (v.probeUntil !== undefined && v.probeUntil > now)) continue;
      if (v.failures && (v.updatedAt === undefined || now - v.updatedAt < (v.cooldownMs ?? DEFAULT_COOLDOWN_MS))) continue;
      if (!fenceActive(v, now)) {
        map.delete(key);
      } else if (!pressure && (v.failures || v.probeUntil !== undefined)) {
        // Clearing a fenced untripped failure cannot free a slot.
        map.set(key, closedMarker(v));
      }
    }
  };
  // Keep explicit reclamation separate so it never disrupts single-probe recovery.
  const reclaimHalfOpen = (now: number): void => {
    for (const [key, v] of map) {
      if (v.trippedAt === undefined || (v.inFlight ?? 0) !== 0) continue;
      if (now < v.trippedAt + (v.cooldownMs ?? DEFAULT_COOLDOWN_MS)) continue;
      if (v.probeUntil !== undefined && v.probeUntil > now) continue;
      if (fenceActive(v, now)) {
        map.set(key, closedMarker(v));
      } else {
        map.delete(key);
        return; // One free slot ends the pressure. Keep other half-open circuits intact.
      }
    }
  };
  const hasCapacity = (key: string, now?: number): boolean => {
    if (map.has(key) || map.size < AUTH_CIRCUIT_STORE_MAX_ENTRIES) return true;
    for (const [k, v] of map) {
      if (idle(v)) map.delete(k);
    }
    if (map.size >= AUTH_CIRCUIT_STORE_MAX_ENTRIES && now !== undefined) {
      reclaim(now, true);
      if (map.size >= AUTH_CIRCUIT_STORE_MAX_ENTRIES) reclaimHalfOpen(now);
    }
    return map.size < AUTH_CIRCUIT_STORE_MAX_ENTRIES;
  };
  return {
    reclaim,
    hasCapacity,
    acquire: (key, now = Date.now()): boolean => {
      if (!hasCapacity(key, now)) return false;
      const v = map.get(key) ?? { failures: 0, preResetInFlight: 0 };
      v.inFlight = (v.inFlight ?? 0) + 1;
      map.set(key, v);
      return true;
    },
    release: (key, admittedGeneration): void => {
      const v = map.get(key);
      if (v?.inFlight === undefined || v.inFlight <= 0) return;
      v.inFlight--;
      if (v.preResetInFlight !== undefined && admittedGeneration < (v.generation ?? 0)) {
        v.preResetInFlight = Math.max(0, v.preResetInFlight - 1);
      }
      if (idle(v)) map.delete(key);
    },
    get: (key): AuthCircuitState | undefined => {
      const s = map.get(key);
      return s === undefined ? undefined : { ...s };
    },
    set: (key, state): void => {
      if (!hasCapacity(key, state.updatedAt)) throw new Error('auth circuit store is full');
      const previous = map.get(key);
      const next = { ...state };
      if (previous?.inFlight !== undefined) next.inFlight ??= previous.inFlight;
      if (previous?.preResetInFlight !== undefined) next.preResetInFlight ??= previous.preResetInFlight;
      if (next.preResetInFlight === undefined && previous?.retainUntil !== undefined) {
        next.retainUntil ??= previous.retainUntil;
      }
      map.set(key, next);
    },
    delete: (key): void => {
      const v = map.get(key);
      if (v?.inFlight === undefined || v.inFlight <= 0) {
        map.delete(key);
        return;
      }
      // Current calls also need their generation to match until they settle.
      const { inFlight, preResetInFlight, generation, retainUntil } = v;
      map.set(key, { failures: 0, inFlight, preResetInFlight, generation, retainUntil });
    },
  };
}

/** Signature of the injectable `fetch` implementation. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** User-facing client configuration. */
export interface KaseyaVsaxConfig {
  /** Tenant host or URL, e.g. `acme.vsax.net` or `https://acme.vsax.net/api/v3`. */
  serverUrl: string;
  /** API token ID (Basic auth username). */
  tokenId: string;
  /** API token secret (Basic auth password). */
  tokenSecret: string;
  /** Per-request timeout in ms (default 30000). */
  timeoutMs?: number;
  /**
   * Max retries (default 2). 429 is retried for every method; 502/503/504 only for idempotent
   * methods (GET, HEAD, PUT, DELETE, OPTIONS). POST fails on the first 5xx.
   */
  maxRetries?: number;
  /** Injectable fetch (default global fetch). */
  fetch?: FetchLike;
  /** Injectable sleep, for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable clock (ms since epoch), for tests. */
  now?: () => number;
  /** Injectable RNG in [0,1) used for backoff jitter. */
  random?: () => number;
  /** Required host suffix (default `.vsax.net`). */
  allowedHostSuffix?: string;
  /** Largest Retry-After (seconds) the client will sleep for (default 60). */
  maxRetryAfterSeconds?: number;
  /**
   * Consecutive 401 responses that trip the circuit breaker (default 2). 403 never counts: it is a
   * per-resource permission failure, so it throws KaseyaVsaxForbiddenError without affecting the circuit.
   */
  authFailureThreshold?: number;
  /** Circuit breaker cooldown in ms (default 300000). */
  authCooldownMs?: number;
  /** Maximum pages an iterator will fetch (default 1000). */
  maxPages?: number;
  /**
   * Share breaker state across client instances (keyed by host + hashed tokenId). Default: state is
   * private to each client.
   */
  authCircuitStore?: AuthCircuitStore;
}

/** Fully-resolved, validated configuration. Holds secrets: never expose it. */
export interface ResolvedConfig {
  host: string;
  baseUrl: string;
  tokenId: string;
  tokenSecret: string;
  timeoutMs: number;
  maxRetries: number;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
  maxRetryAfterSeconds: number;
  authFailureThreshold: number;
  authCooldownMs: number;
  maxPages: number;
  authCircuitStore?: AuthCircuitStore;
}

function normalizeSuffix(suffix: string): string {
  if (typeof suffix !== 'string') throw new KaseyaVsaxConfigError('allowedHostSuffix must be a string');
  const s = suffix.trim().toLowerCase();
  const dotted = s.startsWith('.') ? s : `.${s}`;
  const labels = dotted.slice(1).split('.');
  if (labels.length < 1 || !labels.every((l) => LABEL_RE.test(l))) {
    throw new KaseyaVsaxConfigError('allowedHostSuffix is not a valid domain suffix');
  }
  return dotted;
}

/**
 * Validate a bare hostname against the allowed suffix and return it lowercased.
 * Requires exactly one valid DNS label before the suffix.
 */
export function validateVsaxHost(host: string, allowedHostSuffix: string = DEFAULT_ALLOWED_HOST_SUFFIX): string {
  const suffix = normalizeSuffix(allowedHostSuffix);
  if (typeof host !== 'string' || host.length === 0) {
    throw new KaseyaVsaxConfigError('Server host must be a non-empty string');
  }
  if (host.includes(':') || host.startsWith('[')) {
    throw new KaseyaVsaxConfigError('Server host must not be an IPv6 literal or contain a port');
  }
  const lower = host.toLowerCase();
  if (lower.endsWith('.')) throw new KaseyaVsaxConfigError('Server host must not have a trailing dot');
  if (lower.split('.').some((l) => l.length === 0)) {
    throw new KaseyaVsaxConfigError('Server host contains an empty label');
  }
  if (IPV4_RE.test(lower) || /^[\d.]+$/.test(lower) || /^0x[0-9a-f]+$/.test(lower)) {
    throw new KaseyaVsaxConfigError('Server host must not be an IP address');
  }
  if (!lower.endsWith(suffix)) {
    throw new KaseyaVsaxConfigError(`Server host must be a single label under ${suffix}`);
  }
  const label = lower.slice(0, -suffix.length);
  if (!LABEL_RE.test(label)) {
    throw new KaseyaVsaxConfigError(`Server host must be exactly one valid DNS label under ${suffix}`);
  }
  return lower;
}

/**
 * Normalize a user-supplied server URL to `https://<host>/api/v3`.
 * Error messages never echo the input (it may contain credentials).
 */
export function normalizeServerUrl(
  serverUrl: string,
  allowedHostSuffix: string = DEFAULT_ALLOWED_HOST_SUFFIX,
): string {
  return `https://${parseServerUrl(serverUrl, allowedHostSuffix)}${API_PATH_PREFIX}`;
}

function parseServerUrl(serverUrl: string, allowedHostSuffix: string): string {
  if (typeof serverUrl !== 'string' || serverUrl.trim().length === 0) {
    throw new KaseyaVsaxConfigError('serverUrl is required');
  }
  const input = serverUrl.trim();
  if (/[^\x21-\x5b\x5d-\x7e]/.test(input)) {
    throw new KaseyaVsaxConfigError('serverUrl contains whitespace, control characters, backslashes or non-ASCII characters');
  }
  let rest = input;
  const schemeIdx = input.indexOf('://');
  if (schemeIdx !== -1) {
    if (input.slice(0, schemeIdx).toLowerCase() !== 'https') {
      throw new KaseyaVsaxConfigError('serverUrl must use https');
    }
    rest = input.slice(schemeIdx + 3);
  }
  // A scheme without "//" (e.g. "http:host", "javascript:x") falls through and
  // is rejected below because the authority would contain ':' + non-numeric.
  const end = rest.search(/[/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const tail = end === -1 ? '' : rest.slice(end);

  if (authority.includes('@')) throw new KaseyaVsaxConfigError('serverUrl must not contain userinfo');
  if (tail.includes('?') || tail.includes('#')) {
    throw new KaseyaVsaxConfigError('serverUrl must not contain a query string or fragment');
  }
  if (tail !== '' && tail !== '/' && tail !== API_PATH_PREFIX && tail !== `${API_PATH_PREFIX}/`) {
    throw new KaseyaVsaxConfigError(`serverUrl path must be empty or ${API_PATH_PREFIX}`);
  }
  if (authority.startsWith('[')) throw new KaseyaVsaxConfigError('serverUrl must not be an IPv6 literal');

  let hostname = authority;
  const colon = authority.indexOf(':');
  if (colon !== -1) {
    const port = authority.slice(colon + 1);
    if (port !== '443') throw new KaseyaVsaxConfigError('serverUrl must not specify a port other than 443');
    hostname = authority.slice(0, colon);
  }
  return validateVsaxHost(hostname, allowedHostSuffix);
}

function requireCredential(value: unknown, name: string, forbidColon: boolean): string {
  if (typeof value !== 'string') throw new KaseyaVsaxConfigError(`${name} is required`);
  if (/[\r\n]/.test(value)) throw new KaseyaVsaxConfigError(`${name} must not contain CR or LF`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new KaseyaVsaxConfigError(`${name} is required`);
  if (forbidColon && trimmed.includes(':')) throw new KaseyaVsaxConfigError(`${name} must not contain ':'`);
  return trimmed;
}

function positiveInt(value: number | undefined, def: number, name: string, min = 1): number {
  if (value === undefined) return def;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min) {
    throw new KaseyaVsaxConfigError(`${name} must be an integer >= ${min}`);
  }
  return value;
}

const defaultSleep = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Validate and resolve a user config. */
export function resolveConfig(config: KaseyaVsaxConfig): ResolvedConfig {
  if (typeof config !== 'object' || config === null) throw new KaseyaVsaxConfigError('config is required');
  const suffix = config.allowedHostSuffix ?? DEFAULT_ALLOWED_HOST_SUFFIX;
  const host = parseServerUrl(config.serverUrl, suffix);
  const tokenId = requireCredential(config.tokenId, 'tokenId', true);
  const tokenSecret = requireCredential(config.tokenSecret, 'tokenSecret', false);
  const fetchImpl = config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new KaseyaVsaxConfigError('No fetch implementation available');

  const resolved: ResolvedConfig = {
    host,
    baseUrl: `https://${host}${API_PATH_PREFIX}`,
    tokenId,
    tokenSecret,
    timeoutMs: positiveInt(config.timeoutMs, 30_000, 'timeoutMs'),
    maxRetries: positiveInt(config.maxRetries, 2, 'maxRetries', 0),
    fetch: fetchImpl,
    sleep: config.sleep ?? defaultSleep,
    now: config.now ?? Date.now,
    random: config.random ?? Math.random,
    maxRetryAfterSeconds: positiveInt(config.maxRetryAfterSeconds, 60, 'maxRetryAfterSeconds', 0),
    authFailureThreshold: positiveInt(config.authFailureThreshold, 2, 'authFailureThreshold'),
    authCooldownMs: positiveInt(config.authCooldownMs, 300_000, 'authCooldownMs', 0),
    maxPages: positiveInt(config.maxPages, 1000, 'maxPages'),
  };
  if (config.authCircuitStore !== undefined) {
    const st = config.authCircuitStore;
    if (typeof st.get !== 'function' || typeof st.set !== 'function' || typeof st.delete !== 'function') {
      throw new KaseyaVsaxConfigError('authCircuitStore must implement get, set and delete');
    }
    if (typeof st.acquire !== 'function' || typeof st.release !== 'function') {
      throw new KaseyaVsaxConfigError(
        'A shared authCircuitStore must implement acquire and release so reset fences track in-flight calls',
      );
    }
    resolved.authCircuitStore = st;
  }
  return resolved;
}
