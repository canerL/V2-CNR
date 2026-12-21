import { z } from "zod";
import { MoneySchema, TaxedMoneySchema } from "./money.js";

export const TenantIdSchema = z.string().min(1).max(64);
export type TenantId = z.infer<typeof TenantIdSchema>;

export const ChannelCategorySchema = z.enum([
  "ecommerce",
  "marketplace",
  "accounting",
  "shipping",
]);
export type ChannelCategory = z.infer<typeof ChannelCategorySchema>;

export const CanonicalVariantSchema = z.object({
  sku: z.string().min(1).max(128),
  barcode: z.string().max(64).optional(),
  title: z.string().min(1).max(255),
  attributes: z.record(z.string(), z.string()),
  price: TaxedMoneySchema,
  listPrice: TaxedMoneySchema.optional(),
  stockQuantity: z.number().int().min(0),
  isActive: z.boolean(),
});
export type CanonicalVariant = z.infer<typeof CanonicalVariantSchema>;

export const CanonicalProductSchema = z.object({
  tenantId: TenantIdSchema,
  internalProductId: z.string().min(1),
  externalProductId: z.string().optional(),
  title: z.string().min(1).max(500),
  descriptionHtml: z.string().optional(),
  brandName: z.string().max(255).optional(),
  categoryCode: z.string().max(128).optional(),
  imageUrls: z.array(z.string().url()),
  variants: z.array(CanonicalVariantSchema).min(1),
  updatedAtIso: z.string().datetime(),
});
export type CanonicalProduct = z.infer<typeof CanonicalProductSchema>;

export const OrderStatusSchema = z.enum([
  "created",
  "paid",
  "preparing",
  "shipped",
  "delivered",
  "cancelled",
  "returned",
]);
export type OrderStatus = z.infer<typeof OrderStatusSchema>;

export const CanonicalAddressSchema = z.object({
  fullName: z.string().min(1).max(255),
  phone: z.string().max(32).optional(),
  email: z.string().email().optional(),
  line1: z.string().min(1).max(500),
  line2: z.string().max(500).optional(),
  district: z.string().max(128).optional(),
  city: z.string().min(1).max(128),
  postalCode: z.string().max(32).optional(),
  countryCode: z.string().length(2),
  taxOffice: z.string().max(128).optional(),
  taxOrIdentityNumber: z.string().max(32).optional(),
});
export type CanonicalAddress = z.infer<typeof CanonicalAddressSchema>;

export const CanonicalOrderLineSchema = z.object({
  lineId: z.string().min(1),
  sku: z.string().min(1),
  barcode: z.string().optional(),
  title: z.string().min(1),
  quantity: z.number().int().positive(),
  unitPrice: TaxedMoneySchema,
  discount: MoneySchema.optional(),
  lineTotal: MoneySchema,
});
export type CanonicalOrderLine = z.infer<typeof CanonicalOrderLineSchema>;

export const CanonicalOrderSchema = z.object({
  tenantId: TenantIdSchema,
  channelCode: z.string().min(1).max(64),
  channelConnectionId: z.string().min(1),
  externalOrderId: z.string().min(1),
  orderNumber: z.string().min(1),
  status: OrderStatusSchema,
  orderedAtIso: z.string().datetime(),
  shippingAddress: CanonicalAddressSchema,
  billingAddress: CanonicalAddressSchema,
  lines: z.array(CanonicalOrderLineSchema).min(1),
  shippingCost: TaxedMoneySchema,
  grandTotal: MoneySchema,
  cargoTrackingNumber: z.string().optional(),
  cargoProviderCode: z.string().optional(),
});
export type CanonicalOrder = z.infer<typeof CanonicalOrderSchema>;

export const CanonicalInvoiceSchema = z.object({
  tenantId: TenantIdSchema,
  internalOrderId: z.string().min(1),
  invoiceNumber: z.string().optional(),
  invoiceUuid: z.string().optional(),
  invoiceType: z.enum(["e_fatura", "e_arsiv", "paper"]),
  issuedAtIso: z.string().datetime(),
  pdfUrl: z.string().url().optional(),
  grandTotal: MoneySchema,
});
export type CanonicalInvoice = z.infer<typeof CanonicalInvoiceSchema>;

export const StandardErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
  httpStatus: z.number().int().optional(),
  correlationId: z.string().optional(),
});
export type StandardError = z.infer<typeof StandardErrorSchema>;

export type AdapterResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: StandardError };
