import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-cf-provisioning-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({ entryPoints: [join(root, "src/lib/domains/cloudflare-provisioning-utils.ts")], outfile: join(directory, "p.mjs"), bundle: true, format: "esm", platform: "node", logLevel: "silent" });
const { planCloudflareEmailSetup, zoneLookupCandidates } = await import(pathToFileURL(join(directory, "p.mjs")).href);

const worker = "mailflare";

test("a domain with no mail set up is configured automatically", () => {
	assert.deepEqual(planCloudflareEmailSetup({ mxHosts: [], catchAll: null, workerName: worker }), { action: "configure" });
	// Cloudflare's own default catch-all is a disabled drop.
	assert.equal(planCloudflareEmailSetup({ mxHosts: [], catchAll: { enabled: false, actions: [{ type: "drop" }] }, workerName: worker }).action, "configure");
	assert.equal(planCloudflareEmailSetup({ mxHosts: [], catchAll: { enabled: true, actions: [{ type: "drop" }] }, workerName: worker }).action, "configure");
});

test("a domain already routed to this Worker is (re)configured", () => {
	const plan = planCloudflareEmailSetup({
		mxHosts: ["route1.mx.cloudflare.net", "route2.mx.cloudflare.net."],
		catchAll: { enabled: true, actions: [{ type: "worker", value: ["mailflare"] }] },
		workerName: worker,
	});
	assert.equal(plan.action, "configure");
});

test("a domain using another mail provider is never touched", () => {
	for (const host of ["aspmx.l.google.com", "mx.zoho.com", "example-com.mail.protection.outlook.com", "mx1.hostinger.com"]) {
		const plan = planCloudflareEmailSetup({ mxHosts: [host], catchAll: null, workerName: worker });
		assert.equal(plan.action, "skip", host);
		assert.match(plan.reason, /already receives mail/);
	}
	// Mixed: Cloudflare plus a foreign MX still counts as in use elsewhere.
	assert.equal(planCloudflareEmailSetup({ mxHosts: ["route1.mx.cloudflare.net", "aspmx.l.google.com"], catchAll: null, workerName: worker }).action, "skip");
});

test("Email Routing that already delivers elsewhere is never overwritten", () => {
	const forward = planCloudflareEmailSetup({ mxHosts: ["route1.mx.cloudflare.net"], catchAll: { enabled: true, actions: [{ type: "forward", value: ["owner@gmail.com"] }] }, workerName: worker });
	assert.equal(forward.action, "skip");
	const otherWorker = planCloudflareEmailSetup({ mxHosts: [], catchAll: { enabled: true, actions: [{ type: "worker", value: ["some-other-worker"] }] }, workerName: worker });
	assert.equal(otherWorker.action, "skip");
	// A disabled catch-all delivers nothing, so it may be replaced.
	assert.equal(planCloudflareEmailSetup({ mxHosts: [], catchAll: { enabled: false, actions: [{ type: "forward", value: ["x@y.com"] }] }, workerName: worker }).action, "configure");
});

test("zone lookup walks from the hostname up to the registrable domain", () => {
	assert.deepEqual(zoneLookupCandidates("mail.Example.co.uk."), ["mail.example.co.uk", "example.co.uk", "co.uk"]);
	assert.deepEqual(zoneLookupCandidates("familyneeds.ca"), ["familyneeds.ca"]);
});
