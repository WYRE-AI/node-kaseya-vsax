import type { Loose } from './common.js';

/** Team access entry on an organization. */
export interface AccessItem {
  TeamName: string;
  AccessLevel: Loose<'ReadOnly' | 'FullAccess'>;
}

/** Organization as returned by the API. */
export interface Organization {
  Id: number;
  Name?: string;
  /** Lowercase `type` matches the live API response (the request body uses `Type`). */
  type?: Loose<'Internal' | 'Customer'>;
  HasCustomFields?: boolean;
  /** Name/casing matches the live API (it returns `PsaMappingType`, not `PsaMappingId`). */
  PsaMappingType?: string | null;
  PsaIntegrationType?: string | null;
  PsaQueueName?: string;
  PsaNotificationType?: string;
  Access?: AccessItem[];
}

/** Request body for creating or updating an organization. */
export interface OrganizationRequest {
  Name: string;
  Type?: 'Internal' | 'Customer';
  Access?: AccessItem[];
}

/** Contact details of a site. */
export interface ContactInformation {
  Phone?: string;
  Fax?: string;
  Email?: string;
  ContactName?: string;
  CountryCode?: string;
  City?: string;
  Address1?: string;
  Address2?: string;
  Zip?: string;
}

/** Site as returned by the API. */
export interface Site {
  Id: number;
  Name?: string;
  ContactInformation?: ContactInformation;
  ParentId?: number;
  ParentName?: string;
  HasCustomFields?: boolean;
  PsaMappingId?: number | null;
  PsaIntegrationType?: string | null;
}

/** Request body for creating a site. */
export interface CreateSiteRequest {
  Name: string;
  ParentId: number;
  ContactInformation?: ContactInformation;
}

/** Request body for updating a site. */
export interface UpdateSiteRequest {
  Name: string;
  ContactInformation?: ContactInformation;
}

/** Device group as returned by the API. */
export interface Group {
  Id: number;
  IsActive?: boolean;
  Name?: string;
  ParentSiteId?: number;
  ParentSiteName?: string;
  ParentOrganizationId?: number;
  ParentOrganizationName?: string;
  Notes?: string | null;
  HasCustomFields?: boolean;
  PsaMappingId?: number | null;
  /** Name/casing matches the live API. */
  PsaMappingType?: string | null;
  PsaIntegrationType?: string | null;
}

/** Request body for creating a group. */
export interface CreateGroupRequest {
  Name: string;
  ParentId: number;
  Notes?: string;
}

/** Request body for updating a group. */
export interface UpdateGroupRequest {
  Name: string;
  Notes?: string;
}

/** Agent package type available for a group. */
export type GroupPackageType = 'windows_agent_x64' | 'windows_agent_x86';

/** Downloadable agent package for a group. */
export interface GroupPackage {
  Name: string;
  Url: string;
}
