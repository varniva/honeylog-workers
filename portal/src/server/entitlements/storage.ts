import { createHash, createHmac } from "node:crypto";

/**
 * Minimal SigV4 query-string presigner for S3 GET objects.
 *
 * We intentionally avoid pulling in the AWS SDK: presigning is pure, local
 * string/HMAC work. The output URL embeds the credential scope and signature
 * and expires after `expiresInSeconds` (never more than 60s for downloads).
 */

const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

export interface PresignOptions {
  /** S3 object key (private; never exposed to the browser). */
  key: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** TTL in seconds. Clamped to [1, 60]. */
  expiresInSeconds?: number;
  /** Override for tests. */
  now?: Date;
}

export function presignS3GetUrl(options: PresignOptions): string {
  const expires = Math.max(1, Math.min(60, options.expiresInSeconds ?? 60));
  const now = options.now ?? new Date();
  const amzDate = toAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);

  // RFC 3986 encode, keeping "/" for the key path segments.
  const encodedKey = options.key
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  const host = `${options.bucket}.s3.${options.region}.amazonaws.com`;
  const canonicalUri = `/${encodedKey}`;

  const canonicalQuery = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${options.accessKeyId}/${dateStamp}/${options.region}/s3/aws4_request`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": "host",
  })
    .toString()
    .replace(/\+/g, "%20"); // URLSearchParams uses "+", SigV4 wants "%20".

  const canonicalRequest = [
    "GET",
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    "host",
    UNSIGNED_PAYLOAD,
  ].join("\n");

  const scope = `${dateStamp}/${options.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signature = hmacHex(
    hmacHex(
      hmacHex(
        hmacHex(`AWS4${options.secretAccessKey}`, dateStamp),
        options.region,
      ),
      "s3",
    ),
    "aws4_request",
    stringToSign,
  );

  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function toAmzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmacHex(key: string | Buffer, value: string): string {
  return createHmac("sha256", key).update(value).digest("hex");
}
