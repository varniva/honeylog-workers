"use client";

import { useState } from "react";

/**
 * Client-side download button.
 *
 * Fetches a short-lived presigned URL from /api/downloads/<id> and only then
 * sends the browser to it. The entitlement id is the only identifier involved
 * — no object keys ever reach the client.
 */
export function LibraryDownloads({ entitlementId }: { entitlementId: string }) {
  const [error, setError] = useState<string | null>(null);

  async function onDownload() {
    setError(null);
    try {
      const response = await fetch(
        `/api/downloads/${encodeURIComponent(entitlementId)}`,
        { cache: "no-store" },
      );
      // Generic error body from the API; surface it as-is.
      const body = (await response.json().catch(() => ({}))) as { url?: string };
      if (!response.ok || !body.url) {
        setError("Download unavailable");
        return;
      }
      window.location.href = body.url;
    } catch {
      setError("Download unavailable");
    }
  }

  return (
    <span className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={onDownload}
        className="rounded bg-neutral-900 px-3 py-1.5 text-sm text-white"
      >
        Download
      </button>
      {error ? (
        <span className="text-xs text-red-600" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}
