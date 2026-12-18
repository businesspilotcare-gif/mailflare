import { isNodeRuntime } from "@/lib/runtime";
import type { SetupRequirementCheck } from "./types";
import { isOutboundMailConfigured } from "@/lib/email/outbound-config";

export function getSetupRequirementChecks(env: CloudflareEnv): SetupRequirementCheck[] {
	return [
		{
			key: "Database",
			configured: !!env.DB,
			message: isNodeRuntime(env)
				? "DATA_DIR must be writable; the SQLite database is created there on start."
				: "Database binding is required.",
		},
		{
			key: "Outbound mail",
			configured: isOutboundMailConfigured(env),
			message: isNodeRuntime(env)
				? "Set SMTP_URL (e.g. smtp://postfix:587). Receiving works without it."
				: "The send_email binding (EMAIL) is required in wrangler.jsonc.",
		},
		{
			key: "Domain DNS",
			configured: true,
			message: "Add MX, SPF, and DKIM records for each domain by hand, as shown on the domain page.",
		},
	];
}
