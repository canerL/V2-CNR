import { z } from "zod";
import { TenantIdSchema } from "./models.js";

/**
 * Rule 6 & 15: Every inter-worker Queue message carries a tenantId
 * and an idempotencyKey so duplicate deliveries never double-process.
 */
const BaseQueueEventSchema = z.object({
  eventId: z.string().uuid(),
  idempotencyKey: z.string().min(1).max(255),
  tenantId: TenantIdSchema,
  correlationId: z.string().min(1),
  occurredAtIso: z.string().datetime(),
  schemaVersion: z.literal(1),
});

export const OrderImportedEventSchema = BaseQueueEventSchema.extend({
  type: z.literal("ORDER_IMPORTED"),
  payload: z.object({
    internalOrderId: z.string().min(1),
    channelCode: z.string().min(1),
    externalOrderId: z.string().min(1),
  }),
});

export const StockSyncRequestedEventSchema = BaseQueueEventSchema.extend({
  type: z.literal("STOCK_SYNC_REQUESTED"),
  payload: z.object({
    targetChannelConnectionId: z.string().min(1),
    channelCode: z.string().min(1),
    items: z.array(
      z.object({
        sku: z.string().min(1),
        quantity: z.number().int().min(0),
      }),
    ).min(1),
  }),
});

export const PriceSyncRequestedEventSchema = BaseQueueEventSchema.extend({
  type: z.literal("PRICE_SYNC_REQUESTED"),
  payload: z.object({
    targetChannelConnectionId: z.string().min(1),
    channelCode: z.string().min(1),
    skus: z.array(z.string().min(1)).min(1),
  }),
});

export const InvoiceCreateRequestedEventSchema = BaseQueueEventSchema.extend({
  type: z.literal("INVOICE_CREATE_REQUESTED"),
  payload: z.object({
    internalOrderId: z.string().min(1),
    accountingConnectionId: z.string().min(1),
  }),
});

export const QueueEventSchema = z.discriminatedUnion("type", [
  OrderImportedEventSchema,
  StockSyncRequestedEventSchema,
  PriceSyncRequestedEventSchema,
  InvoiceCreateRequestedEventSchema,
]);

export type QueueEvent = z.infer<typeof QueueEventSchema>;
