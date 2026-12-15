import { createHmac, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { prisma } from "@/lib/db/prisma";
import {
  handlePaymentVerified,
  handleRefundOrDispute,
} from "@/server/entitlements";
import { webhookEnv } from "@/server/entitlements/webhook-config";

/**
 * Verified payment webhook endpoint.
 *
 * Security model:
 * - Every request MUST carry an HMAC-SHA256 signature over the raw body,
 *   computed with the PAYMENT_WEBHOOK_SECRET.
 * - Signatures are compared with timingSafeEqual.
 * - Entitlement granting happens transactionally inside the service layer and
 *   is idempotent, so duplicate "payment completed" deliveries are harmless.
 */

export const runtime = "nodejs";

export async function POST(request: Request) {
  const env = webhookEnv();

  const rawBody = await request.text();
  const signatureHeader =
    request.headers.get("x-webhook-signature") ??
    request.headers.get("x-payment-signature") ??
    "";
  const signature = Buffer.from(signatureHeader, "utf8");
  const expected = createHmac("sha256", env.secret)
    .update(rawBody)
    .digest();

  const validSignature =
    signature.length === expected.length &&
    timingSafeEqual(signature, expected);
  if (!validSignature) {
    // Generic response; never confirm secret details.
    return NextResponse.json({ error: "Invalid request" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  const event = body as
    | { type?: string; orderId?: string; paidAt?: string }
    | null;
  if (!event || typeof event !== "object" || typeof event.orderId !== "string") {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  // Handle the event; duplicate deliveries are idempotent by design.
  if (event.type === "payment.completed" || event.type === "order.paid") {
    await handlePaymentVerified(prisma, {
      orderId: event.orderId,
      paidAt: event.paidAt ? new Date(event.paidAt) : undefined,
    });
  } else if (event.type === "payment.refunded") {
    await handleRefundOrDispute(prisma, {
      orderId: event.orderId,
      status: "REFUNDED",
    });
  } else if (event.type === "payment.disputed") {
    await handleRefundOrDispute(prisma, {
      orderId: event.orderId,
      status: "DISPUTED",
    });
  } else {
    // Unknown event types: acknowledged but ignored.
    return NextResponse.json({ received: true, handled: false });
  }

  return NextResponse.json({ received: true, handled: true });
}

/** GET is not part of the webhook contract. */
export function GET() {
  return NextResponse.json({ error: "Invalid request" }, { status: 405 });
}
