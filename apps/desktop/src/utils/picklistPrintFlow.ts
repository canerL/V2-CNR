export interface PicklistPrintStepResult {
  readonly ok: boolean;
  readonly cancelled?: boolean | undefined;
  readonly printer?: string | undefined;
  readonly error?: string | undefined;
  readonly errorMessage?: string | undefined;
}

export interface PicklistMarkStepResult {
  readonly ok: boolean;
  readonly error?: string | undefined;
  readonly errorMessage?: string | undefined;
}

export type PicklistPrintFlowResult =
  | { readonly status: "cancelled" }
  | { readonly status: "print_failed"; readonly error: string; readonly printer?: string | undefined }
  | { readonly status: "marked"; readonly printer?: string | undefined }
  | { readonly status: "mark_failed"; readonly printer?: string | undefined; readonly error: string };

export type PicklistRetryMarkResult =
  | { readonly status: "marked" }
  | { readonly status: "mark_failed"; readonly error: string };

export async function runPicklistPrint(params: {
  print: () => Promise<PicklistPrintStepResult>;
  mark: () => Promise<PicklistMarkStepResult>;
}): Promise<PicklistPrintFlowResult> {
  let printRes: PicklistPrintStepResult;
  try {
    printRes = await params.print();
  } catch (err) {
    return {
      status: "print_failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (printRes.cancelled) {
    return { status: "cancelled" };
  }

  if (!printRes.ok) {
    return {
      status: "print_failed",
      error: printRes.error || printRes.errorMessage || "Yazdırma hatası",
      printer: printRes.printer,
    };
  }

  try {
    const markRes = await params.mark();
    if (markRes.ok) {
      return { status: "marked", printer: printRes.printer };
    }
    return {
      status: "mark_failed",
      printer: printRes.printer,
      error: markRes.error || markRes.errorMessage || "Yazdırıldı kaydı yapılamadı",
    };
  } catch (err) {
    return {
      status: "mark_failed",
      printer: printRes.printer,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function retryPicklistMark(params: {
  mark: () => Promise<PicklistMarkStepResult>;
}): Promise<PicklistRetryMarkResult> {
  try {
    const markRes = await params.mark();
    if (markRes.ok) {
      return { status: "marked" };
    }
    return {
      status: "mark_failed",
      error: markRes.error || markRes.errorMessage || "Yazdırıldı kaydı yapılamadı",
    };
  } catch (err) {
    return {
      status: "mark_failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
