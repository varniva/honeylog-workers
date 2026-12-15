import { NextResponse } from "next/server";

import { assertUser, UnauthorizedError } from "@/lib/authorization";
import { prisma } from "@/lib/db/prisma";
import {
  authorizeDownload,
  DownloadUnavailableError,
} from "@/server/entitlements";
import { s3Env } from "@/server/entitlements/webhook-config";

/**
 * Download endpoint: /api/downloads/<entitlementId>
 *
 * Verifies, in order: active session, per-user rate limit, entitlement
 * ownership, order state (PAID), and asset availability. On success returns a
 * 60-second presigned S3 URL as JSON (or a 302 redirect with ?redirect=1).
 *
 * All authorization failures return the same generic message and 404 so
 * callers cannot distinguish "someone else's file" from "does not exist".
 * Every attempt is audited via DownloadEvent.
 */

export const runtime = "nodejs";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ entitlementId: string }> },
) {
  // 1. Active session required.
  let session;
  try {
    session = await assertUser();
  } catch (error) {
    if (error instanceof UnauthorizedError) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    }
    throw error;
  }

  const { entitlementId } = await params;
  const wantsRedirect = new URL(request.url).searchParams.get("redirect") === "1";
  const forwarded = request.headers.get("x-forwarded-for");

  try {
    const download = await authorizeDownload(prisma, {
      userId: session.user.id,
      entitlementId,
      request: {
        ip: forwarded ? forwarded.split(",")[0].trim() : request.headers.get("x-real-ip"),
        userAgent: request.headers.get("user-agent"),
      },
      s3: s3Env(),
    });

    if (wantsRedirect) {
      // Controlled redirect to the short-lived URL.
      return NextResponse.redirect(download.url, 302);
    }
    return NextResponse.json({
      url: download.url,
      expiresInSeconds: download.expiresInSeconds,
    });
  } catch (error) {
    if (error instanceof DownloadUnavailableError) {
      const body = { error: error.message };
      return NextResponse.json(body, { status: error.status });
    }
    throw error;
  }
}
