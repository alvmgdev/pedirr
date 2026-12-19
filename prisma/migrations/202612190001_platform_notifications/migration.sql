-- Notifications are the platform's alone: drop each reseller's own settings, with their
-- encrypted SMTP password, Discord webhook and linked Telegram chat.
DELETE FROM "Setting" WHERE "key" LIKE 'notifications:%';
