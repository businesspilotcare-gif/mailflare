import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { hashPassword } from "@/lib/auth/password";
import { createSession, SESSION_COOKIE } from "@/lib/auth/session";
import { newId } from "@/lib/ids";
import { saasSignupSchema } from "@/lib/validators";
import { readJsonBody } from "@/lib/http/request";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { createOrganization, deleteOrganization, isSaasMode } from "@/lib/organizations/service";
import { ensureBookingUsername } from "@/lib/booking/username";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";

export async function POST(request: Request) {
	const env = getEnv();
	if (!isSaasMode(env)) {
		return NextResponse.json({ error: "Public signup is not enabled on this installation" }, { status: 403 });
	}
	// Public and unauthenticated, and each attempt hashes a password and creates an
	// organization: throttle it like a login so it cannot be scripted.
	if (!(await allowLoginAttempt(env, request))) {
		return NextResponse.json(
			{ error: "Too many attempts. Try again shortly." },
			{ status: 429, headers: { "Retry-After": "60" } },
		);
	}

	let body: unknown;
	try {
		body = await readJsonBody(request, 16 * 1024);
	} catch (error) {
		const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
		return NextResponse.json({ error: "Invalid signup request" }, { status });
	}

	const parsed = saasSignupSchema.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}

	const db = getDb(env);
	const email = parsed.data.email.toLowerCase().trim();
	const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
	if (existing) {
		return NextResponse.json({ error: "Email already registered" }, { status: 409 });
	}

	const userId = newId("usr");
	let organizationId: string | null = null;
	try {
		const org = await createOrganization(env, {
			name: parsed.data.organizationName,
			ownerUserId: userId,
		});
		organizationId = org._id;

		await db.insert(users).values({
			id: userId,
			email,
			resetEmail: email,
			passwordHash: hashPassword(parsed.data.password),
			name: parsed.data.name.trim(),
			role: "admin",
			isPrimaryAdmin: true,
			canManageDomains: true,
			canManageUsers: true,
			canManageMailboxes: true,
			organizationId,
		});
		await ensureBookingUsername(env, userId, email);
	} catch (error) {
		try {
			await db.delete(users).where(eq(users.id, userId));
		} catch {
			// user may not have been inserted
		}
		if (organizationId) {
			await deleteOrganization(env, organizationId).catch((cleanupError) =>
				console.error("Could not remove the organization of a failed signup", cleanupError),
			);
		}
		// Log the cause; the response must not carry database or MongoDB error text.
		console.error("Organization signup failed", error);
		return NextResponse.json({ error: "Signup failed. Try again later." }, { status: 500 });
	}

	// The new organization's owner signed up through the admin portal.
	const token = await createSession(env, userId, { scope: "admin" });
	const response = NextResponse.json({
		ok: true,
		token,
		redirect: "/onboarding/domain",
		organizationId,
	});
	response.headers.set("Cache-Control", "no-store");
	response.cookies.set(SESSION_COOKIE, token, {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		path: "/",
		maxAge: 30 * 24 * 60 * 60,
	});
	return response;
}
