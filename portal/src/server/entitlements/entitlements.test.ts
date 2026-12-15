import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  authorizeDownload,
  DownloadUnavailableError,
  grantEntitlementsForPaidOrder,
  handlePaymentVerified,
  handleRefundOrDispute,
  listPurchaseLibrary,
} from "./index";
import { checkRateLimit, resetRateLimits } from "./rate-limit";
import { presignS3GetUrl } from "./storage";
import type { FakeDb, seedDb } from "./test-utils";

// ---------------------------------------------------------------------------
// Coverage matrix (per task acceptance criteria):
// - requesting another buyer's file           -> generic 404
// - unpaid order                              -> no entitlements / generic 404
// - duplicate completion events               -> idempotent, one entitlement
// - revoked entitlement (refund/dispute)       -> future downloads denied
// - deleted object (asset unavailable)        -> generic 404
// - URL expiry                                -> TTL clamped to <= 60s
// - repeated valid downloads                  -> allowed within rate limit
// ---------------------------------------------------------------------------

describe("payment webhook -> entitlement granting", () => {
  let db: FakeDb;

  beforeEach(() => {
    db = seedDb();
    resetRateLimits();
  });

  it("grants exactly one entitlement per eligible item on verified payment", async () => {
    const { granted } = await handlePaymentVerified(db, { orderId: "order-1" });
    expect(granted).toBe(2); // two eligible items, one ineligible item

    const entitlements = db.store.entitlements;
    expect(entitlements).toHaveLength(2);
    const perItem = new Set(entitlements.map((e) => e.orderItemId));
    expect(perItem.size).toBe(2);
    expect(entitlements.every((e) => e.status === "ACTIVE")).toBe(true);

    expect(db.store.orders.find((o) => o.id === "order-1")?.status).toBe("PAID");
  });

  it("never grants entitlements for unpaid orders", async () => {
    const { granted } = await grantEntitlementsForPaidOrder(db.tx, "order-pending");
    expect(granted).toBe(0);
    expect(db.store.entitlements).toHaveLength(0);
  });

  it("is harmless on duplicate completion webhook deliveries", async () => {
    await handlePaymentVerified(db, { orderId: "order-1" });
    const first = db.store.entitlements.length;

    const second = await handlePaymentVerified(db, { orderId: "order-1" });
    expect(second.granted).toBe(0);
    expect(db.store.entitlements).toHaveLength(first);
  });

  it("does not re-grant after a refund even if a paid event replays", async () => {
    await handlePaymentVerified(db, { orderId: "order-1" });
    await handleRefundOrDispute(db, { orderId: "order-1", status: "REFUNDED" });

    const replay = await handlePaymentVerified(db, { orderId: "order-1" });
    expect(replay.granted).toBe(0);
    expect(db.store.entitlements.every((e) => e.status === "REVOKED")).toBe(true);
  });

  it("revoking on a duplicate refund event is a no-op", async () => {
    await handlePaymentVerified(db, { orderId: "order-1" });
    const first = await handleRefundOrDispute(db, {
      orderId: "order-1",
      status: "DISPUTED",
    });
    const second = await handleRefundOrDispute(db, {
      orderId: "order-1",
      status: "DISPUTED",
    });
    expect(first.revoked).toBe(2);
    expect(second.revoked).toBe(0);
    expect(db.store.orders.find((o) => o.id === "order-1")?.status).toBe("DISPUTED");
  });
});

describe("purchase library", () => {
  let db: FakeDb;

  beforeEach(async () => {
    db = seedDb();
    resetRateLimits();
    await handlePaymentVerified(db, { orderId: "order-1" });
  });

  it("shows the buyer's purchases without exposing S3 keys", async () => {
    const items = await listPurchaseLibrary(db, "buyer-1");
    expect(items).toHaveLength(2);
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain("private/");
    expect(items[0]).toMatchObject({
      fileName: "template-a.zip",
      orderStatus: "PAID",
      downloadAvailable: true,
    });
  });

  it("marks refunded purchases as unavailable", async () => {
    await handleRefundOrDispute(db, { orderId: "order-1", status: "REFUNDED" });
    const items = await listPurchaseLibrary(db, "buyer-1");
    expect(items.every((i) => i.downloadAvailable === false)).toBe(true);
    expect(items.every((i) => i.unavailableReason === "REVOKED")).toBe(true);
  });

  it("marks deleted objects as unavailable", async () => {
    db.store.assets.find((a) => a.id === "asset-a")!.available = false;
    const items = await listPurchaseLibrary(db, "buyer-1");
    const deleted = items.find((i) => i.fileName === "template-a.zip");
    expect(deleted?.downloadAvailable).toBe(false);
    expect(deleted?.unavailableReason).toBe("UNAVAILABLE");
  });
});

const s3 = {
  bucket: "marketplace-files",
  region: "us-east-1",
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "secret",
};

describe("download authorization", () => {
  let db: FakeDb;

  beforeEach(async () => {
    db = seedDb();
    resetRateLimits();
    await handlePaymentVerified(db, { orderId: "order-1" });
  });

  async function entitlementIdFor(assetId: string) {
    return db.store.entitlements.find((e) => e.assetId === assetId)!.id;
  }

  it("issues a short-lived presigned URL for a valid repeated download", async () => {
    const entitlementId = await entitlementIdFor("asset-a");

    const first = await authorizeDownload(db, {
      userId: "buyer-1",
      entitlementId,
      s3,
    });
    const second = await authorizeDownload(db, {
      userId: "buyer-1",
      entitlementId,
      s3,
    });

    for (const download of [first, second]) {
      const url = new URL(download.url);
      expect(url.hostname).toBe("marketplace-files.s3.us-east-1.amazonaws.com");
      expect(url.pathname).toBe("/private/assets/template-a.zip");
      expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
      expect(download.expiresInSeconds).toBeLessThanOrEqual(60);
    }
    // Every attempt (allowed or denied) is audited.
    expect(
      db.store.downloadEvents.filter((e) => e.allowed).length,
    ).toBe(2);
  });

  it("returns a generic error for another buyer's entitlement", async () => {
    const entitlementId = await entitlementIdFor("asset-a");

    await expect(
      authorizeDownload(db, { userId: "buyer-2", entitlementId, s3 }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(DownloadUnavailableError);
      const err = error as DownloadUnavailableError;
      // Generic message and status — no confirmation of the other buyer's data.
      expect(err.message).toBe("Download unavailable");
      expect(err.status).toBe(404);
      return true;
    });

    const denial = db.store.downloadEvents.find((e) => !e.allowed)!;
    expect(denial.reason).toBe("NOT_FOUND_OR_FORBIDDEN");
  });

  it("denies downloads for an unpaid order with the generic error", async () => {
    const entitlementId = await entitlementIdFor("asset-a");
    // Force the order back to PENDING to simulate an unverified payment.
    db.store.orders.find((o) => o.id === "order-1")!.status = "PENDING";

    await expect(
      authorizeDownload(db, { userId: "buyer-1", entitlementId, s3 }),
    ).rejects.toSatisfy((error: unknown) => {
      const err = error as DownloadUnavailableError;
      expect(err.message).toBe("Download unavailable");
      expect(err.status).toBe(404);
      return true;
    });
    expect(db.store.downloadEvents.find((e) => !e.allowed)?.reason).toBe(
      "ORDER_NOT_PAID",
    );
  });

  it("denies downloads after the entitlement was revoked", async () => {
    const entitlementId = await entitlementIdFor("asset-a");
    await handleRefundOrDispute(db, { orderId: "order-1", status: "REFUNDED" });

    await expect(
      authorizeDownload(db, { userId: "buyer-1", entitlementId, s3 }),
    ).rejects.toBeInstanceOf(DownloadUnavailableError);
    expect(db.store.downloadEvents.find((e) => !e.allowed)?.reason).toBe(
      "ENTITLEMENT_REVOKED",
    );
  });

  it("denies downloads when the object has been deleted", async () => {
    const entitlementId = await entitlementIdFor("asset-a");
    db.store.assets.find((a) => a.id === "asset-a")!.available = false;

    await expect(
      authorizeDownload(db, { userId: "buyer-1", entitlementId, s3 }),
    ).rejects.toBeInstanceOf(DownloadUnavailableError);
    expect(db.store.downloadEvents.find((e) => !e.allowed)?.reason).toBe(
      "ASSET_UNAVAILABLE",
    );
  });

  it("rate limits excessive download attempts", async () => {
    const entitlementId = await entitlementIdFor("asset-a");

    let rateLimited = false;
    for (let i = 0; i < 11; i++) {
      try {
        await authorizeDownload(db, { userId: "buyer-1", entitlementId, s3 });
      } catch (error) {
        rateLimited = true;
        expect((error as DownloadUnavailableError).status).toBe(429);
      }
    }
    expect(rateLimited).toBe(true);
    expect(
      db.store.downloadEvents.some((e) => e.reason === "RATE_LIMITED"),
    ).toBe(true);
  });
});

describe("presigned URL expiry", () => {
  it("never issues a URL valid for more than 60 seconds", () => {
    const url = presignS3GetUrl({
      key: "private/assets/template-a.zip",
      expiresInSeconds: 3600, // Caller asks for an hour...
      now: new Date("2026-01-01T00:00:00Z"),
      ...s3,
    });
    const parsed = new URL(url);
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("60"); // ...but gets 60s.
    expect(parsed.searchParams.get("X-Amz-Date")).toBe("20260101T000000Z");
    expect(parsed.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("uses a strict sliding-window limit", () => {
    resetRateLimits();
    let now = 0;
    const opts = { now: () => now, windowMs: 1000, maxHits: 2 };
    expect(checkRateLimit("k", opts).allowed).toBe(true);
    now = 500;
    expect(checkRateLimit("k", opts).allowed).toBe(true);
    now = 600;
    expect(checkRateLimit("k", opts).allowed).toBe(false); // inside window
    now = 1100;
    expect(checkRateLimit("k", opts).allowed).toBe(true); // oldest hit expired
  });
});
