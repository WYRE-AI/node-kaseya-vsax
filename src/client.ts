/**
 * Main Kaseya VSA X client.
 */

import { resolveConfig, type KaseyaVsaxConfig } from './config.js';
import { HttpClient, type RateLimitInfo } from './http.js';
import { AssetsResource } from './resources/assets.js';
import {
  AutomationResource,
  ScriptsResource,
  TasksResource,
  WorkflowsResource,
} from './resources/automation.js';
import { DevicesResource } from './resources/devices.js';
import {
  AuditLogsResource,
  CustomFieldsResource,
  EndpointProtectionResource,
  EnvironmentResource,
  PatchManagementResource,
  RateLimitsResource,
  ScopesResource,
} from './resources/misc.js';
import { NotificationsResource } from './resources/notifications.js';
import { GroupsResource, OrganizationsResource, SitesResource } from './resources/organizations.js';

/**
 * Kaseya VSA X (VSA 10) REST API v3 client.
 *
 * @example
 * ```typescript
 * const client = new KaseyaVsaxClient({
 *   serverUrl: 'acme.vsax.net',
 *   tokenId: process.env.VSAX_TOKEN_ID!,
 *   tokenSecret: process.env.VSAX_TOKEN_SECRET!,
 * });
 * for await (const device of client.devices.listAll()) console.log(device.Name);
 * ```
 */
export class KaseyaVsaxClient {
  // Credentials live only inside HttpClient's private (#) fields; the raw
  // config is deliberately not retained on the client.
  readonly #http: HttpClient;

  /** Devices (`/devices`). */
  readonly devices: DevicesResource;
  /** Assets (`/assets`). */
  readonly assets: AssetsResource;
  /** Automation: scripts, tasks and workflows (`/automation`). */
  readonly automation: AutomationResource;
  /** Notifications and notification webhooks (`/notifications`). */
  readonly notifications: NotificationsResource;
  /** Organizations (`/organizations`). */
  readonly organizations: OrganizationsResource;
  /** Sites (`/sites`). */
  readonly sites: SitesResource;
  /** Groups (`/groups`). */
  readonly groups: GroupsResource;
  /** Custom fields (`/customfields`). */
  readonly customFields: CustomFieldsResource;
  /** Scopes (`/scopes`). */
  readonly scopes: ScopesResource;
  /** Patch management policies (`/patchmanagement`). */
  readonly patchManagement: PatchManagementResource;
  /** Endpoint protection policies (`/endpointprotection`). */
  readonly endpointProtection: EndpointProtectionResource;
  /** Environment information (`/environment`). */
  readonly environment: EnvironmentResource;
  /** Audit logs (`/auditlogs`). */
  readonly auditLogs: AuditLogsResource;
  /** Rate limits (`/ratelimits`). */
  readonly rateLimits: RateLimitsResource;

  /** Create a client from the given configuration. */
  constructor(config: KaseyaVsaxConfig) {
    const http = new HttpClient(resolveConfig(config));
    this.#http = http;

    this.devices = new DevicesResource(http);
    this.assets = new AssetsResource(http);
    this.automation = new AutomationResource(
      new ScriptsResource(http),
      new TasksResource(http),
      new WorkflowsResource(http),
    );
    this.notifications = new NotificationsResource(http);
    this.organizations = new OrganizationsResource(http);
    this.sites = new SitesResource(http);
    this.groups = new GroupsResource(http);
    this.customFields = new CustomFieldsResource(http);
    this.scopes = new ScopesResource(http);
    this.patchManagement = new PatchManagementResource(http);
    this.endpointProtection = new EndpointProtectionResource(http);
    this.environment = new EnvironmentResource(http);
    this.auditLogs = new AuditLogsResource(http);
    this.rateLimits = new RateLimitsResource(http);
  }

  /** Normalized tenant base URL (`https://<host>/api/v3`). */
  get baseUrl(): string {
    return `https://${this.#http.host}/api/v3`;
  }

  /** Rate-limit headers from the most recent response that carried them. */
  get lastRateLimit(): RateLimitInfo | undefined {
    return this.#http.lastRateLimit;
  }

  /** Whether the auth circuit breaker is open. */
  get authCircuitOpen(): boolean {
    return this.#http.authCircuitOpen;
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
    this.#http.resetAuthCircuit();
  }
}
