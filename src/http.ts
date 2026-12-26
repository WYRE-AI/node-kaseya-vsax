/**
 * HTTP layer: Basic auth, redirect refusal, timeout, bounded retries, auth
 * circuit breaker, rate-limit tracking, envelope unwrapping and error mapping.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { AuthCircuitState, ResolvedConfig } from './config.js';
import { API_PATH_PREFIX } from './config.js';
import {
  KaseyaVsaxAuthCircuitOpenError,
  KaseyaVsaxAuthenticationError,
  KaseyaVsaxError,
  KaseyaVsaxForbiddenError,
  KaseyaVsaxNetworkError,
  KaseyaVsaxNotFoundError,
  KaseyaVsaxPaginationError,
  KaseyaVsaxRateLimitError,
  KaseyaVsaxRedirectError,
  KaseyaVsaxServerError,
  KaseyaVsaxTimeoutError,
  KaseyaVsaxValidationError,
  sanitizeBody,
  scrubSecrets,
  type KaseyaVsaxErrorOptions,
} from './errors.js';

/** Allowed query parameter value. */
export type QueryValue = string | number | boolean | undefined;
/** Query parameters (undefined values are skipped). */
export type QueryParams = Record<string, QueryValue>;

/** Response envelope metadata. */
export interface ResponseMeta {
  TotalCount?: number;
  NextQueryLink?: string;
  ResponseCode?: number;
  [key: string]: unknown;
}

/** API response envelope. */
export interface Envelope<T> {
  Data: T;
  Meta: ResponseMeta;
}

/** Parsed `X-RateLimit-*` headers from the most recent response that had them. */
export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  /** Seconds until the window resets, as reported by the server. */
  resetSeconds?: number;
  failedRequestLimit?: number;
  failedRequestRemaining?: number;
  failedRequestResetSeconds?: number;
  /** Local timestamp (ms) at which the headers were received. */
  receivedAt: number;
}

/** Per-request query and body options. */
export interface RequestOptions {
  query?: QueryParams;
  body?: unknown;
}

const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']);
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 10_000;
/** Added to the request timeout to size a half-open probe lease. */
const PROBE_LEASE_MARGIN_MS = 1_000;

/**
 * Validate and encode a single path parameter. Rejects empty values, `.`/`..`
 * and anything containing a path separator.
 */
export function pathParam(value: string | number, name = 'id'): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new KaseyaVsaxValidationError(`Invalid path parameter "${name}"`, { code: 'INVALID_PATH_PARAM' });
  }
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new KaseyaVsaxValidationError(`Invalid path parameter "${name}"`, { code: 'INVALID_PATH_PARAM' });
  }
  const s = String(value);
  if (s.length === 0 || s === '.' || s === '..' || s.includes('/') || s.includes('\\')) {
    throw new KaseyaVsaxValidationError(`Invalid path parameter "${name}"`, { code: 'INVALID_PATH_PARAM' });
  }
  return encodeURIComponent(s);
}

/** Serialize query params (undefined skipped), keeping a literal `$` in OData keys. */
export function buildQueryString(query?: QueryParams): string {
  if (!query) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue;
    parts.push(`${encodeURIComponent(k).replace(/%24/g, '$')}=${encodeURIComponent(String(v))}`);
  }
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

/**
 * Validate a server-supplied `NextQueryLink`. Only https URLs on exactly the
 * configured host (no userinfo, no port) under `/api/v3/` are accepted.
 */
export function validateNextQueryLink(link: unknown, host: string): URL {
  if (typeof link !== 'string' || link.length === 0 || link.length > 8192) {
    throw new KaseyaVsaxPaginationError('NextQueryLink is missing or malformed');
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new KaseyaVsaxPaginationError('NextQueryLink is not an absolute URL');
  }
  if (url.protocol !== 'https:') throw new KaseyaVsaxPaginationError('NextQueryLink must use https');
  if (url.username !== '' || url.password !== '') {
    throw new KaseyaVsaxPaginationError('NextQueryLink must not contain userinfo');
  }
  if (url.port !== '') throw new KaseyaVsaxPaginationError('NextQueryLink must not specify a port');
  if (url.hostname !== host) {
    throw new KaseyaVsaxPaginationError('NextQueryLink host does not match the configured server');
  }
  if (!url.pathname.startsWith(`${API_PATH_PREFIX}/`)) {
    throw new KaseyaVsaxPaginationError(`NextQueryLink path must be under ${API_PATH_PREFIX}/`);
  }
  url.hash = '';
  return url;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function headerInt(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const n = Number(raw.trim());
  return raw.trim() !== '' && Number.isFinite(n) ? n : undefined;
}

function warnCleanupFailure(): void {
  try {
    process.emitWarning('Kaseya VSA X SDK: auth circuit cleanup failed; the request outcome is unchanged.', {
      type: 'KaseyaVsaxWarning',
    });
  } catch {
    // A diagnostic must never replace the request outcome.
  }
}

/** Per-call breaker bookkeeping: the held half-open probe's ownership token and the credential generation at admission. */
interface ProbeState {
  /** Unique token of the probe this call holds; ownership is decided by this token, never by the lease deadline. */
  token?: string;
  generation: number;
  /** Set once this attempt's 401 has been recorded, so a later body failure does not count it twice. */
  recorded401?: boolean;
}

/** HTTP client bound to one tenant. Secrets live only in `#` fields. */
export class HttpClient {
  /** Validated tenant host (lowercase, no scheme or port). */
  readonly host: string;
  readonly #baseUrl: string;
  readonly #authHeader: string;
  readonly #secrets: readonly string[];
  readonly #cfg: Omit<ResolvedConfig, 'tokenId' | 'tokenSecret'>;

  readonly #circuitKey: string | undefined;
  #boundGeneration: number;
  #localCircuit: AuthCircuitState = { failures: 0 };
  #lastRateLimit: RateLimitInfo | undefined;

  /** Create an HTTP client from resolved configuration. */
  constructor(config: ResolvedConfig) {
    const { tokenId, tokenSecret, ...rest } = config;
    const credential = Buffer.from(`${tokenId}:${tokenSecret}`, 'utf8').toString('base64');
    this.#authHeader = `Basic ${credential}`;
    this.#secrets = [this.#authHeader, credential, tokenSecret, tokenId];
    this.#cfg = rest;
    this.#baseUrl = rest.baseUrl;
    this.host = rest.host;
    // Key is host + SHA-256 of the token id: the raw id never reaches the shared store.
    this.#circuitKey =
      rest.authCircuitStore === undefined
        ? undefined
        : `${rest.host}:${createHash('sha256').update(tokenId, 'utf8').digest('hex')}`;
    this.#boundGeneration = this.#getCircuit().generation ?? 0;
  }

  /** Most recent rate-limit headers observed. */
  get lastRateLimit(): RateLimitInfo | undefined {
    return this.#lastRateLimit === undefined ? undefined : { ...this.#lastRateLimit };
  }

  /** Maximum pages a paginated iterator may fetch. */
  get maxPages(): number {
    return this.#cfg.maxPages;
  }

  /** Whether the auth circuit breaker is currently open. */
  get authCircuitOpen(): boolean {
    return this.#circuitRemainingMs() > 0;
  }

  /**
   * Close the breaker and bind this client to a new credential generation. All other clients
   * sharing the store, host and token ID retire and reject every later send, including new
   * requests and subsequent iterator pages, without calling fetch. Clients created afterward
   * bind to the current generation. After a server-side fix, reset the client you want to keep.
   * Pending attempts and retries from the previous generation are refused. Requests already
   * sent cannot be cancelled, and their verdicts are ignored. A failed store write throws
   * without rebinding this client. Only a client bound to the current generation can reset.
   * A retired client throws KaseyaVsaxAuthCircuitOpenError without changing the circuit.
   */
  resetAuthCircuit(): void {
    const current = this.#readCircuit();
    const generation = current?.generation ?? 0;
    this.#assertBound(generation, 'reset');
    const next = this.#carry(current ?? { failures: 0 }, false);
    next.generation = generation + 1;
    // Legacy entries can count newer calls without knowing how many older calls remain.
    if (this.#cfg.authCircuitStore !== undefined && (!current || current.preResetInFlight !== undefined)) {
      // inFlight already includes older generations. Count each outstanding call just once.
      next.inFlight = current?.inFlight ?? 0;
      next.preResetInFlight = next.inFlight;
    }
    this.#setCircuit(next, { required: true });
    this.#boundGeneration = next.generation;
  }

  #getCircuit(): AuthCircuitState {
    return this.#readCircuit() ?? { failures: 0 };
  }

  #readCircuit(): AuthCircuitState | undefined {
    if (this.#circuitKey === undefined || this.#cfg.authCircuitStore === undefined) return this.#localCircuit;
    return this.#cfg.authCircuitStore.get(this.#circuitKey);
  }

  #setCircuit(state: AuthCircuitState, { required = false } = {}): boolean {
    const store = this.#cfg.authCircuitStore;
    const key = this.#circuitKey;
    if (key === undefined || store === undefined) {
      this.#localCircuit = state;
      return true;
    }
    try {
      // A non-zero generation must survive the close so pre-reset responses stay fenced.
      if (state.failures === 0 && state.trippedAt === undefined && (state.generation ?? 0) === 0) {
        store.delete(key);
      } else {
        store.set(key, { ...state, updatedAt: this.#cfg.now() });
      }
      return true;
    } catch (error) {
      // Reset propagates errors. Probe cleanup catches and reports them. Verdicts remain best-effort.
      if (required) throw error;
      return false;
    }
  }

  /** Remaining open time in ms (cooldown, or a live half-open probe lease); 0 when closed. Never mutates state. */
  #circuitRemainingMs(): number {
    const state = this.#getCircuit();
    if (state.trippedAt === undefined) return 0;
    const now = this.#cfg.now();
    const cooldown = state.trippedAt + (state.cooldownMs ?? this.#cfg.authCooldownMs) - now;
    if (cooldown > 0) return cooldown;
    if (state.probeUntil !== undefined && state.probeUntil > now) return state.probeUntil - now;
    return 0;
  }

  /**
   * Admit a caller. After the cooldown exactly one caller claims the half-open probe (returned as `token`);
   * others are told to wait until the probe lease ends.
   */
  #admit(): { remaining: number; token?: string } {
    const remaining = this.#circuitRemainingMs();
    if (remaining > 0) return { remaining };
    const state = this.#getCircuit();
    if (state.trippedAt === undefined) return { remaining: 0 };
    const leaseMs = this.#cfg.timeoutMs + PROBE_LEASE_MARGIN_MS;
    const token = randomUUID();
    const claimed = this.#setCircuit({
      ...this.#carry(state),
      failures: Math.max(0, this.#threshold(state) - 1),
      trippedAt: state.trippedAt,
      probeUntil: this.#cfg.now() + leaseMs,
      probeToken: token,
    });
    if (!claimed) throw new KaseyaVsaxAuthCircuitOpenError(leaseMs);
    return { remaining: 0, token };
  }

  /**
   * Extend a held probe lease (by `extraMs` plus one request timeout) so retry backoff cannot let a second probe in.
   * Return false only on ownership loss. A refused renewal stops retries but retains our token for cleanup.
   */
  #renewProbe(probe: ProbeState, extraMs = 0): boolean {
    const state = this.#getCircuit();
    if (!this.#ownsProbe(state, probe)) return false;
    const renewed = this.#cfg.now() + extraMs + this.#cfg.timeoutMs + PROBE_LEASE_MARGIN_MS;
    if (this.#setCircuit({ ...state, probeUntil: renewed })) return true;

    const current = this.#getCircuit();
    if (!this.#ownsProbe(current, probe)) return false;
    const remaining = (current.probeUntil ?? 0) - this.#cfg.now();
    throw new KaseyaVsaxAuthCircuitOpenError(remaining > 0 ? remaining : this.#cfg.timeoutMs + PROBE_LEASE_MARGIN_MS);
  }

  /** True only if the stored probe token is the one this call was issued (tokens are unique per probe and generation). */
  #ownsProbe(state: AuthCircuitState, probe: ProbeState): boolean {
    return probe.token !== undefined && state.probeToken === probe.token;
  }

  /** Sleep before a retry; a probe holder first extends its lease to cover the sleep plus the next attempt. */
  async #probeSafeSleep(ms: number, probe: ProbeState): Promise<void> {
    if (probe.token !== undefined && !this.#renewProbe(probe, ms)) probe.token = undefined;
    await this.#cfg.sleep(ms);
  }

  /** Give up a probe without a verdict so the next caller can probe (no-op if the probe already resolved). */
  #releaseProbe(probe: ProbeState): void {
    const state = this.#getCircuit();
    if (!this.#ownsProbe(state, probe)) return;
    const released: AuthCircuitState = { ...this.#carry(state), failures: state.failures };
    if (state.trippedAt !== undefined) released.trippedAt = state.trippedAt;
    this.#setCircuit(released, { required: true });
  }

  /** Preserve the generation and reservations across transitions, and the pinned policy until close. */
  #carry(state: AuthCircuitState, keepPolicy = true): AuthCircuitState {
    const out: AuthCircuitState = { failures: 0 };
    if (state.generation !== undefined) out.generation = state.generation;
    if (state.inFlight !== undefined) out.inFlight = state.inFlight;
    if (state.preResetInFlight !== undefined) out.preResetInFlight = state.preResetInFlight;
    if (state.retainUntil !== undefined) out.retainUntil = state.retainUntil;
    if (!keepPolicy) return out;
    if (state.failureThreshold !== undefined) out.failureThreshold = state.failureThreshold;
    if (state.cooldownMs !== undefined) out.cooldownMs = state.cooldownMs;
    return out;
  }

  /**
   * Effective failure threshold. For a shared store the first recorded failure pins the policy for the
   * key, so clients that disagree (e.g. during a staggered config change) share one effective policy.
   */
  #threshold(state: AuthCircuitState): number {
    return state.failureThreshold ?? this.#cfg.authFailureThreshold;
  }

  /** True when the request was admitted under an older credential generation (before a reset). */
  #isStale(probe: ProbeState): boolean {
    return probe.generation !== (this.#getCircuit().generation ?? 0);
  }

  #assertBound(generation: number, operation: 'send' | 'reset' = 'send'): void {
    if (this.#boundGeneration !== generation) {
      throw new KaseyaVsaxAuthCircuitOpenError(
        this.#circuitRemainingMs(),
        operation === 'reset'
          ? "This client's credential was retired by a reset on another client. The circuit was not reset."
          : "This client's credential was retired by a reset on another client. This attempt was not sent.",
      );
    }
  }

  #assertCurrent(probe: ProbeState): void {
    const generation = this.#getCircuit().generation ?? 0;
    this.#assertBound(generation);
    if (probe.generation !== generation) {
      throw new KaseyaVsaxAuthCircuitOpenError(
        this.#circuitRemainingMs(),
        'The credential generation was reset before sending. This attempt was not sent.',
      );
    }
  }

  /** Only 401 counts: 403 is a per-resource permission failure and must not trip the global circuit. */
  #recordAuthFailure(probe: ProbeState): void {
    if (this.#isStale(probe)) return; // verdict belongs to a retired credential generation
    const state = this.#getCircuit();
    if (state.trippedAt !== undefined) {
      // Already tripped: only the request holding the current probe may re-trip (new cooldown, probe released).
      // A late 401 from a request admitted before the trip must not restart the cooldown or revoke a live probe.
      if (!this.#ownsProbe(state, probe)) return;
    }
    const failures = state.failures + 1;
    const next: AuthCircuitState = { ...this.#carry(state), failures };
    if (this.#circuitKey !== undefined) {
      // Pin one policy per shared key (see #threshold).
      next.failureThreshold = state.failureThreshold ?? this.#cfg.authFailureThreshold;
      next.cooldownMs = state.cooldownMs ?? this.#cfg.authCooldownMs;
    }
    if (failures >= this.#threshold(state)) next.trippedAt = this.#cfg.now();
    this.#setCircuit(next);
  }

  /**
   * A 2xx closes the breaker only if it speaks for the current state: same credential generation, and,
   * while the circuit is tripped (cooldown or half-open), only the request holding the current probe.
   * A request admitted before the trip can finish late with 2xx and must not clear a newer cooldown.
   */
  #recordAuthSuccess(probe: ProbeState): void {
    if (this.#isStale(probe)) return;
    const state = this.#getCircuit();
    if (state.trippedAt !== undefined && !this.#ownsProbe(state, probe)) return;
    if (state.failures !== 0 || state.trippedAt !== undefined || state.probeUntil !== undefined) {
      // Closing drops the pinned policy so the next trip can adopt the current configuration.
      this.#setCircuit(this.#carry(state, false));
    }
  }

  /** Snapshot and reserve synchronously, once for the entire retry loop. */
  #acquireCircuit(): ProbeState {
    const store = this.#cfg.authCircuitStore;
    const key = this.#circuitKey;
    if (!store || key === undefined) return { generation: this.#localCircuit.generation ?? 0 };
    const now = this.#cfg.now();
    const state = store.get(key);
    const generation = state?.generation ?? 0;
    this.#assertBound(generation);
    if (!store.acquire(key, now)) {
      throw new KaseyaVsaxAuthCircuitOpenError(this.#cfg.authCooldownMs);
    }
    return { generation };
  }

  /** Perform a request and return the unwrapped `Data`. */
  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const env = await this.requestEnvelope<T>(method, path, options);
    return env.Data;
  }

  /** Perform a request and return `{ Data, Meta }`. */
  async requestEnvelope<T>(method: string, path: string, options: RequestOptions = {}): Promise<Envelope<T>> {
    if (!path.startsWith('/')) {
      throw new KaseyaVsaxValidationError('Request path must start with "/"', { code: 'INVALID_PATH' });
    }
    const url = `${this.#baseUrl}${path}${buildQueryString(options.query)}`;
    return this.#execute<T>(method, url, path, options.body);
  }

  /** Follow a (validated) `NextQueryLink`. */
  async requestNextLink<T>(link: string): Promise<Envelope<T>> {
    const url = validateNextQueryLink(link, this.host);
    const path = url.pathname.slice(API_PATH_PREFIX.length);
    return this.#execute<T>('GET', url.href, path, undefined);
  }

  async #execute<T>(method: string, url: string, path: string, body: unknown): Promise<Envelope<T>> {
    const base: KaseyaVsaxErrorOptions = { method, path };
    const probe = this.#acquireCircuit();
    try {
      return await this.#attempts<T>(method, url, body, base, probe);
    } finally {
      try {
        if (probe.token !== undefined) this.#releaseProbe(probe);
      } catch {
        warnCleanupFailure();
      }
      try {
        const store = this.#cfg.authCircuitStore;
        if (this.#circuitKey !== undefined && store !== undefined) {
          store.release(this.#circuitKey, probe.generation);
        }
      } catch {
        warnCleanupFailure();
      }
    }
  }

  async #attempts<T>(
    method: string,
    url: string,
    body: unknown,
    base: KaseyaVsaxErrorOptions,
    probe: ProbeState,
  ): Promise<Envelope<T>> {
    for (let attempt = 0; ; attempt++) {
      if (probe.token !== undefined && !this.#renewProbe(probe)) probe.token = undefined;
      if (probe.token === undefined) {
        // Never claim a replacement generation's half-open slot.
        this.#assertCurrent(probe);
        const admission = this.#admit();
        if (admission.remaining > 0) throw new KaseyaVsaxAuthCircuitOpenError(admission.remaining);
        probe.token = admission.token;
      }

      probe.recorded401 = false;
      const { response, text } = await this.#fetchOnce(method, url, body, base, probe, (status) => {
        // Record verdicts in status arrival order, even if bodies finish out of order or fail.
        if (status === 401) {
          this.#recordAuthFailure(probe);
          probe.recorded401 = true;
        } else if (status >= 200 && status < 300) {
          this.#recordAuthSuccess(probe);
        }
      });
      this.#captureRateLimit(response.headers);
      const status = response.status;

      if (status >= 200 && status < 300) return this.#parseSuccess<T>(text, base, status);

      const errBase: KaseyaVsaxErrorOptions = { ...base, body: sanitizeBody(text, this.#secrets) };
      const detailText = this.#detailText(text);
      const detail = detailText === '' ? '' : `: ${detailText}`;
      if (detailText !== '') errBase.detail = detailText;

      if (status === 401) {
        if (!probe.recorded401) this.#recordAuthFailure(probe);
        throw new KaseyaVsaxAuthenticationError(`Authentication failed (401)${detail}`, errBase);
      }
      if (status === 403) throw new KaseyaVsaxForbiddenError(`Forbidden (403)${detail}`, errBase);

      if (status === 429) {
        const retryAfter = this.#parseRetryAfter(response.headers);
        if (retryAfter !== undefined && retryAfter > this.#cfg.maxRetryAfterSeconds) {
          throw new KaseyaVsaxRateLimitError(
            `Rate limited (429); Retry-After ${retryAfter}s exceeds the ${this.#cfg.maxRetryAfterSeconds}s cap`,
            retryAfter,
            errBase,
          );
        }
        if (attempt >= this.#cfg.maxRetries) {
          throw new KaseyaVsaxRateLimitError(`Rate limited (429)${detail}`, retryAfter, errBase);
        }
        const waitMs = retryAfter !== undefined ? Math.max(retryAfter, 1) * 1000 : this.#backoffMs(attempt);
        await this.#probeSafeSleep(waitMs, probe);
        continue;
      }

      if (status === 502 || status === 503 || status === 504) {
        // Non-idempotent methods may have been applied before the gateway failed: never replay them.
        if (!IDEMPOTENT_METHODS.has(method.toUpperCase()) || attempt >= this.#cfg.maxRetries) {
          throw new KaseyaVsaxServerError(`Server error (${status})${detail}`, { ...errBase, status });
        }
        await this.#probeSafeSleep(this.#backoffMs(attempt), probe);
        continue;
      }

      throw this.#mapError(status, detail, errBase);
    }
  }

  #mapError(status: number, detail: string, opts: KaseyaVsaxErrorOptions): KaseyaVsaxError {
    if (status === 400) return new KaseyaVsaxValidationError(`Bad request (400)${detail}`, { ...opts, status });
    if (status === 404) return new KaseyaVsaxNotFoundError(`Not found (404)${detail}`, opts);
    if (status >= 500) return new KaseyaVsaxServerError(`Server error (${status})${detail}`, { ...opts, status });
    return new KaseyaVsaxError(`Unexpected response (${status})${detail}`, { ...opts, status, code: 'HTTP_ERROR' });
  }

  async #fetchOnce(
    method: string,
    url: string,
    body: unknown,
    base: KaseyaVsaxErrorOptions,
    probe: ProbeState,
    onStatus: (status: number) => void,
  ): Promise<{ response: Response; text: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#cfg.timeoutMs);
    try {
      const headers: Record<string, string> = {
        Authorization: this.#authHeader,
        Accept: 'application/json',
      };
      const init: RequestInit = { method, headers, redirect: 'manual', signal: controller.signal };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      // Serialization may invoke user code (toJSON). Check again at the actual send boundary.
      this.#assertCurrent(probe);
      const response = await this.#cfg.fetch(url, init);
      if (
        response.type === 'opaqueredirect' ||
        response.status === 0 ||
        (response.status >= 300 && response.status < 400)
      ) {
        throw new KaseyaVsaxRedirectError(
          `Refusing to follow redirect (status ${response.status}); credentials are never sent to a redirect target`,
          { ...base, status: response.status === 0 ? undefined : response.status },
        );
      }
      onStatus(response.status);
      let text: string;
      try {
        text = await response.text();
      } catch (bodyErr) {
        // The status is already known: surface it instead of a generic timeout/network error.
        if (response.status === 401) {
          throw new KaseyaVsaxAuthenticationError('Authentication failed (401)', { ...base, status: 401 });
        }
        if (response.status === 403) {
          throw new KaseyaVsaxForbiddenError('Forbidden (403)', { ...base, status: 403 });
        }
        base = { ...base, status: response.status };
        throw bodyErr;
      }
      return { response, text };
    } catch (err) {
      if (err instanceof KaseyaVsaxError) throw err;
      if (controller.signal.aborted) {
        throw new KaseyaVsaxTimeoutError(`Request timed out after ${this.#cfg.timeoutMs}ms`, base);
      }
      const msg = err instanceof Error ? err.message : 'unknown error';
      throw new KaseyaVsaxNetworkError(
        `Network error: ${sanitizeBody(msg, this.#secrets)}`,
        base,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  #parseSuccess<T>(text: string, base: KaseyaVsaxErrorOptions, status: number): Envelope<T> {
    if (text.trim() === '') return { Data: undefined as T, Meta: {} };
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new KaseyaVsaxServerError('Response was not valid JSON', {
        ...base,
        status,
        body: sanitizeBody(text, this.#secrets),
      });
    }
    if (isRecord(json) && 'Data' in json) {
      return { Data: json['Data'] as T, Meta: isRecord(json['Meta']) ? json['Meta'] : {} };
    }
    return { Data: json as T, Meta: {} };
  }

  /** Best-effort, scrubbed, truncated message from an error body (no status prefix). */
  #detailText(text: string): string {
    if (text.trim() === '') return '';
    let msg = text;
    try {
      const json: unknown = JSON.parse(text);
      if (isRecord(json)) {
        const candidates = [json['Message'], json['message'], json['error'], json['Error'], json['title']];
        const meta = isRecord(json['Meta']) ? json['Meta'] : undefined;
        candidates.push(meta?.['Message'], meta?.['Error']);
        const found = candidates.find((c): c is string => typeof c === 'string' && c.length > 0);
        if (found !== undefined) msg = found;
      }
    } catch {
      // keep raw text
    }
    return sanitizeBody(msg, this.#secrets);
  }

  #parseRetryAfter(headers: Headers): number | undefined {
    const raw = headers.get('retry-after')?.trim();
    if (raw === undefined || raw === '') return undefined;
    if (/^\d+$/.test(raw)) return Number(raw);
    const date = Date.parse(raw);
    if (Number.isNaN(date)) return undefined;
    return Math.max(0, Math.ceil((date - this.#cfg.now()) / 1000));
  }

  #backoffMs(attempt: number): number {
    const exp = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
    return Math.round(exp * (0.5 + this.#cfg.random() * 0.5));
  }

  #captureRateLimit(headers: Headers): void {
    const info: RateLimitInfo = { receivedAt: this.#cfg.now() };
    const limit = headerInt(headers, 'x-ratelimit-limit');
    const remaining = headerInt(headers, 'x-ratelimit-remaining');
    const reset = headerInt(headers, 'x-ratelimit-reset');
    const fLimit = headerInt(headers, 'x-ratelimit-failedrequest-limit');
    const fRemaining = headerInt(headers, 'x-ratelimit-failedrequest-remaining');
    const fReset = headerInt(headers, 'x-ratelimit-failedrequest-reset');
    if (limit !== undefined) info.limit = limit;
    if (remaining !== undefined) info.remaining = remaining;
    if (reset !== undefined) info.resetSeconds = reset;
    if (fLimit !== undefined) info.failedRequestLimit = fLimit;
    if (fRemaining !== undefined) info.failedRequestRemaining = fRemaining;
    if (fReset !== undefined) info.failedRequestResetSeconds = fReset;
    if (Object.keys(info).length > 1) this.#lastRateLimit = info;
  }

  /** Scrub arbitrary text of credential material (exposed for tests/diagnostics). */
  scrub(text: string): string {
    return scrubSecrets(text, this.#secrets);
  }
}
