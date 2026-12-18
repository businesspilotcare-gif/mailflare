/**
 * DKIM selector Cloudflare Email Sending publishes for a domain
 * (`cf-bounce._domainkey.<domain>`) when sending is enabled for it. On Workers
 * that is where outbound mail is signed, so the DNS audit checks that name.
 */
export const CLOUDFLARE_DKIM_SELECTOR = "cf-bounce";
