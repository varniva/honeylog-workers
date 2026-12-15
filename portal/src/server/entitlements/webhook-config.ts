import { z } from "zod";

/**
 * Server-only environment for webhook verification and S3 presigning.
 *
 * PAYMENT_WEBHOOK_SECRET signs the raw webhook body (HMAC-SHA256).
 * S3 credentials are used only to mint short-lived presigned download URLs and
 * are never exposed to the browser.
 */
const serverEnvSchema = z.object({
  PAYMENT_WEBHOOK_SECRET: z.string().min(1),
});

export function webhookEnv() {
  const parsed = serverEnvSchema.safeParse({
    PAYMENT_WEBHOOK_SECRET: process.env.PAYMENT_WEBHOOK_SECRET ?? "",
  });
  if (!parsed.success) {
    throw new Error("PAYMENT_WEBHOOK_SECRET is required");
  }
  return parsed.data;
}

export function s3Env() {
  return {
    bucket: process.env.S3_BUCKET ?? "",
    region: process.env.S3_REGION ?? "us-east-1",
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "",
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "",
  };
}
