export type PicklistPaperMode = "a5_a4_tray_center" | "a5_direct" | "a4_full";

export interface PrinterPreferences {
  readonly labelPrinter: string;
  readonly picklistPrinter: string;
  readonly picklistPaperMode: PicklistPaperMode;
}

const PRINTER_PREFS_STORAGE_KEY = "commerce_hub_printer_prefs_v1";

export const DEFAULT_PRINTER_PREFERENCES: PrinterPreferences = {
  labelPrinter: "",
  picklistPrinter: "",
  picklistPaperMode: "a5_a4_tray_center",
};

function isValidPaperMode(value: unknown): value is PicklistPaperMode {
  return value === "a5_a4_tray_center" || value === "a5_direct" || value === "a4_full";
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
