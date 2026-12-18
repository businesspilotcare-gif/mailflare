-- What automatic Cloudflare email setup changed for a domain in our own account
-- (src/lib/domains/cloudflare-provisioning.ts), as JSON, so deleting the domain
-- reverses exactly those changes and nothing else. NULL: nothing was changed.
ALTER TABLE `domains` ADD `cloudflare_changes` text;
