import { isNodeRuntime, isSaasModeEnabled } from "@/lib/runtime";
import type { SessionUser } from "./types";

/** Same value as DEFAULT_ORGANIZATION_ID; inlined so this module stays free of the Mongo service. */
const OPERATOR_ORGANIZATION_ID = "org_default";

export function isAdmin(user: Pick<SessionUser, "role">): boolean {
	return user.role === "admin";
}

export function assertAdmin(user: Pick<SessionUser, "role">): void {
	if (!isAdmin(user)) {
		throw new Error("Forbidden");
	}
}

/**
 * The primary admin is the single account created during setup. Only it can
 * manage other admins and reach owner-only administration pages.
 */
export function isPrimaryAdmin(
	user: Pick<SessionUser, "role" | "isPrimaryAdmin">,
): boolean {
	return user.role === "admin" && user.isPrimaryAdmin;
}

export function assertPrimaryAdmin(
	user: Pick<SessionUser, "role" | "isPrimaryAdmin">,
): void {
	if (!isPrimaryAdmin(user)) {
		throw new Error("Forbidden");
	}
}

type OperatorGlobal = typeof globalThis & { __mailflareOperatorOrganizationId?: string | null };

/**
 * SaaS mode: the organization whose primary admin runs the installation,
 * found by `ensureOperatorOrganization` (src/lib/auth/operator.ts). Kept on
 * globalThis so every route bundle sees the same value.
 */
export function getOperatorOrganizationId(): string | null {
	return (globalThis as OperatorGlobal).__mailflareOperatorOrganizationId ?? null;
}

export function setOperatorOrganizationId(organizationId: string | null): void {
	(globalThis as OperatorGlobal).__mailflareOperatorOrganizationId = organizationId;
}

/**
 * The instance owner runs the whole installation: backups and restore, branding,
 * licenses, audit logs, global AI settings and updates all act on every tenant.
 * On a single-tenant install that is the primary admin. In SaaS mode
 * `/admin/signup` lets anyone mint a tenant, so the operator is the primary
 * admin of the first organization created on the install (operator.ts). Until
 * that is known: nobody on Node; on Workers the legacy `org_default` operator.
 */
export function isInstanceOwner(
	env: Pick<CloudflareEnv, "SAAS_MODE" | "MAILFLARE_RUNTIME"> | undefined,
	user: Pick<SessionUser, "role" | "isPrimaryAdmin" | "organizationId">,
): boolean {
	if (!isPrimaryAdmin(user)) return false;
	if (!isSaasModeEnabled(env)) return true;
	const operatorOrganizationId = getOperatorOrganizationId() ?? (isNodeRuntime(env) ? null : OPERATOR_ORGANIZATION_ID);
	return operatorOrganizationId !== null && user.organizationId === operatorOrganizationId;
}

export function assertInstanceOwner(
	env: Pick<CloudflareEnv, "SAAS_MODE" | "MAILFLARE_RUNTIME"> | undefined,
	user: Pick<SessionUser, "role" | "isPrimaryAdmin" | "organizationId">,
): void {
	if (!isInstanceOwner(env, user)) {
		throw new Error("Forbidden");
	}
}

/**
 * Overview card: version check and SQLite migrations act on the whole
 * installation, so they belong to the instance owner on every runtime (on Node
 * SaaS, the first organization's primary admin — not every tenant's).
 */
export function canManageApplicationUpdate(
	env: Pick<CloudflareEnv, "SAAS_MODE" | "MAILFLARE_RUNTIME"> | undefined,
	user: Pick<SessionUser, "role" | "isPrimaryAdmin" | "organizationId">,
): boolean {
	return isInstanceOwner(env, user);
}

/** Domains can be managed by the primary admin or an admin the primary granted it to. */
export function canManageDomains(
	user: Pick<SessionUser, "role" | "isPrimaryAdmin" | "canManageDomains">,
): boolean {
	return isPrimaryAdmin(user) || (user.role === "admin" && user.canManageDomains);
}

/** User accounts can be managed by the primary admin or an admin the primary granted it to. */
export function canManageUsers(
	user: Pick<SessionUser, "role" | "isPrimaryAdmin" | "canManageUsers">,
): boolean {
	return isPrimaryAdmin(user) || (user.role === "admin" && user.canManageUsers);
}
