import { isNodeRuntime } from "@/lib/runtime";

/**
 * Whether this deployment can send mail. On Node that is the SMTP mailer
 * (configured when SMTP_URL is set); on Workers it is the Cloudflare
 * `send_email` binding, which has no `configured` flag of its own. Checking
 * only `configured` made every Workers install look unable to send: setup
 * refused to run and no domain was ever marked sending-enabled.
 */
export function isOutboundMailConfigured(env: CloudflareEnv): boolean {
	const mailer = env.EMAIL as unknown as { configured?: boolean; send?: unknown } | undefined;
	if (isNodeRuntime(env)) return mailer?.configured === true;
	return typeof mailer?.send === "function";
}
