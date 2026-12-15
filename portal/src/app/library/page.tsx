import { redirect } from "next/navigation";

import { prisma } from "@/lib/db/prisma";
import { requireUser } from "@/lib/authorization";
import { listPurchaseLibrary } from "@/server/entitlements";
import { LibraryDownloads } from "./downloads";

/**
 * Buyer purchase library.
 *
 * Shows every entitlement the signed-in buyer owns: asset title, filename,
 * purchase date, and current download availability. Private S3 object keys
 * are never read here — the page only passes entitlement ids, and the actual
 * URLs are minted on demand (short-lived) by /api/downloads/<id>.
 */
export default async function LibraryPage() {
  const session = await requireUser();

  if (!session.user.id) redirect("/login");

  const items = await listPurchaseLibrary(prisma, session.user.id);

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-10">
      <h1 className="text-2xl font-semibold">Purchase library</h1>
      <p className="mt-1 text-sm text-neutral-500">
        Your completed purchases and download availability.
      </p>

      {items.length === 0 ? (
        <p className="mt-8 rounded border border-neutral-200 bg-neutral-50 p-6 text-sm text-neutral-600">
          You have not purchased anything yet. Completed purchases and their
          downloads appear here.
        </p>
      ) : (
        <ul className="mt-8 space-y-3">
          {items.map((item) => (
            <li
              key={item.entitlementId}
              className="rounded border border-neutral-200 p-4"
              data-testid="library-item"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="font-medium">{item.assetTitle}</p>
                  <p className="text-sm text-neutral-500">{item.fileName}</p>
                  <p className="mt-1 text-xs text-neutral-400">
                    Purchased {item.purchasedAt.toISOString().slice(0, 10)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {item.downloadAvailable ? (
                    <LibraryDownloads entitlementId={item.entitlementId} />
                  ) : (
                    <span
                      className="text-xs text-neutral-500"
                      data-testid="unavailable"
                    >
                      {item.unavailableReason === "REVOKED"
                        ? "Download revoked"
                        : "File temporarily unavailable"}
                    </span>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
