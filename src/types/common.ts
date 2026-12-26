/** Shared type aliases. */

/** Loose JSON object for sections the docs describe only as "object". */
export type JsonObject = Record<string, unknown>;

/** Priority levels accepted when sending notifications. */
export type NotificationPriority = 'Low' | 'Normal' | 'Elevated' | 'Critical';

/** Entity types to which a custom field can be assigned. */
export type CustomFieldContextType = 'Organization' | 'Site' | 'Group' | 'Device';

/** Union of known literals that still accepts any other string the server may add. */
export type Loose<T extends string> = T | (string & Record<never, never>);
