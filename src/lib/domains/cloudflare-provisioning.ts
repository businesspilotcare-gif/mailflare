import { isNodeRuntime } from "@/lib/runtime";
import { planCloudflareEmailSetup, zoneLookupCandidates, type CatchAllRule } from "./cloudflare-provisioning-utils";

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
	| { status: "configured"; zoneId: string; sendingEnabled: boolean }
	| { status: "manual"; reason?: string };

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

async function ensureEmailRouting(env: CloudflareEnv, zone: { id: string; name: string }, hostname: string): Promise<void> {
	if (hostname === zone.name) {
		// The zone apex: enabled with an empty body. Cloudflare rejects `name` for the
		// apex ("must be a subdomain of …"); `name` is only for subdomains.
		const settings = await cf<{ enabled?: boolean }>(env, `/zones/${zone.id}/email/routing`).catch(() => null);
		if (settings?.enabled) return;
		await cf(env, `/zones/${zone.id}/email/routing/dns`, { method: "POST" });
		return;
	}
	try {
		await cf(env, `/zones/${zone.id}/email/routing/dns`, { method: "POST", body: { name: hostname } });
	} catch (error) {
		// Re-adding a subdomain whose routing is already on is fine.
		if (!/already/i.test(error instanceof Error ? error.message : "")) throw error;
	}
}

async function ensureCatchAllToWorker(env: CloudflareEnv, zoneId: string, workerName: string): Promise<void> {
	await cf(env, `/zones/${zoneId}/email/routing/rules/catch_all`, {
		method: "PUT",
		body: {
			name: `Route all email to ${workerName}`,
			enabled: true,
			matchers: [{ type: "all" }],
			actions: [{ type: "worker", value: [workerName] }],
		},
	});
}

async function ensureEmailSending(env: CloudflareEnv, zoneId: string, hostname: string): Promise<boolean> {
	const subdomains = await cf<Array<{ name: string; enabled?: boolean }>>(env, `/zones/${zoneId}/email/sending/subdomains`);
	const existing = subdomains.find((item) => item.name.toLowerCase() === hostname);
	if (existing) return existing.enabled !== false;
	const created = await cf<{ enabled?: boolean }>(env, `/zones/${zoneId}/email/sending/subdomains`, { method: "POST", body: { name: hostname } });
	return created.enabled !== false;
}

async function ensureDmarc(env: CloudflareEnv, zoneId: string, hostname: string): Promise<void> {
	const name = `_dmarc.${hostname}`;
	const records = await cf<Array<{ content: string }>>(env, `/zones/${zoneId}/dns_records?type=TXT&name=${encodeURIComponent(name)}`);
	if (records.some((record) => /v=DMARC1/i.test(record.content))) return;
	await cf(env, `/zones/${zoneId}/dns_records`, {
		method: "POST",
		body: { type: "TXT", name, content: "\"v=DMARC1; p=none\"", ttl: 1, comment: "Added by Dispatch" },
	});
}

/**
 * Set up Cloudflare email for `hostname` if its zone is in this account and it
 * is safe to; otherwise report "manual" (with the reason when there is one).
 */
export async function provisionCloudflareEmail(env: CloudflareEnv, hostname: string): Promise<CloudflareProvisionOutcome> {
	if (!canProvisionOnCloudflare(env)) return { status: "manual" };
	const host = hostname.toLowerCase().replace(/\.$/, "");
	try {
		const zone = await findZone(env, host);
		if (!zone) return { status: "manual" }; // Not our domain: the customer publishes records themselves.

		const workerName = emailWorkerName(env);
		const plan = planCloudflareEmailSetup({
			mxHosts: await mxHosts(env, zone.id, host),
			catchAll: await readCatchAll(env, zone.id),
			workerName,
		});
		if (plan.action === "skip") return { status: "manual", reason: plan.reason };

		await ensureEmailRouting(env, zone, host);
		await ensureCatchAllToWorker(env, zone.id, workerName);
		const sendingEnabled = await ensureEmailSending(env, zone.id, host);
		await ensureDmarc(env, zone.id, host);
		return { status: "configured", zoneId: zone.id, sendingEnabled };
	} catch (error) {
		console.error(`Automatic Cloudflare email setup failed for ${host}`, error);
		return {
			status: "manual",
			reason: `Automatic Cloudflare setup did not finish (${error instanceof Error ? error.message : "unknown error"}). Finish the remaining steps by hand.`,
		};
	}
}
