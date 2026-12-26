# @wyre-ai/node-kaseya-vsax

Fully-typed Node.js/TypeScript client for the **Kaseya VSA X (VSA 10) REST API v3**
(`https://<tenant>.vsax.net/api/v3`). Zero runtime dependencies (uses global `fetch`, Node >= 22).

> Runtime requires Node >= 22.0.0; **development** (tests, lint, release tooling: vitest 5, eslint 10,
> semantic-release 25) requires Node >= 22.14.0.

> **VSA 9 vs VSA X.** VSA X (VSA 10) is a different product with a different API (v3, Basic
> `TokenId:TokenSecret` auth). For the classic on-prem VSA 9 REST API use
> [`@wyre-ai/node-kaseya-vsa`](https://github.com/WYRE-AI/node-kaseya-vsa) (WYRE-AI/node-kaseya-vsa).

## Install

The package is published to GitHub Packages under the `@wyre-ai` scope.

```ini
# .npmrc
@wyre-ai:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

```bash
npm install @wyre-ai/node-kaseya-vsax
```

## Usage

```ts
import { KaseyaVsaxClient } from '@wyre-ai/node-kaseya-vsax';

const client = new KaseyaVsaxClient({
  serverUrl: 'acme.vsax.net', // also accepts https://…, …/api/v3
  tokenId: process.env.VSAX_TOKEN_ID!,
  tokenSecret: process.env.VSAX_TOKEN_SECRET!,
});

const env = await client.environment.get();
const page = await client.devices.list({ top: 50, filter: "contains(Name,'srv')", count: true });

for await (const device of client.devices.listAll({ top: 100 })) {
  console.log(device.Identifier, device.Name);
}

await client.automation.scripts.run('script-id', { DeviceIdentifier: 'device-guid' });
```

Resources: `devices`, `assets`, `automation.{scripts,tasks,workflows}`, `notifications` (+ `.webhooks`),
`organizations`, `sites`, `groups`, `customFields`, `scopes`, `patchManagement`,
`endpointProtection`, `environment`, `auditLogs`, `rateLimits`. Responses are unwrapped from the
`{ Data, Meta }` envelope. Write methods (`run`, `create`, `update`, `delete`, `move`, `publish`,
`notify`, ...) simply call the endpoint; **the SDK does no write gating** - do that in the caller.

`customFields.usage(id, params?)` and `scopes.usage(id, params?)` return one page as
`CustomFieldUsage[]` and `ScopeUsage[]`, respectively. Both accept optional `ListParams`
such as `{ skip: 20, top: 10, filter: "Id gt 0", orderby: "Id desc" }`.
Webhook creation and updates require `WebhookRequest.Url`.

### Configuration

| Option | Default | Notes |
| --- | --- | --- |
| `serverUrl` | required | Normalized to `https://<host>/api/v3` |
| `tokenId` / `tokenSecret` | required | Trimmed; no CR/LF; no `:` in `tokenId` |
| `timeoutMs` | `30000` | Per attempt; `KaseyaVsaxTimeoutError` |
| `maxRetries` | `2` | 429 (all methods); 502/503/504 (idempotent methods only) |
| `maxRetryAfterSeconds` | `60` | Larger `Retry-After` throws instead of sleeping |
| `authFailureThreshold` / `authCooldownMs` | `2` / `300000` | Auth circuit breaker (401 only) |
| `authCircuitStore` | per-instance | `createAuthCircuitStore()` to share breaker state across clients (keyed by host + SHA-256 of tokenId) |
| `maxPages` | `1000` | Pagination cap |
| `allowedHostSuffix` | `.vsax.net` | Exactly one label before the suffix |
| `fetch`, `sleep`, `now`, `random` | globals | Injectable for tests |

## Security behaviors

- **Host allow-list.** By default, credentials are only sent to `<one-label>.vsax.net` over HTTPS:443. With a custom `allowedHostSuffix`, credentials are only sent to `<one-label><suffix>` over HTTPS:443. Rejected:
  `http:` and other schemes, userinfo, non-443 ports, IP literals, trailing dots, empty labels,
  multi-label or bare-suffix hosts (`a.b.vsax.net`, `vsax.net`, `vsax.net.evil.com`), non-API paths,
  query strings and fragments. See `validateVsaxHost` / `normalizeServerUrl`.
- **No redirects.** Every request uses `redirect: 'manual'`; any 3xx / opaque redirect throws
  `KaseyaVsaxRedirectError` and is never followed (the Authorization header would not be safe to resend).
- **Path parameters** are `encodeURIComponent`'d; empty, `.`, `..`, or values containing `/` or `\` are rejected.
- **Secrets never surface.** Errors (message, stack, `JSON.stringify`, `util.inspect`) never contain the
  token id/secret, the Authorization header or the base64 credential. Upstream bodies on errors are
  scrubbed for literal and JSON-escaped credentials, including in keys and incomplete JSON,
  before truncation to 500 characters. `path` has no query string. Credentials are held in private
  `#` fields, not on enumerable client state.
- **Auth circuit breaker.** VSA X blocks source IPs that make too many failed requests (100/min, 2000/hr).
  After `authFailureThreshold` (2) consecutive **401** responses the client throws
  `KaseyaVsaxAuthCircuitOpenError` (with `retryAfterMs`) **without calling fetch** until `client.resetAuthCircuit()` or the
  cooldown (5 min) elapses. 403 does not count: it throws `KaseyaVsaxForbiddenError` and leaves the circuit
  closed. 401/403 are never retried. A success resets the counter. After the cooldown the circuit is
  **half-open and admits exactly one probe request**: concurrent callers (including other clients sharing the
  store) get `KaseyaVsaxAuthCircuitOpenError` while the probe holds the lease. A 2xx closes the circuit and
  a 401 starts a new cooldown as soon as the status arrives, even if the body later fails or times out.
  If the call ends without either status, it releases the probe for the next caller.
  The probe is leased for `timeoutMs` plus a 1s margin (renewed to cover any retry
  backoff), so a crashed probe cannot wedge the circuit.
- **Shared circuits.** Pass the same `authCircuitStore` from `createAuthCircuitStore()` to clients using the same
  host and token ID. The key contains the host and a hash of the token ID. The first 401 pins the threshold
  and cooldown until the circuit closes. Only a 2xx from the current probe counts as a successful recovery.
  Verdict writes to custom stores are best-effort. If a store refuses to clear failures after a 2xx,
  earlier failures remain counted. This conservative behavior can trip the breaker sooner.
  Each logical call reserves capacity before sending and holds it through retries. Reservations count toward
  the 10,000-key limit. With spare capacity, admitting a key reclaims nothing. A circuit whose cooldown
  has elapsed stays half-open and admits a single probe.
- **Capacity pressure.** When a new key needs a slot in a full store, the built-in store first removes idle
  entries, then stale untripped failures if needed. Only if still full does it
  reclaim one tripped circuit with generation zero, an elapsed cooldown, no live probe and no
  in-flight calls. Tripped circuits with a nonzero generation keep their single-probe recovery
  even under capacity pressure. If all slots remain
  protected, new keys fail with `KaseyaVsaxAuthCircuitOpenError` before fetch. Explicit `reclaim(now)`
  can clean up idle and stale untripped state but always preserves tripped circuits.
- **Credential rotation.** Create the replacement client and call `resetAuthCircuit()` on it.
  Reset synchronously compares the caller's generation with the stored generation before advancing it.
  If two clients share a generation, the first successful reset wins. The other client's reset throws
  `KaseyaVsaxAuthCircuitOpenError` without changing the store or its binding. A successful reset
  binds the caller to a new generation and retires every other existing client sharing the same
  store, host and token ID, even if it has the same secret. Retired clients reject every later send
  with `KaseyaVsaxAuthCircuitOpenError` without calling fetch. This includes new requests, retries
  and later pages of existing iterators. Clients created after the reset bind to the current generation,
  so construct them with the replacement secret. They can reset that generation later.
  If you fixed credentials server-side and want to keep using the same client, call
  `resetAuthCircuit()` on that client.
  Even on the calling client or a local circuit, pending attempts and retries admitted before reset
  cannot send. Reset cannot cancel a request already sent. Its 401 or 2xx verdict is ignored.
  If the store write fails, reset throws and the caller keeps its previous binding.
- **Generation storage.** The built-in store keeps a generation marker for each reset key even
  after all calls settle. Each marker counts toward the 10,000-key limit. Reclamation preserves every nonzero generation,
  even for legacy markers without `preResetInFlight` and regardless of `retainUntil`. Custom shared
  stores must implement synchronous `acquire` and `release` and persist every state field,
  including `generation`, `inFlight` and `preResetInFlight`. A client can send only when its
  generation matches the stored value. Losing an entry restores generation zero, which blocks
  newer clients and can allow an old generation-zero client to send again.
  Probe or reservation cleanup failures emit a fixed `KaseyaVsaxWarning` without changing the
  request outcome. A store that fails to release reservations can run out of capacity.
- **Error `detail`.** Every `KaseyaVsaxError` built from an upstream response exposes `detail`: the scrubbed,
  truncated upstream text without the `Bad request (400):` style prefix that `message` carries.
- **Bounded retries.** 429 is retried for all methods; 502/503/504 only for idempotent ones. No retries on other 4xx or 500 and none on timeouts/network errors.

## Pagination

`list()` fetches one page. `listAll()` returns an async iterable (with `.toArray()`) that pages with
`$top`/`$skip` (default `top` 100; most endpoints cap `$top` at 100, devices are uncapped) and stops
when `Meta.TotalCount` is reached (if present) or a page is shorter than the largest page seen (servers
may cap `$top`, so a page shorter than the requested `top` does not end iteration). When the server returns `Meta.NextQueryLink` (TotalCount > 5000) it is followed **only** if
it is an `https` URL on exactly the configured host (no userinfo, no port) under `/api/v3/`; otherwise
`KaseyaVsaxPaginationError`. Repeated links (ignoring fragments), empty pages that still offer a link, and more than `maxPages`
pages also raise `KaseyaVsaxPaginationError`.

## Errors

If reading a response body fails, network and timeout errors retain the HTTP status.
Responses with status 401 or 403 still raise authentication or permission errors.

All extend `KaseyaVsaxError` (`status?`, `code`, `method`, `path`, `body`):
`ConfigError`, `AuthenticationError` (401), `ForbiddenError` (403), `NotFoundError` (404),
`ValidationError` (400 / bad local input), `RateLimitError` (429, `retryAfterSeconds`), `ServerError` (5xx),
`RedirectError`, `PaginationError`, `AuthCircuitOpenError`, `TimeoutError`, `NetworkError`
(all prefixed `KaseyaVsax`).

## Rate limits

Roughly 3600 requests/hour per token + endpoint. On 429 the client honors `Retry-After` (seconds or
HTTP-date) and retries up to `maxRetries`; if it exceeds `maxRetryAfterSeconds` it throws
`KaseyaVsaxRateLimitError` immediately. 502/503/504 are retried with exponential backoff + jitter only for idempotent methods (GET, HEAD, PUT,
DELETE, OPTIONS); a POST throws `KaseyaVsaxServerError` on the first 5xx so it is never replayed.
`client.lastRateLimit` exposes the latest `X-RateLimit-*` values; `client.rateLimits.get()` fetches the
server-side view.

## Development

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

License: Apache-2.0
