import { isNodeRuntime } from "@/lib/runtime";
import {
	planCloudflareCleanup,
	planCloudflareEmailSetup,
	zoneLookupCandidates,
	type CatchAllRule,
	type CloudflareEmailChanges,
	type StoredCatchAll,
} from "./cloudflare-provisioning-utils";

/**
 * Automatic Cloudflare email setup for domains whose zone is in this
 * deployment's own Cloudflare account (Workers only, with CF_TOKEN set):
 *
 *   1. Email Routing on for the hostname (Cloudflare adds the MX and SPF records)
 *   2. catch-all rule → this Worker, so every address reaches Dispatch
 *   3. Email Sending on for the hostname (Cloudflare adds DKIM and bounce records)
 *   4. a starter DMARC record when the domain has none
 *
 * It is exactly what an admin would click through by hand. It never runs for a
 * domain that receives mail elsewhere today (planCloudflareEmailSetup), and any
 * failure leaves the domain on the manual checklist rather than half-configured
 * silently: the caller falls back to manual and shows the reason.
 */

type CfEnvelope<T> = { success: boolean; errors?: Array<{ code: number; message: string }>; result: T };

export type CloudflareProvisionOutcome =
	| { status: "configured"; zoneId: string; sendingEnabled: boolean; changes: CloudflareEmailChanges }
	| { status: "manual"; reason?: string; changes?: CloudflareEmailChanges };

function cloudflareToken(env: CloudflareEnv): string | null {
	const token = (env as unknown as { CF_TOKEN?: string }).CF_TOKEN?.trim();
	return token || null;
}

export function emailWorkerName(env: CloudflareEnv): string {
	return (env as unknown as { CF_EMAIL_WORKER_NAME?: string }).CF_EMAIL_WORKER_NAME?.trim() || "mailflare";
}

/** Automatic setup is possible: running on Workers with a Cloudflare API token. */
export function canProvisionOnCloudflare(env: CloudflareEnv): boolean {
	return !isNodeRuntime(env) && !!cloudflareToken(env);
}

async function cf<T>(env: CloudflareEnv, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
	const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
		method: init?.method ?? "GET",
		headers: { Authorization: `Bearer ${cloudflareToken(env)}`, "Content-Type": "application/json" },
		body: init?.body === undefined ? undefined : JSON.stringify(init.body),
	});
	const json = (await response.json().catch(() => ({ success: false, errors: [{ code: response.status, message: response.statusText }] }))) as CfEnvelope<T>;
	if (!json.success) {
		const detail = (json.errors ?? []).map((error) => `${error.code} ${error.message}`).join("; ") || `HTTP ${response.status}`;
		throw new Error(`Cloudflare ${init?.method ?? "GET"} ${path.split("?")[0]} failed: ${detail}`);
	}
	return json.result;
}

async function findZone(env: CloudflareEnv, hostname: string): Promise<{ id: string; name: string } | null> {
	for (const candidate of zoneLookupCandidates(hostname)) {
		const zones = await cf<Array<{ id: string; name: string; status: string }>>(env, `/zones?name=${encodeURIComponent(candidate)}`);
		const zone = zones.find((item) => item.name === candidate && item.status === "active");
		if (zone) return zone;
	}
	return null;
}

async function mxHosts(env: CloudflareEnv, zoneId: string, hostname: string): Promise<string[]> {
	const records = await cf<Array<{ name: string; content: string }>>(env, `/zones/${zoneId}/dns_records?type=MX&name=${encodeURIComponent(hostname)}&per_page=100`);
	return records.filter((record) => record.name.toLowerCase() === hostname).map((record) => record.content);
}

async function readCatchAll(env: CloudflareEnv, zoneId: string): Promise<CatchAllRule> {
	try {
		return await cf<NonNullable<CatchAllRule>>(env, `/zones/${zoneId}/email/routing/rules/catch_all`);
	} catch {
		return null; // Email Routing never set up on the zone: nothing to preserve.
	}
}

/** Turn Email Routing on for the hostname. Returns whether we turned it on (false: it already was). */
async function ensureEmailRouting(env: CloudflareEnv, zone: { id: string; name: string }, hostname: string): Promise<boolean> {
	if (hostname === zone.name) {
		// The zone apex: enabled with an empty body. Cloudflare rejects `name` for the
		// apex ("must be a subdomain of …"); `name` is only for subdomains.
		const settings = await cf<{ enabled?: boolean }>(env, `/zones/${zone.id}/email/routing`).catch(() => null);
		if (settings?.enabled) return false;
		await cf(env, `/zones/${zone.id}/email/routing/dns`, { method: "POST" });
		return true;
	}
	try {
		await cf(env, `/zones/${zone.id}/email/routing/dns`, { method: "POST", body: { name: hostname } });
		return true;
	} catch (error) {
		// Re-adding a subdomain whose routing is already on is fine; it was not ours to undo.
		if (/already/i.test(error instanceof Error ? error.message : "")) return false;
		throw error;
	}
}

const catchAllPath = (zoneId: string) => `/zones/${zoneId}/email/routing/rules/catch_all`;

async function ensureCatchAllToWorker(env: CloudflareEnv, zoneId: string, workerName: string): Promise<void> {
	await cf(env, catchAllPath(zoneId), {
		method: "PUT",
		body: {
			name: `Route all email to ${workerName}`,
			enabled: true,
			matchers: [{ type: "all" }],
			actions: [{ type: "worker", value: [workerName] }],
		},
	});
}

/** Email Sending for the hostname. Returns whether it is enabled and the id of the entry we created, if any. */
async function ensureEmailSending(env: CloudflareEnv, zoneId: string, hostname: string): Promise<{ enabled: boolean; createdTag: string | null }> {
	const subdomains = await cf<Array<{ name: string; enabled?: boolean }>>(env, `/zones/${zoneId}/email/sending/subdomains`);
	const existing = subdomains.find((item) => item.name.toLowerCase() === hostname);
	if (existing) return { enabled: existing.enabled !== false, createdTag: null };
	const created = await cf<{ enabled?: boolean; id?: string; tag?: string }>(env, `/zones/${zoneId}/email/sending/subdomains`, { method: "POST", body: { name: hostname } });
	return { enabled: created.enabled !== false, createdTag: created.id ?? created.tag ?? null };
}

const DMARC_CONTENT = "\"v=DMARC1; p=none\"";

/** A starter DMARC record when the hostname has none. Returns the record we created, if any. */
async function ensureDmarc(env: CloudflareEnv, zoneId: string, hostname: string): Promise<{ id: string; content: string } | null> {
	const name = `_dmarc.${hostname}`;
	const records = await cf<Array<{ content: string }>>(env, `/zones/${zoneId}/dns_records?type=TXT&name=${encodeURIComponent(name)}`);
	if (records.some((record) => /v=DMARC1/i.test(record.content))) return null;
	const created = await cf<{ id: string; content: string }>(env, `/zones/${zoneId}/dns_records`, {
		method: "POST",
		body: { type: "TXT", name, content: DMARC_CONTENT, ttl: 1, comment: "Added by Dispatch" },
	});
	return { id: created.id, content: created.content ?? DMARC_CONTENT };
}

/**
 * Set up Cloudflare email for `hostname` if its zone is in this account and it
 * is safe to; otherwise report "manual" (with the reason when there is one).
 * Every change made is recorded in `changes`, also when a later step fails, so
 * deleting the domain can reverse exactly what was done.
 */
export async function provisionCloudflareEmail(env: CloudflareEnv, hostname: string): Promise<CloudflareProvisionOutcome> {
	if (!canProvisionOnCloudflare(env)) return { status: "manual" };
	const host = hostname.toLowerCase().replace(/\.$/, "");
	let changes: CloudflareEmailChanges | null = null;
	try {
		const zone = await findZone(env, host);
		if (!zone) return { status: "manual" }; // Not our domain: the customer publishes records themselves.

		const workerName = emailWorkerName(env);
		const currentCatchAll = await readCatchAll(env, zone.id);
		const plan = planCloudflareEmailSetup({ mxHosts: await mxHosts(env, zone.id, host), catchAll: currentCatchAll, workerName });
		if (plan.action === "skip") return { status: "manual", reason: plan.reason };

		changes = {
			zoneId: zone.id,
			zoneName: zone.name,
			hostname: host,
			isApex: host === zone.name,
			enabledRouting: false,
			setCatchAll: false,
			previousCatchAll: toStoredCatchAll(currentCatchAll),
			createdSendingTag: null,
			createdDmarc: null,
		};
		changes.enabledRouting = await ensureEmailRouting(env, zone, host);
		const alreadyOurs = currentCatchAll?.enabled && (currentCatchAll.actions ?? []).every((action) => action.type === "worker" && (action.value ?? []).includes(workerName));
		await ensureCatchAllToWorker(env, zone.id, workerName);
		changes.setCatchAll = !alreadyOurs;
		const sending = await ensureEmailSending(env, zone.id, host);
		changes.createdSendingTag = sending.createdTag;
		changes.createdDmarc = await ensureDmarc(env, zone.id, host);
		return { status: "configured", zoneId: zone.id, sendingEnabled: sending.enabled, changes };
	} catch (error) {
		console.error(`Automatic Cloudflare email setup failed for ${host}: ${error instanceof Error ? error.message : String(error)}`);
		return {
			status: "manual",
			reason: `Automatic Cloudflare setup did not finish (${error instanceof Error ? error.message : "unknown error"}). Finish the remaining steps by hand.`,
			changes: changes ?? undefined,
		};
	}
}

function toStoredCatchAll(rule: CatchAllRule): StoredCatchAll | null {
	if (!rule) return null;
	const stored = rule as CatchAllRule & { matchers?: StoredCatchAll["matchers"]; name?: string };
	return {
		enabled: !!stored.enabled,
		actions: (stored.actions ?? []).map((action) => ({ type: action.type ?? "drop", ...(action.value ? { value: action.value } : {}) })),
		matchers: stored.matchers?.length ? stored.matchers : [{ type: "all" }],
		...(stored.name ? { name: stored.name } : {}),
	};
}

/**
 * Reverse what automatic setup changed for a domain being deleted, and only
 * that (planCloudflareCleanup decides what is still safe to undo). Failures are
 * reported, not thrown: the domain is removed from Dispatch either way.
 */
export async function cleanupCloudflareEmail(
	env: CloudflareEnv,
	changes: CloudflareEmailChanges,
	options: { otherDispatchDomainsInZone: number },
): Promise<{ undone: string[]; failed: string[] }> {
	const undone: string[] = [];
	const failed: string[] = [];
	if (!canProvisionOnCloudflare(env)) return { undone, failed: ["Cloudflare API token is not configured"] };

	const zoneId = changes.zoneId;
	const currentCatchAll = await readCatchAll(env, zoneId);
	const rules = await cf<Array<{ enabled?: boolean; matchers?: Array<{ type?: string }> }>>(env, `/zones/${zoneId}/email/routing/rules?per_page=50`).catch(() => []);
	const otherEnabledRules = rules.filter((rule) => rule.enabled && !(rule.matchers ?? []).some((matcher) => matcher.type === "all")).length;
	const currentDmarcContent = changes.createdDmarc
		? await cf<{ content: string }>(env, `/zones/${zoneId}/dns_records/${changes.createdDmarc.id}`).then((record) => record.content).catch(() => null)
		: null;

	const steps = planCloudflareCleanup({
		changes,
		workerName: emailWorkerName(env),
		currentCatchAll,
		otherEnabledRules,
		otherDispatchDomainsInZone: options.otherDispatchDomainsInZone,
		currentDmarcContent,
	});
	for (const step of steps) {
		try {
			if (step.kind === "restore-catch-all") {
				await cf(env, catchAllPath(zoneId), { method: "PUT", body: step.rule });
				undone.push("catch-all restored");
			} else if (step.kind === "delete-sending") {
				await cf(env, `/zones/${zoneId}/email/sending/subdomains/${step.tag}`, { method: "DELETE" });
				undone.push("Email Sending removed");
			} else if (step.kind === "disable-routing") {
				await cf(env, `/zones/${zoneId}/email/routing/dns`, step.isApex ? { method: "DELETE" } : { method: "DELETE", body: { name: step.hostname } });
				undone.push("Email Routing turned off");
			} else if (step.kind === "delete-dmarc") {
				await cf(env, `/zones/${zoneId}/dns_records/${step.recordId}`, { method: "DELETE" });
				undone.push("DMARC record removed");
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`Cloudflare cleanup step ${step.kind} failed for ${changes.hostname}: ${message}`);
			failed.push(`${step.kind}: ${message}`);
		}
	}
	return { undone, failed };
}
