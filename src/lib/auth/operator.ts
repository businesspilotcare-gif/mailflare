import { and, asc, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { getFirstOrganization } from "@/lib/organizations/service";
import { DEFAULT_ORGANIZATION_ID } from "@/lib/organizations/utils";
import { isSaasModeEnabled } from "@/lib/runtime";
import { getOperatorOrganizationId, setOperatorOrganizationId } from "./admin";
import { pickOperatorOrganization, type OperatorCandidate } from "./operator-utils";

/**
 * The first organization created on a SaaS install: the earliest SaaS
 * organization (MongoDB or the app database), or `org_default` when the install was set up before
 * SaaS mode and its setup admin came first. Stray `org_default` rows (anything
 * inserted without an organization) do not count: only that org's primary
 * admin, which only setup creates.
 */
export async function findOperatorOrganizationId(env: CloudflareEnv): Promise<string | null> {
	const candidates: OperatorCandidate[] = [];
	const db = getDb(env);
	const [setupAdmin] = await db
		.select({ createdAt: users.createdAt })
		.from(users)
		.where(and(eq(users.organizationId, DEFAULT_ORGANIZATION_ID), eq(users.isPrimaryAdmin, true)))
		.orderBy(asc(users.createdAt))
		.limit(1);
	if (setupAdmin) candidates.push({ organizationId: DEFAULT_ORGANIZATION_ID, createdAt: setupAdmin.createdAt });

	const first = await getFirstOrganization(env);
	if (first) candidates.push({ organizationId: first._id, createdAt: first.createdAt });
	else if (!setupAdmin) {
		// No organization recorded yet: fall back to the organization of the earliest account.
		const [earliest] = await db
			.select({ organizationId: users.organizationId, createdAt: users.createdAt })
			.from(users)
			.orderBy(asc(users.createdAt), asc(users.id))
			.limit(1);
		if (earliest) candidates.push(earliest);
	}

	return pickOperatorOrganization(candidates);
}

/** Re-check the answer this often, so a deleted first organization does not stay cached. */
const OPERATOR_RECHECK_MS = 10 * 60_000;
/** While unresolved (fresh install, or the lookup failed), retry at most this often. */
const OPERATOR_RETRY_MS = 30_000;
/** Never hold a request longer than this on the lookup (e.g. MongoDB unreachable). */
const OPERATOR_LOOKUP_TIMEOUT_MS = 3_000;

type OperatorLookupGlobal = typeof globalThis & {
	__mailflareOperatorCheckedAt?: number;
	__mailflareOperatorLookup?: Promise<void> | null;
};

/**
 * Resolve and remember the operator organization (SaaS mode). Requests
 * share one lookup; once known it is re-checked every ten minutes in the
 * background of a request, keeping the last answer if a re-check fails. While
 * nothing is known yet nobody is the instance owner (fail closed).
 */
export async function ensureOperatorOrganization(env: CloudflareEnv): Promise<void> {
	if (!isSaasModeEnabled(env)) return;
	const state = globalThis as OperatorLookupGlobal;
	const known = getOperatorOrganizationId();
	const age = Date.now() - (state.__mailflareOperatorCheckedAt ?? 0);
	if (age < (known ? OPERATOR_RECHECK_MS : OPERATOR_RETRY_MS)) return;
	if (!state.__mailflareOperatorLookup) {
		state.__mailflareOperatorCheckedAt = Date.now();
		state.__mailflareOperatorLookup = (async () => {
			try {
				const organizationId = await withTimeout(findOperatorOrganizationId(env), OPERATOR_LOOKUP_TIMEOUT_MS);
				if (organizationId) setOperatorOrganizationId(organizationId);
			} catch (error) {
				// Keep the last known answer; without one, nobody gets installation-wide rights.
				console.error("Could not resolve the operator organization", error);
			} finally {
				state.__mailflareOperatorLookup = null;
			}
		})();
	}
	// A re-check of a known answer never delays the request; a first lookup does.
	if (!known) await state.__mailflareOperatorLookup;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`Operator organization lookup timed out after ${ms}ms`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
