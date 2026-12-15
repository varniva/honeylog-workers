# Entitlement & Download Policy

This document defines when buyers receive download entitlements, when they
lose them, and how downloads are authorized and audited.

## Granting entitlements

- Entitlements are granted **only** for orders whose status is `PAID`, which is
  set exclusively by verified payment webhook processing (HMAC signature check
  plus replay protection).
- Granting runs in the **same database transaction** as the order transition to
  `PAID`, so there is never a window where an order is paid but entitlements do
  not exist (or vice versa).
- Exactly **one entitlement is created per eligible order item**. The unique
  index on `Entitlement.orderItemId` makes duplicate webhook deliveries
  harmless: replays hit the idempotency constraint and create nothing new.
- Items marked `eligible = false` (e.g., tips, fees, physical merch) never
  receive entitlements.

## Refunds and disputes

- When an order becomes `REFUNDED` or `DISPUTED`, **all of its entitlements are
  revoked** (`status = REVOKED`, `revokedAt` set) in the same transaction.
- Revocation blocks **future downloads only**. Previously downloaded files are
  not clawed back and prior audit records are preserved.
- Re-delivery of a refund webhook is idempotent: revoking an already-revoked
  entitlement is a no-op.
- If a refund is later reversed (payment confirmed again), the order returns to
  `PAID` and entitlements may be re-granted by the normal grant path.

## Download authorization checklist

A presigned download URL (or controlled redirect) is issued only when ALL of
the following pass, in order:

1. **Session** — the request carries a valid, authenticated buyer session.
2. **Ownership** — the entitlement belongs to the requesting user and is `ACTIVE`.
3. **Order state** — the entitlement's order is still `PAID` (not
   refunded/disputed).
4. **Asset availability** — the asset exists and `available = true` (i.e., the
   object has not been deleted).

Any failure returns a **generic** error message (`"Download unavailable"`) with
`404`, never revealing which check failed or confirming the existence of
another buyer's entitlement.

## Presigned URLs

- URLs are SigV4 presigned S3 `GET` URLs valid for **60 seconds**.
- The private `s3Key` is never serialized to the client; the browser only ever
  receives the short-lived URL or a 302 redirect to it.

## Auditing and rate limiting

- Every download attempt — allowed or denied — records a `DownloadEvent` with
  the entitlement id, user id, timestamp, IP address, and user agent. Denials
  also record an internal reason that is never returned in API responses.
- A per-user sliding-window rate limit (default 10 downloads per minute)
  guards against scraping and link-farming. Rate-limited requests return
  `429` with a generic message and are audited like any other denial.
