import type { Prisma, PrismaClient } from "@prisma/client";

import { checkRateLimit } from "./rate-limit";
import { presignS3GetUrl } from "./storage";

/**
 * Entitlement service.
 *
 * See POLICY.md for the documented grant/revoke/download rules:
 * - Entitlements are granted transactionally when a payment is verified.
 * - Exactly one entitlement per eligible order item (unique constraint makes
 *   duplicate webhook deliveries harmless).
 * - Refunds/disputes revoke entitlements (blocks future downloads only).
 * - Download URLs are issued only after session, ownership, order-state, and
 *   asset-availability checks, and are short-lived and audited.
 */

export { presignS3GetUrl };

/** Generic denial error — never reveals which check failed. */
export class DownloadUnavailableError extends Error {
  readonly status: 404 | 429;

  constructor(message = "Download unavailable", status: 404 | 429 = 404) {
    super(message);
    this.name = "DownloadUnavailableError";
    this.status = status;
  }
}

type Tx = Prisma.TransactionClient;

/**
 * Grant entitlements for an order that has just been verified as PAID.
 *
 * MUST be called inside the same transaction that transitions the order to
 * PAID. Idempotent: the unique index on Entitlement.orderItemId means a
 * duplicate webhook delivery creates nothing new.
 */
export async function grantEntitlementsForPaidOrder(tx: Tx, orderId: string) {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: { orderItems: true },
  });
  if (!order) return { granted: 0 };

  // Only paid orders ever grant entitlements.
  if (order.status !== "PAID") return { granted: 0 };

  let granted = 0;
  for (const item of order.orderItems) {
    if (!item.eligible) continue;

    // createMany with skipDuplicates keeps replays harmless even under
    // concurrent webhook deliveries.
    const result = await tx.entitlement.createMany({
      data: {
        userId: order.buyerId,
        orderItemId: item.id,
        assetId: item.assetId,
        status: "ACTIVE",
      },
      skipDuplicates: true,
    });
    granted += result.count;
  }
  return { granted };
}

/**
 * Verified payment webhook handler: transition the order to PAID and grant
 * entitlements in a single transaction. Repeated completions are no-ops.
 */
export async function handlePaymentVerified(
  db: PrismaClient,
  input: { orderId: string; paidAt?: Date },
) {
  return db.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: input.orderId } });

    // Unknown order, or already processed — harmless no-op.
    if (!order || order.status === "PAID") {
      return { order, granted: 0 };
    }

    // Refunded/disputed orders must never re-grant entitlements from a
    // replayed "payment completed" event.
    if (order.status === "REFUNDED" || order.status === "DISPUTED") {
      return { order, granted: 0 };
    }

    const paid = await tx.order.update({
      where: { id: input.orderId },
      data: { status: "PAID", paidAt: input.paidAt ?? new Date() },
    });
    const { granted } = await grantEntitlementsForPaidOrder(tx, input.orderId);
    return { order: paid, granted };
  });
}

/**
 * Refund / dispute webhook handler: revoke every entitlement on the order,
 * transactionally. Idempotent (revoking a revoked entitlement is a no-op).
 * Revocation blocks future downloads only; audit history is preserved.
 */
export async function handleRefundOrDispute(
  db: PrismaClient,
  input: { orderId: string; status: "REFUNDED" | "DISPUTED" },
) {
  return db.$transaction(async (tx) => {
    const order = await tx.order.update({
      where: { id: input.orderId },
      data: { status: input.status },
    });
    const revoked = await tx.entitlement.updateMany({
      where: { orderItem: { orderId: input.orderId }, status: "ACTIVE" },
      data: { status: "REVOKED", revokedAt: new Date() },
    });
    return { order, revoked: revoked.count };
  });
}

export interface LibraryItem {
  entitlementId: string;
  assetTitle: string;
  fileName: string;
  purchasedAt: Date;
  orderStatus: string;
  downloadAvailable: boolean;
  /** Human-readable reason the download is unavailable, safe to show. */
  unavailableReason?: "REVOKED" | "UNAVAILABLE";
}

/**
 * Buyer purchase library: every entitlement owned by the user, including
 * revoked ones (shown as unavailable). Never exposes S3 keys.
 */
export async function listPurchaseLibrary(
  db: PrismaClient,
  userId: string,
): Promise<LibraryItem[]> {
  const entitlements = await db.entitlement.findMany({
    where: { userId },
    include: {
      asset: true,
      orderItem: { include: { order: true } },
    },
    orderBy: { grantedAt: "desc" },
  });

  return entitlements.map((entitlement) => {
    const item: LibraryItem = {
      entitlementId: entitlement.id,
      assetTitle: entitlement.asset.title,
      fileName: entitlement.asset.fileName,
      purchasedAt: entitlement.grantedAt,
      orderStatus: entitlement.orderItem.order.status,
      downloadAvailable:
        entitlement.status === "ACTIVE" &&
        entitlement.orderItem.order.status === "PAID" &&
        entitlement.asset.available,
    };
    if (entitlement.status === "REVOKED") {
      item.unavailableReason = "REVOKED";
    } else if (!entitlement.asset.available) {
      item.unavailableReason = "UNAVAILABLE";
    }
    return item;
  });
}

export interface S3Config {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface AuthorizeDownloadInput {
  userId: string;
  entitlementId: string;
  request?: { ip?: string | null; userAgent?: string | null };
  s3: S3Config;
  /** URL TTL override for tests. */
  urlExpiresInSeconds?: number;
  /** Rate limit overrides for tests. */
  rateLimit?: { windowMs?: number; maxHits?: number };
}

export interface AuthorizedDownload {
  url: string;
  expiresInSeconds: number;
}

/**
 * Full download authorization pipeline:
 * session ownership -> rate limit -> entitlement/order/asset checks ->
 * presign + audit. Every attempt (allowed or denied) is audited.
 *
 * All authorization failures surface as the same generic
 * DownloadUnavailableError so callers cannot probe other buyers' files.
 */
export async function authorizeDownload(
  db: PrismaClient,
  input: AuthorizeDownloadInput,
): Promise<AuthorizedDownload> {
  // Rate limit first so abusers cannot probe entitlement ids at all.
  const limit = checkRateLimit(`download:${input.userId}`, input.rateLimit);
  if (!limit.allowed) {
    await audit(db, {
      entitlementId: input.entitlementId,
      userId: input.userId,
      allowed: false,
      reason: "RATE_LIMITED",
      request: input.request,
    });
    throw new DownloadUnavailableError("Too many requests", 429);
  }

  // Ownership check: only the buyer's own entitlement is ever visible.
  const entitlement = await db.entitlement.findUnique({
    where: { id: input.entitlementId },
    include: { asset: true, orderItem: { include: { order: true } } },
  });

  const fail = async (reason: string) => {
    await audit(db, {
      entitlementId: input.entitlementId,
      userId: input.userId,
      allowed: false,
      reason,
      request: input.request,
    });
    throw new DownloadUnavailableError();
  };

  // Missing, someone else's, or revoked entitlement -> identical 404.
  if (!entitlement || entitlement.userId !== input.userId) {
    return fail("NOT_FOUND_OR_FORBIDDEN");
  }
  if (entitlement.status === "REVOKED") {
    return fail("ENTITLEMENT_REVOKED");
  }
  // Order must still be PAID (refunds/disputes block future downloads).
  if (entitlement.orderItem.order.status !== "PAID") {
    return fail("ORDER_NOT_PAID");
  }
  // The object must still exist.
  if (!entitlement.asset.available) {
    return fail("ASSET_UNAVAILABLE");
  }

  const expires = input.urlExpiresInSeconds ?? 60;
  const url = presignS3GetUrl({
    key: entitlement.asset.s3Key,
    expiresInSeconds: expires,
    ...input.s3,
  });

  await audit(db, {
    entitlementId: entitlement.id,
    userId: input.userId,
    allowed: true,
    reason: null,
    request: input.request,
  });

  return { url, expiresInSeconds: expires };
}

interface AuditInput {
  entitlementId: string;
  userId: string;
  allowed: boolean;
  reason: string | null;
  request?: { ip?: string | null; userAgent?: string | null };
}

/** Record a DownloadEvent for every download attempt. */
async function audit(db: PrismaClient, input: AuditInput) {
  await db.downloadEvent.create({
    data: {
      entitlementId: input.entitlementId,
      userId: input.userId,
      allowed: input.allowed,
      reason: input.reason,
      ipAddress: input.request?.ip ?? null,
      userAgent: input.request?.userAgent ?? null,
    },
  });
}
