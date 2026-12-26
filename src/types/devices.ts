import type { JsonObject, Loose, NotificationPriority } from './common.js';

/** A managed device and its organization, site and group membership. */
export interface Device {
  Identifier: string;
  Name?: string;
  GroupId?: number;
  GroupName?: string;
  IsOnline?: boolean;
  IsAgentInstalled?: boolean;
  IsMdmEnrolled?: boolean;
  SiteId?: number;
  SiteName?: string;
  OrganizationId?: number;
  OrganizationName?: string;
  HasCustomFields?: boolean;
}

/** A notification associated with a device. */
export interface DeviceNotification {
  Id: number;
  Message?: string;
  DateTime?: string;
  Priority?: Loose<NotificationPriority>;
}

/** Antivirus information reported for a device. */
export type DeviceAntivirus = JsonObject;
/** A custom field associated with a device. */
export type DeviceCustomField = JsonObject;
/** A policy applied to a device. */
export type DeviceAppliedPolicy = JsonObject;

/** Destination group for a device move. */
export interface MoveDeviceRequest {
  GroupId: number;
}

/** Device and group details returned after a move. */
export interface MoveDeviceResult {
  DeviceIdentifier?: string;
  GroupId?: number;
  GroupName?: string;
}

/** Instance, group and display settings for publishing a device. */
export interface PublishDeviceRequest {
  InstanceId: string;
  GroupId: number;
  Name?: string;
  Description?: string;
  /** Groups of labels / web hook commands used to build the details view. */
  Contents?: JsonObject[];
  NextRefreshIntervalMinutes?: number;
  NotifyWhenOffline?: string;
}

/** Response returned after publishing a device. */
export type PublishDeviceResult = JsonObject;

/** Sections accepted by the assets `include` query parameter. */
export type AssetSection =
  | 'Tags'
  | 'Updates'
  | 'AvailableUpdates'
  | 'InstalledUpdates'
  | 'Security'
  | 'AssetInfo'
  | 'IpAddresses'
  | 'LocalIpAddresses'
  | 'Disks'
  | 'InstalledSoftware'
  | 'None';

/** Device inventory with the requested asset sections. */
export interface Asset {
  Identifier: string;
  Name?: string;
  GroupName?: string;
  Description?: string;
  [section: string]: unknown;
}
