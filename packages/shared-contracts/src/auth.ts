import { z } from "zod";
import { TenantIdSchema } from "./models.js";

/**
 * Standard department/module permission codes shared by
 * API Gateway, all Cloudflare Workers, and the Desktop UI.
 */
export const DepartmentCodeSchema = z.enum([
  "overview",
  "connect",
  "channels",
  "orders",
  "products",
  "warehouse",
  "accounting",
  "hr",
  "users",
  "settings",
]);
export type DepartmentCode = z.infer<typeof DepartmentCodeSchema>;

export const UserRoleSchema = z.enum(["super_admin", "staff"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const OtpChannelSchema = z.enum(["sms", "email"]);
export type OtpChannel = z.infer<typeof OtpChannelSchema>;

export const UserAccountSchema = z.object({
  id: z.string().min(1),
  tenantId: TenantIdSchema,
  tenantCode: z.string().min(1).optional(),
  tenantName: z.string().min(1).optional(),
  username: z.string().min(3).max(64),
  fullName: z.string().min(2).max(120),
  email: z.string().email().optional(),
  phoneE164: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(),
  role: UserRoleSchema,
  isPlatformAdmin: z.boolean().optional(),
  departments: z.array(DepartmentCodeSchema),
  isActive: z.boolean(),
  createdAtIso: z.string().datetime(),
});
export type UserAccount = z.infer<typeof UserAccountSchema>;

export const CreateUserInputSchema = z
  .object({
    username: z.string().min(3).max(64).regex(/^[a-zA-Z0-9._-]+$/),
    password: z.string().min(1).max(128),
    fullName: z.string().min(2).max(120),
    email: z.string().email().optional(),
    phoneE164: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(),
    role: UserRoleSchema.default("staff"),
    departments: z.array(DepartmentCodeSchema).min(1),
  })
  .refine((data) => Boolean(data.email || data.phoneE164), {
    message: "SMS veya e-posta doğrulaması için en az bir iletişim bilgisi zorunludur.",
  });
export type CreateUserInput = z.infer<typeof CreateUserInputSchema>;

/**
 * 2FA Step 1: Optional Tenant Code + Username + Password + mandatory OTP delivery channel (SMS or Email).
 */
export const RequestOtpInputSchema = z.object({
  tenantCode: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .optional()
    .or(z.literal("")),
  username: z.string().min(3).max(64),
  password: z.string().min(1).max(128),
  channel: OtpChannelSchema,
});
export type RequestOtpInput = z.infer<typeof RequestOtpInputSchema>;

/**
 * 2FA Step 2: 6-digit OTP verification.
 */
export const VerifyOtpInputSchema = z.object({
  challengeId: z.string().min(1),
  code: z.string().regex(/^\d{6}$/),
  rememberMe: z.boolean().optional(),
});
export type VerifyOtpInput = z.infer<typeof VerifyOtpInputSchema>;

export const SessionClaimsSchema = z.object({
  sub: z.string().min(1),
  tenantId: TenantIdSchema,
  tenantCode: z.string().min(1).optional(),
  tenantName: z.string().min(1).optional(),
  username: z.string().min(1),
  fullName: z.string().min(1),
  role: UserRoleSchema,
  isPlatformAdmin: z.boolean().optional(),
  departments: z.array(DepartmentCodeSchema),
  iat: z.number().int(),
  exp: z.number().int(),
});
export type SessionClaims = z.infer<typeof SessionClaimsSchema>;

export const UpdateUserDepartmentsInputSchema = z.object({
  departments: z.array(DepartmentCodeSchema).min(1),
});
export type UpdateUserDepartmentsInput = z.infer<typeof UpdateUserDepartmentsInputSchema>;

export const ResetUserPasswordInputSchema = z.object({
  password: z.string().min(1).max(128),
});
export type ResetUserPasswordInput = z.infer<typeof ResetUserPasswordInputSchema>;

export const UpdateUserInputSchema = z
  .object({
    fullName: z.string().min(2).max(120),
    email: z.string().email().optional().or(z.literal("")),
    phoneE164: z.string().regex(/^\+[1-9]\d{7,14}$/).optional().or(z.literal("")),
    role: UserRoleSchema.optional(),
    password: z.string().min(1).max(128).optional().or(z.literal("")),
  })
  .refine((data) => Boolean((data.email && data.email.trim()) || (data.phoneE164 && data.phoneE164.trim())), {
    message: "2FA doğrulaması için en az bir e-posta veya telefon numarası zorunludur.",
  });
export type UpdateUserInput = z.infer<typeof UpdateUserInputSchema>;

export const CreateChannelConnectionInputSchema = z.object({
  category: z.enum(["ecommerce", "marketplace", "accounting", "shipping"]),
  providerCode: z.string().min(2).max(64).regex(/^[a-z0-9_-]+$/),
  label: z.string().min(2).max(120),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().min(1).max(512),
  apiSecret: z.string().max(512).optional(),
  storeCode: z.string().max(128).optional(),
});
export type CreateChannelConnectionInput = z.infer<typeof CreateChannelConnectionInputSchema>;

export const TenantPlanCodeSchema = z.enum(["trial", "standard", "pro", "enterprise"]);
export type TenantPlanCode = z.infer<typeof TenantPlanCodeSchema>;

export const TenantStatusSchema = z.enum(["active", "suspended"]);
export type TenantStatus = z.infer<typeof TenantStatusSchema>;

export const PlatformTenantSummarySchema = z.object({
  id: TenantIdSchema,
  code: z.string().min(2).max(64),
  displayName: z.string().min(2).max(120),
  taxNumber: z.string().max(32).optional(),
  status: TenantStatusSchema,
  planCode: TenantPlanCodeSchema,
  licenseExpiresAt: z.string().optional(),
  maxUsers: z.number().int().min(1).max(1000),
  enabledModules: z.array(DepartmentCodeSchema),
  notes: z.string().max(500).optional(),
  userCount: z.number().int().min(0),
  createdAtIso: z.string(),
  updatedAtIso: z.string(),
});
export type PlatformTenantSummary = z.infer<typeof PlatformTenantSummarySchema>;

export const CreatePlatformTenantInputSchema = z
  .object({
    code: z
      .string()
      .trim()
      .toLowerCase()
      .min(2)
      .max(48)
      .regex(/^[a-z0-9][a-z0-9._-]{1,47}$/),
    displayName: z.string().trim().min(2).max(120),
    taxNumber: z.string().trim().max(32).optional().or(z.literal("")),
    planCode: TenantPlanCodeSchema.default("standard"),
    licenseExpiresAt: z.string().trim().max(40).optional().or(z.literal("")),
    maxUsers: z.number().int().min(1).max(1000).default(10),
    enabledModules: z.array(DepartmentCodeSchema).min(1),
    notes: z.string().trim().max(500).optional().or(z.literal("")),
    adminUsername: z
      .string()
      .trim()
      .min(3)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/),
    adminPassword: z.string().min(4).max(128),
    adminFullName: z.string().trim().min(2).max(120),
    adminEmail: z.string().trim().email().optional().or(z.literal("")),
    adminPhoneE164: z
      .string()
      .trim()
      .regex(/^\+[1-9]\d{7,14}$/)
      .optional()
      .or(z.literal("")),
  })
  .refine((d) => Boolean((d.adminEmail && d.adminEmail.trim()) || (d.adminPhoneE164 && d.adminPhoneE164.trim())), {
    message: "İlk yönetici için en az bir e-posta veya telefon numarası zorunludur.",
  });
export type CreatePlatformTenantInput = z.infer<typeof CreatePlatformTenantInputSchema>;

export const UpdatePlatformTenantInputSchema = z.object({
  displayName: z.string().trim().min(2).max(120).optional(),
  taxNumber: z.string().trim().max(32).optional().or(z.literal("")),
  status: TenantStatusSchema.optional(),
  planCode: TenantPlanCodeSchema.optional(),
  licenseExpiresAt: z.string().trim().max(40).optional().or(z.literal("")),
  maxUsers: z.number().int().min(1).max(1000).optional(),
  enabledModules: z.array(DepartmentCodeSchema).min(1).optional(),
  notes: z.string().trim().max(500).optional().or(z.literal("")),
});
export type UpdatePlatformTenantInput = z.infer<typeof UpdatePlatformTenantInputSchema>;
