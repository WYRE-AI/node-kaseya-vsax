import type { Loose, NotificationPriority } from './common.js';

/** A notification returned by the notifications API. */
export interface Notification {
  Id: number;
  Message?: string;
  DateTime?: string;
  Priority?: Loose<NotificationPriority>;
}

/** Content and priority of a notification to send. */
export interface NotifyRequest {
  /** Instance that triggered the notification (max 100 chars). */
  InstanceId: string;
  Title: string;
  /** Max 5000 chars; defaults to Title. */
  Message?: string;
  Priority?: NotificationPriority;
}

/** Identifier assigned to a new notification. */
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
  Description?: string | null;
  Priorities?: Array<Loose<NotificationPriority>>;
  OrganizationIds?: number[] | null;
  Headers?: Array<{ Key: string; Value: string }> | Record<string, string> | null;
  Url?: string;
  CreatedAt?: string;
  Language?: Loose<'en' | 'de'>;
}

/** Delivery URL and subscription settings for creating or updating a webhook. */
export interface WebhookRequest {
  Name: string;
  Description?: string;
  Priorities: NotificationPriority[];
  OrganizationIds?: number[] | null;
  Headers?: Array<{ Key: string; Value: string }> | Record<string, string>;
  Url: string;
  Language?: 'en' | 'de';
  [key: string]: unknown;
}
