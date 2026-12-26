import type { Loose, NotificationPriority } from './common.js';

export interface Notification {
  Id: number;
  Message?: string;
  DateTime?: string;
  Priority?: Loose<NotificationPriority>;
}

export interface NotifyRequest {
  /** Instance that triggered the notification (max 100 chars). */
  InstanceId: string;
  Title: string;
  /** Max 5000 chars; defaults to Title. */
  Message?: string;
  Priority?: NotificationPriority;
}

export interface NotifyResult {
  NotificationId: number;
}

/**
 * Result of creating a notification webhook. The API also returns the webhook `SecretKey`,
 * which is used to verify the HMAC SHA-256 signature of delivered notifications.
 */
export interface NotificationWebhookCreated extends NotificationWebhook {
  /** HMAC SHA-256 signing key for notifications delivered to the webhook. */
  SecretKey?: string;
}

/** Result of regenerating a notification webhook secret key. */
export interface NotificationWebhookSecret {
  /** The new HMAC SHA-256 signing key. The previous key is no longer valid. */
  SecretKey: string;
}

/** Notification webhook as returned by list and get. */
export interface NotificationWebhook {
  Id: number;
  Name?: string;
  Description?: string;
  Priorities?: Array<Loose<NotificationPriority>>;
  OrganizationIds?: number[];
  Headers?: Array<{ Key: string; Value: string }> | Record<string, string>;
  Url?: string;
  CreatedAt?: string;
  Language?: Loose<'en' | 'de'>;
}

export interface WebhookRequest {
  Name: string;
  Description?: string;
  Priorities: NotificationPriority[];
  OrganizationIds?: number[];
  Headers?: Array<{ Key: string; Value: string }> | Record<string, string>;
  Url?: string;
  Language?: 'en' | 'de';
  [key: string]: unknown;
}
