import type { Db } from "mongodb";
import { and, asc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domainVerifications, organizations, orgSettings } from "@/db/schema";
import { newId } from "@/lib/ids";
import { isSaasModeEnabled } from "@/lib/runtime";
import {
	DEFAULT_ORG_LIMITS,
	SAAS_ORG_LIMITS,
	domainVerificationsCollection,
	organizationsCollection,
	orgSettingsCollection,
} from "./mongo-collections";
import { assertDomainHostname } from "@/lib/domains/hostname";
import type {
	DomainVerificationDocument,
	OrganizationDocument,
	OrgLimits,
	OrgSettingsDocument,
} from "./types";

/**
 * SaaS tenant metadata (organizations, their settings, domain ownership proofs)
 * lives in MongoDB when MONGO_URL is set (existing Docker/Coolify installs) and
 * otherwise in the app database (migration 0056), which is what Cloudflare
 * Workers uses: the MongoDB driver cannot run there. Every function below keeps
 * one signature and picks the store, so callers never care which one it is.
 */

export function isSaasMode(env?: Pick<CloudflareEnv, "SAAS_MODE">): boolean {
	return isSaasModeEnabled(env);
}

/** The MongoDB store, or null when tenant metadata lives in the app database. */
function mongo(env: CloudflareEnv): Db | null {
	return env.MONGO ?? null;
}

function slugify(name: string): string {
	const base = name
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return base || "org";
}

function rowToOrganization(row: typeof organizations.$inferSelect): OrganizationDocument {
	return {
		_id: row.id,
		slug: row.slug,
		name: row.name,
		ownerUserId: row.ownerUserId,
		createdAt: row.createdAt,
		plan: "free",
		limits: { maxDomains: row.maxDomains, maxMailboxes: row.maxMailboxes },
	};
}

function rowToVerification(row: typeof domainVerifications.$inferSelect): DomainVerificationDocument {
	return {
		_id: row.id,
		organizationId: row.organizationId,
		domainId: row.domainId,
		hostname: row.hostname,
		token: row.token,
		status: row.status as DomainVerificationDocument["status"],
		createdAt: row.createdAt,
		verifiedAt: row.verifiedAt,
	};
}

export async function createOrganization(
	env: CloudflareEnv,
	input: { name: string; ownerUserId: string; slug?: string },
): Promise<OrganizationDocument> {
	const id = newId("org");
	let slug = input.slug?.trim() || slugify(input.name);
	const doc: OrganizationDocument = {
		_id: id,
		slug,
		name: input.name.trim(),
		ownerUserId: input.ownerUserId,
		createdAt: new Date(),
		plan: "free",
		limits: { ...SAAS_ORG_LIMITS },
	};
	const settings: OrgSettingsDocument = {
		_id: newId("ogs"),
		organizationId: id,
		displayName: input.name.trim(),
		updatedAt: new Date(),
	};

	const db = mongo(env);
	if (db) {
		if (await organizationsCollection(db).findOne({ slug })) slug = `${slug}-${id.slice(-6).toLowerCase()}`;
		doc.slug = slug;
		await organizationsCollection(db).insertOne(doc);
		await orgSettingsCollection(db).insertOne(settings);
		return doc;
	}

	const sqlDb = getDb(env);
	const [taken] = await sqlDb.select({ id: organizations.id }).from(organizations).where(eq(organizations.slug, slug)).limit(1);
	if (taken) slug = `${slug}-${id.slice(-6).toLowerCase()}`;
	doc.slug = slug;
	await sqlDb.insert(organizations).values({
		id,
		slug,
		name: doc.name,
		ownerUserId: doc.ownerUserId,
		plan: doc.plan,
		maxDomains: doc.limits.maxDomains,
		maxMailboxes: doc.limits.maxMailboxes,
		createdAt: doc.createdAt,
	});
	await sqlDb.insert(orgSettings).values({
		id: settings._id,
		organizationId: id,
		displayName: settings.displayName,
		updatedAt: settings.updatedAt,
	});
	return doc;
}

/** Undo createOrganization when the rest of a signup fails. */
export async function deleteOrganization(env: CloudflareEnv, organizationId: string): Promise<void> {
	const db = mongo(env);
	if (db) {
		await Promise.allSettled([
			organizationsCollection(db).deleteOne({ _id: organizationId }),
			orgSettingsCollection(db).deleteMany({ organizationId }),
		]);
		return;
	}
	const sqlDb = getDb(env);
	await sqlDb.delete(orgSettings).where(eq(orgSettings.organizationId, organizationId));
	await sqlDb.delete(organizations).where(eq(organizations.id, organizationId));
}

export async function getOrganization(
	env: CloudflareEnv,
	organizationId: string,
): Promise<OrganizationDocument | null> {
	const db = mongo(env);
	if (db) return organizationsCollection(db).findOne({ _id: organizationId });
	const [row] = await getDb(env).select().from(organizations).where(eq(organizations.id, organizationId)).limit(1);
	return row ? rowToOrganization(row) : null;
}

/** The first organization created on this install (the SaaS operator), or null. */
export async function getFirstOrganization(env: CloudflareEnv): Promise<OrganizationDocument | null> {
	const db = mongo(env);
	if (db) {
		const [first] = await organizationsCollection(db).find({}).sort({ createdAt: 1, _id: 1 }).limit(1).toArray();
		return first ?? null;
	}
	const [row] = await getDb(env)
		.select()
		.from(organizations)
		.orderBy(asc(organizations.createdAt), asc(organizations.id))
		.limit(1);
	return row ? rowToOrganization(row) : null;
}

export async function getOrganizationLimits(
	env: CloudflareEnv,
	organizationId: string,
): Promise<OrgLimits> {
	if (!isSaasMode(env)) return { ...DEFAULT_ORG_LIMITS };
	const org = await getOrganization(env, organizationId);
	// Prefer stored limits, but never cap SaaS below the product defaults.
	const limits = org?.limits ?? { ...SAAS_ORG_LIMITS };
	return {
		maxDomains: Math.max(limits.maxDomains, SAAS_ORG_LIMITS.maxDomains),
		maxMailboxes: Math.max(limits.maxMailboxes, SAAS_ORG_LIMITS.maxMailboxes),
	};
}

export async function createDomainVerification(
	env: CloudflareEnv,
	input: { organizationId: string; domainId: string; hostname: string },
): Promise<DomainVerificationDocument> {
	const token = newId("vfy").replace(/[^a-zA-Z0-9]/g, "").slice(0, 32);
	const hostname = assertDomainHostname(input.hostname);
	const now = new Date();

	const db = mongo(env);
	if (db) {
		// Upsert without touching _id: replaceOne with a new _id fails on retries
		// ("immutable field '_id' was found to have been altered").
		const result = await domainVerificationsCollection(db).findOneAndUpdate(
			{ organizationId: input.organizationId, hostname },
			{
				$set: {
					organizationId: input.organizationId,
					domainId: input.domainId,
					hostname,
					token,
					status: "pending" as const,
					verifiedAt: null,
				},
				$setOnInsert: {
					_id: newId("dvf"),
					createdAt: now,
				},
			},
			{ upsert: true, returnDocument: "after" },
		);
		if (!result) throw new Error("Failed to create domain verification");
		return result;
	}

	// One proof per organization and hostname: a retry issues a fresh token on the same row.
	const sqlDb = getDb(env);
	await sqlDb
		.insert(domainVerifications)
		.values({
			id: newId("dvf"),
			organizationId: input.organizationId,
			domainId: input.domainId,
			hostname,
			token,
			status: "pending",
			createdAt: now,
			verifiedAt: null,
		})
		.onConflictDoUpdate({
			target: [domainVerifications.organizationId, domainVerifications.hostname],
			set: { domainId: input.domainId, token, status: "pending", verifiedAt: null },
		});
	const [row] = await sqlDb
		.select()
		.from(domainVerifications)
		.where(and(eq(domainVerifications.organizationId, input.organizationId), eq(domainVerifications.hostname, hostname)))
		.limit(1);
	if (!row) throw new Error("Failed to create domain verification");
	return rowToVerification(row);
}

export async function getDomainVerification(
	env: CloudflareEnv,
	domainId: string,
): Promise<DomainVerificationDocument | null> {
	const db = mongo(env);
	if (db) return domainVerificationsCollection(db).findOne({ domainId });
	const [row] = await getDb(env).select().from(domainVerifications).where(eq(domainVerifications.domainId, domainId)).limit(1);
	return row ? rowToVerification(row) : null;
}

export async function markDomainVerified(
	env: CloudflareEnv,
	domainId: string,
): Promise<void> {
	const db = mongo(env);
	if (db) {
		await domainVerificationsCollection(db).updateOne(
			{ domainId },
			{ $set: { status: "verified", verifiedAt: new Date() } },
		);
		return;
	}
	await getDb(env)
		.update(domainVerifications)
		.set({ status: "verified", verifiedAt: new Date() })
		.where(eq(domainVerifications.domainId, domainId));
}

export function verificationTxtRecord(hostname: string, token: string): {
	type: "TXT";
	name: string;
	content: string;
} {
	const host = assertDomainHostname(hostname);
	return {
		type: "TXT",
		name: `_mailflare-verify.${host}`,
		content: `mailflare-verification=${token}`,
	};
}

/**
 * Export the MongoDB tenant collections for backup alongside the database
 * dump. Without MongoDB the same records are ordinary tables, already in it.
 */
export async function exportMongoTenantData(env: CloudflareEnv): Promise<{
	organizations: OrganizationDocument[];
	domain_verifications: DomainVerificationDocument[];
	org_settings: OrgSettingsDocument[];
} | null> {
	const db = mongo(env);
	if (!db) return null;
	const [organizationDocs, domain_verifications, org_settings] = await Promise.all([
		organizationsCollection(db).find().toArray(),
		domainVerificationsCollection(db).find().toArray(),
		orgSettingsCollection(db).find().toArray(),
	]);
	return { organizations: organizationDocs, domain_verifications, org_settings };
}
