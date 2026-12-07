-- Web Push is removed; operators are told through the notification hub
-- (Telegram, Discord) and the operator mail. Dropping the table drops its
-- privacy triggers with it.
DROP TABLE IF EXISTS push_subscriptions;

-- Deployments that once embedded the notification hub's runtime kept its
-- tables in this database (created by the hub's shared migrations). The hub
-- now owns its own database; copy these rows there before applying this.
DROP TABLE IF EXISTS notification_hub_action_jobs;
DROP TABLE IF EXISTS notification_hub_audit;
DROP TABLE IF EXISTS notification_hub_sessions;
DROP TABLE IF EXISTS notification_hub_accounts;
DROP TABLE IF EXISTS notification_hub_operators;
DROP TABLE IF EXISTS notification_hub_deliveries;
DROP TABLE IF EXISTS notification_hub_notifications;
DROP TABLE IF EXISTS notification_hub_service_keys;
DROP TABLE IF EXISTS notification_hub_settings;
DROP TABLE IF EXISTS notification_hub_interaction_receipts;
DROP TABLE IF EXISTS notification_hub_migrations;
