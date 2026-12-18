/**
 * Whether the app may set up Cloudflare Email Routing and Sending for a domain
 * on its own. It only ever does what an admin would do by hand, and only when
 * that cannot break mail the domain already receives somewhere else.
 */
export type CloudflareEmailPlan =
	| { action: "configure" }
	| { action: "skip"; reason: string };

export type CatchAllRule = {
	enabled?: boolean;
	actions?: Array<{ type?: string; value?: string[] }>;
} | null;

const CLOUDFLARE_ROUTING_MX = /(^|\.)mx\.cloudflare\.net\.?$/i;

export function planCloudflareEmailSetup(input: {
	/** MX hosts published for the hostname today. */
	mxHosts: string[];
	/** The zone's current catch-all rule, if Email Routing has one. */
	catchAll: CatchAllRule;
	/** This deployment's Worker, the catch-all target. */
	workerName: string;
}): CloudflareEmailPlan {
	const foreignMx = input.mxHosts.filter((host) => !CLOUDFLARE_ROUTING_MX.test(host.trim()));
	if (foreignMx.length) {
		return {
			action: "skip",
			reason: `This domain already receives mail through ${foreignMx[0]}. Turning on Cloudflare Email Routing would replace those MX records, so set it up by hand when you are ready to move its mail.`,
		};
	}

	const catchAll = input.catchAll;
	if (catchAll?.enabled) {
		const actions = catchAll.actions ?? [];
		const pointsHere = actions.length > 0 && actions.every((action) => action.type === "worker" && (action.value ?? []).includes(input.workerName));
		const harmless = actions.every((action) => action.type === "drop");
		if (!pointsHere && !harmless) {
			return {
				action: "skip",
				reason: "Cloudflare Email Routing for this domain already delivers mail somewhere else (its catch-all rule). Change that rule by hand if this domain should move to Dispatch.",
			};
		}
	}
	return { action: "configure" };
}

/** The zone that holds `hostname`: the hostname itself, then each parent down to the registrable domain. */
export function zoneLookupCandidates(hostname: string): string[] {
	const labels = hostname.toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
	const candidates: string[] = [];
	for (let index = 0; index <= labels.length - 2; index += 1) candidates.push(labels.slice(index).join("."));
	return candidates;
}

/** A catch-all rule as Cloudflare stores it, enough to write it back. */
export type StoredCatchAll = {
	enabled: boolean;
	actions: Array<{ type: string; value?: string[] }>;
	matchers: Array<{ type: string; field?: string; value?: string }>;
	name?: string;
};

/**
 * What automatic setup changed for one domain (domains.cloudflare_changes), so
 * deleting the domain reverses exactly that. Anything already in place before
 * is not recorded and therefore never removed.
 */
export type CloudflareEmailChanges = {
	zoneId: string;
	/** The zone's name (its apex); other Dispatch domains under it share zone-wide settings. */
	zoneName?: string;
	hostname: string;
	/** The hostname is the zone apex (routing for subdomains is per-hostname). */
	isApex: boolean;
	/** Email Routing was off and we turned it on. */
	enabledRouting: boolean;
	/** We pointed the catch-all at the Worker; previousCatchAll is what it was. */
	setCatchAll: boolean;
	previousCatchAll: StoredCatchAll | null;
	/** Email Sending entry we created (its tag), or null when it already existed. */
	createdSendingTag: string | null;
	/** DMARC TXT record we created (its id and content), or null when one existed. */
	createdDmarc: { id: string; content: string } | null;
};

export type CloudflareCleanupStep =
	| { kind: "restore-catch-all"; rule: StoredCatchAll }
	| { kind: "delete-sending"; tag: string }
	| { kind: "disable-routing"; hostname: string; isApex: boolean }
	| { kind: "delete-dmarc"; recordId: string };

/** Cloudflare's own default for a zone that never had a catch-all: a disabled drop. */
const DEFAULT_CATCH_ALL: StoredCatchAll = { enabled: false, actions: [{ type: "drop" }], matchers: [{ type: "all" }] };

function catchAllPointsOnlyTo(rule: CatchAllRule, workerName: string): boolean {
	const actions = rule?.actions ?? [];
	return !!rule?.enabled && actions.length > 0 && actions.every((action) => action.type === "worker" && (action.value ?? []).includes(workerName));
}

/**
 * The reversal steps that are safe right now. Zone-wide settings (catch-all,
 * apex routing) are only touched when no other Dispatch domain shares the zone,
 * nobody repointed the catch-all since, and no other routing rule relies on
 * Email Routing staying on. A DMARC record is only deleted while unchanged.
 */
export function planCloudflareCleanup(input: {
	changes: CloudflareEmailChanges;
	workerName: string;
	currentCatchAll: CatchAllRule;
	/** Enabled routing rules on the zone other than the catch-all. */
	otherEnabledRules: number;
	/** Other Dispatch domains whose email lives in the same zone. */
	otherDispatchDomainsInZone: number;
	/** Current content of the DMARC record we created, or null if it is gone. */
	currentDmarcContent: string | null;
}): CloudflareCleanupStep[] {
	const { changes } = input;
	const steps: CloudflareCleanupStep[] = [];
	const zoneShared = input.otherDispatchDomainsInZone > 0;
	const catchAllStillOurs = catchAllPointsOnlyTo(input.currentCatchAll, input.workerName);

	if (changes.setCatchAll && !zoneShared && catchAllStillOurs) {
		steps.push({ kind: "restore-catch-all", rule: changes.previousCatchAll ?? DEFAULT_CATCH_ALL });
	}
	if (changes.createdSendingTag) {
		steps.push({ kind: "delete-sending", tag: changes.createdSendingTag });
	}
	const routingUnused = input.otherEnabledRules === 0 && (catchAllStillOurs || !input.currentCatchAll?.enabled);
	if (changes.enabledRouting && routingUnused && (!changes.isApex || !zoneShared)) {
		steps.push({ kind: "disable-routing", hostname: changes.hostname, isApex: changes.isApex });
	}
	if (changes.createdDmarc && input.currentDmarcContent === changes.createdDmarc.content) {
		steps.push({ kind: "delete-dmarc", recordId: changes.createdDmarc.id });
	}
	return steps;
}

/**
 * Combine a new setup run with what an earlier run recorded for the same domain.
 * Re-adding a domain finds everything already in place and records nothing new;
 * without merging, that would forget the changes the first run made. The first
 * recorded "before" catch-all is kept: it is what the zone had before Dispatch.
 */
export function mergeCloudflareChanges(
	previous: CloudflareEmailChanges | null,
	next: CloudflareEmailChanges | null,
): CloudflareEmailChanges | null {
	if (!previous || (next && previous.zoneId !== next.zoneId)) return next ?? previous;
	if (!next) return previous;
	return {
		...next,
		enabledRouting: previous.enabledRouting || next.enabledRouting,
		setCatchAll: previous.setCatchAll || next.setCatchAll,
		previousCatchAll: previous.setCatchAll ? previous.previousCatchAll : next.previousCatchAll,
		createdSendingTag: previous.createdSendingTag ?? next.createdSendingTag,
		createdDmarc: previous.createdDmarc ?? next.createdDmarc,
	};
}

/** Read domains.cloudflare_changes; anything unreadable counts as "nothing recorded". */
export function parseCloudflareChanges(raw: string | null | undefined): CloudflareEmailChanges | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as Partial<CloudflareEmailChanges>;
		return typeof value.zoneId === "string" && typeof value.hostname === "string" ? (value as CloudflareEmailChanges) : null;
	} catch {
		return null;
	}
}
