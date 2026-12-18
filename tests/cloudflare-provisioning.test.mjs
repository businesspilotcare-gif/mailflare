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
const { planCloudflareEmailSetup, zoneLookupCandidates, planCloudflareCleanup, mergeCloudflareChanges, parseCloudflareChanges } = await import(pathToFileURL(join(directory, "p.mjs")).href);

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

const ours = { enabled: true, actions: [{ type: "worker", value: ["mailflare"] }], matchers: [{ type: "all" }] };
const changes = (overrides = {}) => ({
	zoneId: "z1",
	hostname: "familyneeds.ca",
	isApex: true,
	enabledRouting: true,
	setCatchAll: true,
	previousCatchAll: null,
	createdSendingTag: "tag1",
	createdDmarc: { id: "rec1", content: "\"v=DMARC1; p=none\"" },
	...overrides,
});
const cleanup = (overrides = {}) => planCloudflareCleanup({
	changes: changes(),
	workerName: worker,
	currentCatchAll: ours,
	otherEnabledRules: 0,
	otherDispatchDomainsInZone: 0,
	currentDmarcContent: "\"v=DMARC1; p=none\"",
	...overrides,
});
const kinds = (steps) => steps.map((step) => step.kind);

test("deleting a domain we set up reverses everything we added", () => {
	const steps = cleanup();
	assert.deepEqual(kinds(steps), ["restore-catch-all", "delete-sending", "disable-routing", "delete-dmarc"]);
	// No catch-all before: back to Cloudflare's default disabled drop, not an empty rule.
	assert.deepEqual(steps[0].rule, { enabled: false, actions: [{ type: "drop" }], matchers: [{ type: "all" }] });
	const previous = { enabled: true, actions: [{ type: "drop" }], matchers: [{ type: "all" }], name: "Old" };
	assert.deepEqual(cleanup({ changes: changes({ previousCatchAll: previous }) })[0].rule, previous);
});

test("nothing we did not add is ever removed", () => {
	const untouched = changes({ enabledRouting: false, setCatchAll: false, createdSendingTag: null, createdDmarc: null });
	assert.deepEqual(cleanup({ changes: untouched }), []);
});

test("a catch-all someone repointed since is left alone, and so is routing", () => {
	const steps = cleanup({ currentCatchAll: { enabled: true, actions: [{ type: "forward", value: ["boss@gmail.com"] }] } });
	assert.deepEqual(kinds(steps), ["delete-sending", "delete-dmarc"]);
});

test("routing stays on while other routing rules depend on it", () => {
	assert.deepEqual(kinds(cleanup({ otherEnabledRules: 2 })), ["restore-catch-all", "delete-sending", "delete-dmarc"]);
});

test("zone-wide settings stay while another Dispatch domain shares the zone", () => {
	assert.deepEqual(kinds(cleanup({ otherDispatchDomainsInZone: 1 })), ["delete-sending", "delete-dmarc"]);
	// A subdomain's own routing is per-hostname, so it can still be switched off.
	const sub = changes({ hostname: "mail.familyneeds.ca", isApex: false });
	assert.deepEqual(kinds(cleanup({ changes: sub, otherDispatchDomainsInZone: 1 })), ["delete-sending", "disable-routing", "delete-dmarc"]);
});

test("a DMARC record edited or deleted since is not touched", () => {
	assert.ok(!kinds(cleanup({ currentDmarcContent: "\"v=DMARC1; p=reject\"" })).includes("delete-dmarc"));
	assert.ok(!kinds(cleanup({ currentDmarcContent: null })).includes("delete-dmarc"));
});

test("re-adding a domain never forgets what the first setup changed", () => {
	const first = changes({ previousCatchAll: { enabled: false, actions: [{ type: "drop" }], matchers: [{ type: "all" }] } });
	const rerun = changes({ enabledRouting: false, setCatchAll: false, previousCatchAll: { enabled: true, actions: [{ type: "worker", value: ["mailflare"] }], matchers: [{ type: "all" }] }, createdSendingTag: null, createdDmarc: null });
	const merged = mergeCloudflareChanges(first, rerun);
	assert.equal(merged.enabledRouting, true);
	assert.equal(merged.setCatchAll, true);
	assert.deepEqual(merged.previousCatchAll, first.previousCatchAll, "keeps the catch-all from before Dispatch");
	assert.equal(merged.createdSendingTag, "tag1");
	assert.deepEqual(merged.createdDmarc, first.createdDmarc);
	assert.deepEqual(mergeCloudflareChanges(null, first), first);
	assert.deepEqual(mergeCloudflareChanges(first, null), first);
});

test("stored changes parse safely", () => {
	assert.deepEqual(parseCloudflareChanges(JSON.stringify(changes())), changes());
	assert.equal(parseCloudflareChanges(null), null);
	assert.equal(parseCloudflareChanges("not json"), null);
	assert.equal(parseCloudflareChanges("{}"), null);
});
