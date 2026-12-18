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
