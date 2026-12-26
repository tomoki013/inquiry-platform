-- When the last old report of a project went to the moderation platform.
-- NULL while its setting does not say so, or while some are still to go.
ALTER TABLE ticket_switches ADD COLUMN reports_at TEXT;
