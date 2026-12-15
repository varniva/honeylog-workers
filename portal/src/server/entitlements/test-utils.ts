/**
 * Minimal in-memory Prisma fake used by entitlement tests.
 *
 * Only the methods the entitlement service touches are implemented. The shape
 * mirrors @prisma/client closely enough that the service code paths (including
 * $transaction and skipDuplicates idempotency) behave like the real client.
 */

interface OrderRecord {
  id: string;
  buyerId: string;
  status: "PENDING" | "PAID" | "REFUNDED" | "DISPUTED";
}

interface AssetRecord {
  id: string;
  title: string;
  fileName: string;
  s3Key: string;
  available: boolean;
}

interface OrderItemRecord {
  id: string;
  orderId: string;
  assetId: string;
  eligible: boolean;
}

interface EntitlementRecord {
  id: string;
  userId: string;
  orderItemId: string;
  assetId: string;
  status: "ACTIVE" | "REVOKED";
}

interface DownloadEventRecord {
  id: string;
  entitlementId: string;
  userId: string;
  allowed: boolean;
  reason: string | null;
}

export interface FakeDb {
  $transaction: (fn: (tx: FakeDb["tx"]) => Promise<unknown>) => Promise<unknown>;
  tx: FakeDb;
  store: {
    orders: OrderRecord[];
    assets: AssetRecord[];
    orderItems: OrderItemRecord[];
    entitlements: EntitlementRecord[];
    downloadEvents: DownloadEventRecord[];
  };
  order: {
    findUnique: (args: { where: { id: string } }) => Promise<OrderRecord | null>;
    update: (args: {
      where: { id: string };
      data: Partial<OrderRecord>;
    }) => Promise<OrderRecord>;
  };
  entitlement: {
    createMany: (args: {
      data: Omit<EntitlementRecord, "id">[];
      skipDuplicates?: boolean;
    }) => Promise<{ count: number }>;
    updateMany: (args: {
      where: { orderItem?: { orderId: string }; status?: string };
      data: Partial<EntitlementRecord>;
    }) => Promise<{ count: number }>;
    findUnique: (args: {
      where: { id: string };
      include?: unknown;
    }) => Promise<
      | (EntitlementRecord & {
          asset: AssetRecord;
          orderItem: OrderItemRecord & { order: OrderRecord };
        })
      | null
    >;
    findMany: (args?: unknown) => Promise<unknown[]>;
  };
  downloadEvent: {
    create: (args: { data: Omit<DownloadEventRecord, "id"> }) => Promise<unknown>;
  };
}

let counter = 0;
const cuid = () => `id-${++counter}`;

/** Seed a marketplace: buyer-1 has order-1 with 3 items (one ineligible). */
export function seedDb(): FakeDb {
  counter = 0;

  const store = {
    orders: [
      { id: "order-1", buyerId: "buyer-1", status: "PENDING" as const },
      { id: "order-pending", buyerId: "buyer-2", status: "PENDING" as const },
    ],
    assets: [
      {
        id: "asset-a",
        title: "Landing Page Template",
        fileName: "template-a.zip",
        s3Key: "private/assets/template-a.zip",
        available: true,
      },
      {
        id: "asset-b",
        title: "Dashboard UI Kit",
        fileName: "dashboard-kit.zip",
        s3Key: "private/assets/dashboard-kit.zip",
        available: true,
      },
      {
        id: "asset-c",
        title: "Sticker Pack",
        fileName: "stickers.zip",
        s3Key: "private/assets/stickers.zip",
        available: true,
      },
    ],
    orderItems: [
      { id: "item-1", orderId: "order-1", assetId: "asset-a", eligible: true },
      { id: "item-2", orderId: "order-1", assetId: "asset-b", eligible: true },
      // Eligible=false items (e.g. a tip) never grant entitlements.
      { id: "item-3", orderId: "order-1", assetId: "asset-c", eligible: false },
    ],
    entitlements: [] as EntitlementRecord[],
    downloadEvents: [] as DownloadEventRecord[],
  };

  const db: FakeDb = {
    store,
    order: {
      findUnique: async ({ where: { id } }) =>
        store.orders.find((o) => o.id === id) ?? null,
      update: async ({ where: { id }, data }) => {
        const order = store.orders.find((o) => o.id === id);
        if (!order) throw new Error("Order not found");
        Object.assign(order, data);
        return { ...order };
      },
    },
    entitlement: {
      createMany: async ({ data, skipDuplicates }) => {
        let count = 0;
        for (const record of data) {
          const exists = store.entitlements.some(
            (e) => e.orderItemId === record.orderItemId,
          );
          if (exists && skipDuplicates) continue;
          if (exists) throw new Error("Unique constraint failed");
          store.entitlements.push({ id: cuid(), ...record });
          count++;
        }
        return { count };
      },
      updateMany: async ({ where, data }) => {
        const items = store.orderItems.filter(
          (i) => i.orderId === where.orderItem?.orderId,
        );
        const ids = new Set(items.map((i) => i.id));
        let count = 0;
        for (const entitlement of store.entitlements) {
          if (!ids.has(entitlement.orderItemId)) continue;
          if (where.status && entitlement.status !== where.status) continue;
          Object.assign(entitlement, data);
          count++;
        }
        return { count };
      },
      findUnique: async ({ where: { id } }) => {
        const entitlement = store.entitlements.find((e) => e.id === id);
        if (!entitlement) return null;
        const orderItem = store.orderItems.find(
          (i) => i.id === entitlement.orderItemId,
        )!;
        const order = store.orders.find((o) => o.id === orderItem.orderId)!;
        const asset = store.assets.find((a) => a.id === entitlement.assetId)!;
        return {
          ...entitlement,
          asset: { ...asset },
          orderItem: { ...orderItem, order: { ...order } },
        };
      },
      findMany: async () =>
        store.entitlements.map((e) => ({
          ...e,
          asset: { ...store.assets.find((a) => a.id === e.assetId)! },
          orderItem: {
            ...store.orderItems.find((i) => i.id === e.orderItemId)!,
            order: { ...store.orders.find((o) => o.id === "order-1")! },
          },
          grantedAt: new Date(),
        })),
    },
    downloadEvent: {
      create: async ({ data }) => {
        store.downloadEvents.push({ id: cuid(), ...data });
        return data;
      },
    },
  };

  db.tx = db;
  db.$transaction = (fn) => fn(db);
  return db;
}
