import type { DomainProvisioningResult } from "@/lib/domains/types";
import { provisionCloudflareEmail } from "@/lib/domains/cloudflare-provisioning";

/**
 * Zone id recorded for domains the app does not manage on Cloudflare.
 * Every Cloudflare call that receives it is a no-op, and the DNS page shows
 * records to set by hand (MX/SPF/DMARC for SMTP / Coolify installs).
 */
export const MANUAL_ZONE_ID = "manual";

export function isManualZone(zoneId: string | null | undefined): boolean {
	return zoneId === MANUAL_ZONE_ID;
}

/**
 * Catch-all Worker binding is never used — provisioning is always manual.
 * Kept for call sites that still reference the helper.
 */
export function shouldBindEmailCatchAllToWorker(
	_env?: Pick<CloudflareEnv, "MAILFLARE_RUNTIME">,
): boolean {
	return false;
}

/**
 * Record a domain. On Workers, a domain whose zone is in this deployment's own
 * Cloudflare account gets Email Routing, the catch-all to the Worker, Email
 * Sending and DMARC set up automatically, and needs no ownership proof (the
 * account already proves it). Any other domain stays manual: the operator
 * publishes the records from the DNS checklist.
 */
export async function provisionDomainOnCloudflare(
	env: CloudflareEnv,
	hostname: string,
	options?: { enableRouting?: boolean; enableSending?: boolean; replaceMxRecords?: boolean },
): Promise<DomainProvisioningResult> {
	const normalized = hostname.toLowerCase().trim();
	const automatic = await provisionCloudflareEmail(env, normalized);
	if (automatic.status === "configured") {
		return {
			hostname: normalized,
			zone: { id: automatic.zoneId, name: normalized },
			routingEnabled: true,
			sendingRequested: true,
			sendingEnabled: automatic.sendingEnabled,
			sendingSubdomainTag: null,
			routingStatus: "cloudflare",
			changes: {
				zoneId: automatic.zoneId,
				enabledEmailRouting: true,
				createdSendingSubdomainTag: null,
				previousCatchAll: null,
				createdAddressRules: [],
				deletedMxRecords: [],
			},
			automation: { status: "configured" },
			cloudflareChanges: automatic.changes,
		};
	}
	return {
		hostname: normalized,
		zone: { id: MANUAL_ZONE_ID, name: normalized },
		// Mail arrives whenever MX points at this server, so the domain is live at once.
		routingEnabled: options?.enableRouting ?? true,
		sendingRequested: options?.enableSending ?? true,
		sendingEnabled: false,
		sendingSubdomainTag: null,
		routingStatus: "manual",
		changes: {
			zoneId: MANUAL_ZONE_ID,
			enabledEmailRouting: false,
			createdSendingSubdomainTag: null,
			previousCatchAll: null,
			createdAddressRules: [],
			deletedMxRecords: [],
		},
		...(automatic.reason ? { automation: { status: "manual" as const, reason: automatic.reason } } : {}),
		// A setup that failed half way still records what it changed, so delete can undo it.
		...(automatic.changes ? { cloudflareChanges: automatic.changes } : {}),
	};
}
