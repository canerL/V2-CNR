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
  username: z.string().min(3).max(64),
  fullName: z.string().min(2).max(120),
  email: z.string().email().optional(),
  phoneE164: z.string().regex(/^\+[1-9]\d{7,14}$/).optional(),
  role: UserRoleSchema,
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
 * 2FA Step 1: Username + Password + mandatory OTP delivery channel (SMS or Email).
 */
export const RequestOtpInputSchema = z.object({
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
});
export type VerifyOtpInput = z.infer<typeof VerifyOtpInputSchema>;

export const SessionClaimsSchema = z.object({
  sub: z.string().min(1),
  tenantId: TenantIdSchema,
  username: z.string().min(1),
  fullName: z.string().min(1),
  role: UserRoleSchema,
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
