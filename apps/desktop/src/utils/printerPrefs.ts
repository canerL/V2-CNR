export type PicklistPaperMode = "a5_a4_tray_center" | "a5_direct" | "a4_full";

export type ZplRenderScale = 2 | 3 | 4;

export interface ZplPrintQualitySettings {
  readonly autoCrop: boolean;
  readonly quietZoneDots: number;
  readonly monochrome1Bit: boolean;
  readonly darknessThreshold: number;
  readonly fontScalePct: number;
  readonly fontWidthPct: number;
  readonly boldText: boolean;
  readonly renderScale: ZplRenderScale;
}

export interface PrinterPreferences {
  readonly labelPrinter: string;
  readonly picklistPrinter: string;
  readonly picklistPaperMode: PicklistPaperMode;
  readonly zplQuality: ZplPrintQualitySettings;
}

const PRINTER_PREFS_STORAGE_KEY = "commerce_hub_printer_prefs_v1";

export const DEFAULT_ZPL_QUALITY: ZplPrintQualitySettings = {
  autoCrop: true,
  quietZoneDots: 14,
  monochrome1Bit: true,
  darknessThreshold: 185,
  fontScalePct: 100,
  fontWidthPct: 64,
  boldText: true,
  renderScale: 3,
};

export const DEFAULT_PRINTER_PREFERENCES: PrinterPreferences = {
  labelPrinter: "",
  picklistPrinter: "",
  picklistPaperMode: "a5_a4_tray_center",
  zplQuality: DEFAULT_ZPL_QUALITY,
};

function isValidPaperMode(value: unknown): value is PicklistPaperMode {
  return value === "a5_a4_tray_center" || value === "a5_direct" || value === "a4_full";
}

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeZplQuality(raw: unknown): ZplPrintQualitySettings {
  if (!raw || typeof raw !== "object") return DEFAULT_ZPL_QUALITY;
  const src = raw as Partial<ZplPrintQualitySettings>;
  const rawScale = Number(src.renderScale);
  const renderScale: ZplRenderScale = rawScale === 2 || rawScale === 4 ? rawScale : 3;
  return {
    autoCrop: typeof src.autoCrop === "boolean" ? src.autoCrop : DEFAULT_ZPL_QUALITY.autoCrop,
    quietZoneDots: clampNum(src.quietZoneDots, 6, 32, DEFAULT_ZPL_QUALITY.quietZoneDots),
    monochrome1Bit:
      typeof src.monochrome1Bit === "boolean" ? src.monochrome1Bit : DEFAULT_ZPL_QUALITY.monochrome1Bit,
    darknessThreshold: clampNum(src.darknessThreshold, 120, 235, DEFAULT_ZPL_QUALITY.darknessThreshold),
    fontScalePct: clampNum(src.fontScalePct, 80, 120, DEFAULT_ZPL_QUALITY.fontScalePct),
    fontWidthPct: clampNum(src.fontWidthPct, 50, 85, DEFAULT_ZPL_QUALITY.fontWidthPct),
    boldText: typeof src.boldText === "boolean" ? src.boldText : DEFAULT_ZPL_QUALITY.boldText,
    renderScale,
  };
}

export function loadPrinterPreferences(): PrinterPreferences {
  try {
    const raw = window.localStorage.getItem(PRINTER_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PRINTER_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<PrinterPreferences>;
    return {
      labelPrinter: typeof parsed.labelPrinter === "string" ? parsed.labelPrinter.trim() : "",
      picklistPrinter: typeof parsed.picklistPrinter === "string" ? parsed.picklistPrinter.trim() : "",
      picklistPaperMode: isValidPaperMode(parsed.picklistPaperMode)
        ? parsed.picklistPaperMode
        : DEFAULT_PRINTER_PREFERENCES.picklistPaperMode,
      zplQuality: sanitizeZplQuality(parsed.zplQuality),
    };
  } catch {
    return DEFAULT_PRINTER_PREFERENCES;
  }
}

export function savePrinterPreferences(prefs: PrinterPreferences): void {
  try {
    window.localStorage.setItem(PRINTER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}
