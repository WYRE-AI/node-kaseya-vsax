import type { CustomFieldContextType, JsonObject, Loose } from './common.js';

/** Custom field definition. */
export interface CustomField {
  Id: number;
  Name?: string;
  Description?: string;
  Type?: Loose<'Text' | 'Number' | 'Date' | 'Boolean'>;
  DefaultValue?: string;
  GlobalValue?: string | null;
  IsReadOnly?: boolean;
  /** Plural `Contexts` matches the live API response. */
  Contexts?: string[];
  ExpirationDate?: string | null;
  CreatedAt?: string;
}

/** A custom field value attached to an organization/site/group/device. */
export interface AssignedCustomField {
  ContextType?: Loose<CustomFieldContextType>;
  ContextItemId?: string;
  Id?: number;
  Name?: string;
  Value?: string | null;
  Type?: string;
}

/** Request body for assigning a custom field. */
export interface AssignCustomFieldRequest {
  ContextType: CustomFieldContextType;
  ContextItemId: string;
  UseDefaultValue?: boolean;
  /** Required when UseDefaultValue is false. */
  Value?: string;
}

/** Request body for unassigning a custom field. */
export interface UnassignCustomFieldRequest {
  ContextType: CustomFieldContextType;
  ContextItemId: string;
}

/** Usage information for a custom field. */
export type CustomFieldUsage = JsonObject;

/** Scope definition. */
export interface Scope {
  Id: number;
  Name?: string;
  [key: string]: unknown;
}
/** Usage information for a scope. */
export type ScopeUsage = JsonObject;

/** Patch management policy. */
export type PatchManagementPolicy = {
  Id?: number;
  Name?: string;
  Description?: string;
  GeneralSettings?: JsonObject;
  OsRules?: JsonObject[];
  SoftwareRules?: JsonObject[];
};

/** Global patch management rules. */
export interface PatchManagementGlobalRules {
  OsRules?: JsonObject[];
  SoftwareRules?: JsonObject[];
}

/** Endpoint protection policy. */
export type EndpointProtectionPolicy = JsonObject;

/** Environment and license information for the tenant. */
export interface EnvironmentInfo {
  ProductVersion?: string;
  CustomerId?: string;
  CustomerName?: string;
  ServerType?: Loose<'SaaS' | 'On-Prem'>;
  Language?: string;
  License?: JsonObject;
}

/** Audit log entry. */
export interface AuditLogEntry {
  ActionId?: number;
  AssociatedAccountUsername?: string | null;
  AuditLogRecordId: number;
  AuditLogRecordDateTime?: string;
  CategoryId?: number;
  DeviceGroupName?: string;
  DeviceIdentifier?: string;
  DeviceName?: string;
  EventDescription?: string;
  EventTypeId?: number;
  ExtraInformation?: string | null;
  RequestIpAddress?: string;
  RequestSource?: string;
  User?: string;
  UserAgentDevice?: string;
  UserAgentDeviceId?: string;
}

/** Rate-limit counters for one rule. */
export interface RateLimitStats {
  Limit: number;
  Remaining: number;
  PeriodInSeconds: number;
  ResetInSeconds?: number;
  RetryInSeconds?: number;
}

/** Rate limits for one endpoint. */
export interface EndpointRateLimits {
  EndpointName: string;
  Rules: RateLimitStats[];
}

/** Rate-limit overview. */
export interface RateLimits {
  FailedRequestRateLimits?: RateLimitStats[];
  EndpointRateLimits?: EndpointRateLimits[];
}
