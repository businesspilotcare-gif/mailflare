-- SaaS tenant metadata in the app database, for installs without MongoDB (Cloudflare
-- Workers cannot run the MongoDB driver). Installs with MONGO_URL keep using MongoDB;
-- src/lib/organizations/service.ts picks the store. Same shape as the Mongo documents.
CREATE TABLE `organizations` (
	`id` text PRIMARY KEY NOT NULL,
	`slug` text NOT NULL,
	`name` text NOT NULL,
	`owner_user_id` text,
	`plan` text DEFAULT 'free' NOT NULL,
	`max_domains` integer NOT NULL,
	`max_mailboxes` integer NOT NULL,
	`created_at` integer NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX `organizations_slug_unique` ON `organizations` (`slug`);--> statement-breakpoint
CREATE INDEX `organizations_owner_idx` ON `organizations` (`owner_user_id`);--> statement-breakpoint
CREATE INDEX `organizations_created_idx` ON `organizations` (`created_at`);--> statement-breakpoint
CREATE TABLE `org_settings` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`display_name` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organizations`(`id`) ON UPDATE no action ON DELETE cascade
);--> statement-breakpoint
CREATE UNIQUE INDEX `org_settings_organization_unique` ON `org_settings` (`organization_id`);--> statement-breakpoint
CREATE TABLE `domain_verifications` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`domain_id` text NOT NULL,
	`hostname` text NOT NULL,
	`token` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	`verified_at` integer
);--> statement-breakpoint
CREATE UNIQUE INDEX `domain_verifications_org_hostname_unique` ON `domain_verifications` (`organization_id`,`hostname`);--> statement-breakpoint
CREATE INDEX `domain_verifications_domain_idx` ON `domain_verifications` (`domain_id`);
