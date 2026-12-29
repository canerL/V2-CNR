import { z } from "zod";
import { CurrencyCodeSchema } from "./money.js";
import { TenantIdSchema } from "./models.js";

/**
 * HR (İnsan Kaynakları) canonical contracts shared by
 * API Gateway, HR Hub Worker, and Desktop UI.
 */

export const SalaryTypeSchema = z.enum(["net", "gross"]);
export type SalaryType = z.infer<typeof SalaryTypeSchema>;

export const HrRevealScopeSchema = z.enum(["salary", "tc", "all"]);
export type HrRevealScope = z.infer<typeof HrRevealScopeSchema>;

/**
 * Validates an 11-digit Turkish Republic Identity Number (T.C. Kimlik No)
 * using the official modulo-10 checksum algorithm.
 */
export function isValidTurkishIdentityNumber(raw: string): boolean {
  const cleaned = raw.trim();
  if (!/^[1-9]\d{10}$/.test(cleaned)) return false;
  const digits = Array.from(cleaned, (ch) => Number(ch));
  const oddSum =
    (digits[0] ?? 0) +
    (digits[2] ?? 0) +
    (digits[4] ?? 0) +
    (digits[6] ?? 0) +
    (digits[8] ?? 0);
  const evenSum =
    (digits[1] ?? 0) +
    (digits[3] ?? 0) +
    (digits[5] ?? 0) +
    (digits[7] ?? 0);
  const digit10 = (((oddSum * 7 - evenSum) % 10) + 10) % 10;
  if (digit10 !== digits[9]) return false;
  let firstTenSum = 0;
  for (let i = 0; i < 10; i += 1) {
    firstTenSum += digits[i] ?? 0;
  }
  const digit11 = firstTenSum % 10;
  return digit11 === digits[10];
}

/**
 * Masks an 11-digit T.C. Kimlik No for list views & KVKK minimization (e.g. "12*******90").
 */
export function maskTurkishIdentityNumber(raw: string): string {
  const cleaned = raw.trim();
  if (cleaned.length < 4) return "***********";
  return `${cleaned.slice(0, 2)}${"*".repeat(Math.max(4, cleaned.length - 4))}${cleaned.slice(-2)}`;
}

/**
 * Validates strict YYYY-MM-DD real calendar date (rejects e.g. 2026-02-30).
 */
export function isValidIsoCalendarDate(raw: string): boolean {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export const IsoCalendarDateSchema = z
  .string()
  .trim()
  .refine(isValidIsoCalendarDate, {
    message: "Geçerli bir tarih girin (YYYY-AA-GG).",
  });

const OptionalTerminationDateSchema = z
  .union([IsoCalendarDateSchema, z.literal(""), z.null()])
  .optional()
  .transform((val) => {
    if (!val || val === "") return null;
    return val;
  });

const BaseHrEmployeeInputObject = z.object({
  fullName: z
    .string()
    .trim()
    .min(2, "Ad soyad en az 2 karakter olmalıdır.")
    .max(120, "Ad soyad en fazla 120 karakter olabilir."),
  tcNo: z
    .string()
    .trim()
    .refine(isValidTurkishIdentityNumber, {
      message: "Geçerli bir 11 haneli T.C. Kimlik Numarası girin.",
    }),
  birthDate: IsoCalendarDateSchema,
  hireDate: IsoCalendarDateSchema,
  terminationDate: OptionalTerminationDateSchema,
  /**
   * Rule 8: Stored as integer minor units (kuruş), never float.
   */
  salaryMinor: z
    .number()
    .int("Ücret kuruş bazlı tam sayı olmalıdır.")
    .min(1, "Ücret 0'dan büyük olmalıdır.")
    .max(1_000_000_000, "Ücret üst sınırını aşıyor."),
  salaryType: SalaryTypeSchema,
  currency: CurrencyCodeSchema.default("TRY"),
});

function validateHrDates(
  data: {
    readonly birthDate: string;
    readonly hireDate: string;
    readonly terminationDate: string | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (data.birthDate >= data.hireDate) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["birthDate"],
      message: "Doğum tarihi işe giriş tarihinden önce olmalıdır.",
    });
  }
  if (data.terminationDate && data.terminationDate < data.hireDate) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["terminationDate"],
      message: "İşten çıkış tarihi işe giriş tarihinden önce olamaz.",
    });
  }
}

export const CreateHrEmployeeInputSchema = BaseHrEmployeeInputObject.extend({
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
}).superRefine(validateHrDates);
export type CreateHrEmployeeInput = z.infer<typeof CreateHrEmployeeInputSchema>;

export const UpdateHrEmployeeInputSchema = BaseHrEmployeeInputObject.extend({
  expectedUpdatedAt: z.string().trim().min(1).max(64).optional(),
}).superRefine(validateHrDates);
export type UpdateHrEmployeeInput = z.infer<typeof UpdateHrEmployeeInputSchema>;

/**
 * KVKK-minimized employee row returned by list endpoints:
 * - T.C. Kimlik No is masked (tcNoMasked)
 * - Salary is omitted/masked by default (salaryMasked: true) and revealed on click via /reveal
 */
export const HrEmployeeListItemSchema = z.object({
  id: z.string().min(1),
  tenantId: TenantIdSchema,
  fullName: z.string().min(2).max(120),
  tcNoMasked: z.string().min(4),
  birthDate: IsoCalendarDateSchema,
  hireDate: IsoCalendarDateSchema,
  terminationDate: IsoCalendarDateSchema.nullable(),
  salaryType: SalaryTypeSchema,
  currency: CurrencyCodeSchema,
  salaryMasked: z.literal(true),
  isActive: z.boolean(),
  createdAtIso: z.string().min(1),
  updatedAtIso: z.string().min(1),
});
export type HrEmployeeListItem = z.infer<typeof HrEmployeeListItemSchema>;

export const HrEmployeeListResponseSchema = z.object({
  employees: z.array(HrEmployeeListItemSchema),
  totalCount: z.number().int().min(0),
  activeCount: z.number().int().min(0),
  terminatedCount: z.number().int().min(0),
});
export type HrEmployeeListResponse = z.infer<typeof HrEmployeeListResponseSchema>;

export const HrEmployeeRevealResponseSchema = z.object({
  id: z.string().min(1),
  tcNo: z.string().optional(),
  salaryMinor: z.number().int().min(1).optional(),
  salaryType: SalaryTypeSchema,
  currency: CurrencyCodeSchema,
  updatedAtIso: z.string().min(1),
});
export type HrEmployeeRevealResponse = z.infer<typeof HrEmployeeRevealResponseSchema>;
