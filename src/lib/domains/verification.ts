import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { queryDns } from "@/lib/dns-query";
import {
	getDomainVerification,
	markDomainVerified,
	verificationTxtRecord,
} from "@/lib/organizations/service";
import { isManualZone } from "@/lib/domains/provision";
import { syncOutboundSenderDomains } from "@/lib/outbound/sender-domains";
import { isOutboundMailConfigured } from "@/lib/email/outbound-config";
import { canProvisionOnCloudflare, provisionCloudflareEmail } from "@/lib/domains/cloudflare-provisioning";
import { mergeCloudflareChanges, parseCloudflareChanges } from "@/lib/domains/cloudflare-provisioning-utils";

export type DomainVerificationResult = {
	verified: boolean;
	hostname: string;
	expected: { type: "TXT"; name: string; content: string } | null;
	found: string[];
	status: "pending" | "verified" | "expired" | "active" | "missing";
};

/**
 * Check public DNS for the Mailflare ownership TXT, then activate the domain
 * when the token is present. Cloudflare-managed domains are already active.
 */
export async function verifyDomainOwnership(
	env: CloudflareEnv,
	input: { domainId: string; organizationId: string },
): Promise<DomainVerificationResult> {
	const db = getDb(env);
	const [domain] = await db
		.select()
		.from(domains)
		.where(and(eq(domains.id, input.domainId), eq(domains.organizationId, input.organizationId)))
		.limit(1);
	if (!domain) throw new Error("Domain not found");

	if (!isManualZone(domain.zoneId) && domain.status === "active") {
		return {
			verified: true,
			hostname: domain.hostname,
			expected: null,
			found: [],
			status: "active",
		};
	}

	// A domain whose zone is in our own Cloudflare account needs no TXT proof: set its
	// email up automatically and activate it. This also rescues domains added while
	// automatic setup was unavailable or failed; anything else falls through to TXT.
	if (domain.status !== "active" && canProvisionOnCloudflare(env)) {
		const automatic = await provisionCloudflareEmail(env, domain.hostname);
		if (automatic.status === "configured") {
			if (await getDomainVerification(env, domain.id)) await markDomainVerified(env, domain.id);
			const cloudflareChanges = mergeCloudflareChanges(parseCloudflareChanges(domain.cloudflareChanges), automatic.changes);
			await db
				.update(domains)
				.set({
					status: "active",
					routingEnabled: true,
					routingStatus: "cloudflare",
					sendingEnabled: automatic.sendingEnabled || domain.sendingEnabled,
					...(cloudflareChanges ? { cloudflareChanges: JSON.stringify(cloudflareChanges) } : {}),
				})
				.where(eq(domains.id, domain.id));
			return { verified: true, hostname: domain.hostname, expected: null, found: [], status: "active" };
		}
		if (automatic.changes) {
			// Half-finished setup: keep a record of what it changed so delete can undo it.
			const cloudflareChanges = mergeCloudflareChanges(parseCloudflareChanges(domain.cloudflareChanges), automatic.changes);
			if (cloudflareChanges) await db.update(domains).set({ cloudflareChanges: JSON.stringify(cloudflareChanges) }).where(eq(domains.id, domain.id));
		}
	}

	const verification = await getDomainVerification(env, domain.id);
	if (!verification) {
		return {
			verified: domain.status === "active",
			hostname: domain.hostname,
			expected: null,
			found: [],
			status: domain.status === "active" ? "active" : "missing",
		};
	}

	const expected = verificationTxtRecord(verification.hostname, verification.token);
	let found: string[] = [];
	try {
		found = await queryDns(expected.name, "TXT");
	} catch {
		return {
			verified: false,
			hostname: domain.hostname,
			expected,
			found: [],
			status: "pending",
		};
	}

	const matched = found.some((value) => value.includes(expected.content) || value.includes(verification.token));
	if (!matched) {
		return {
			verified: false,
			hostname: domain.hostname,
			expected,
			found,
			status: verification.status === "expired" ? "expired" : "pending",
		};
	}

	await markDomainVerified(env, domain.id);
	const mailerReady = isOutboundMailConfigured(env);
	await db
		.update(domains)
		.set({
			status: "active",
			routingEnabled: true,
			...(mailerReady && domain.sendingRequested ? { sendingEnabled: true } : {}),
		})
		.where(eq(domains.id, domain.id));

	await syncOutboundSenderDomains(env);

	return {
		verified: true,
		hostname: domain.hostname,
		expected,
		found,
		status: "verified",
	};
}

/** TXT the operator must publish before Verify ownership (no DNS lookup). */
export async function getDomainOwnershipTxt(
	env: CloudflareEnv,
	input: { domainId: string; organizationId: string },
): Promise<{ type: "TXT"; name: string; content: string } | null> {
	const db = getDb(env);
	const [domain] = await db
		.select()
		.from(domains)
		.where(and(eq(domains.id, input.domainId), eq(domains.organizationId, input.organizationId)))
		.limit(1);
	if (!domain || !isManualZone(domain.zoneId) || domain.status === "active") return null;
	const verification = await getDomainVerification(env, domain.id);
	if (!verification) return null;
	return verificationTxtRecord(verification.hostname, verification.token);
}
