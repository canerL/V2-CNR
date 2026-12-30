import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  normalizeWarehouseBarcode,
  type WarehouseHealthResponse,
  type WarehouseLookupResponse,
  type WarehouseMatchType,
  type WarehouseMatchedPackage,
  type WarehouseOverviewResponse,
  type WarehousePackCompleteItemInput,
  type WarehouseTsoftSyncStatus,
} from "@omni-commerce/shared-contracts";
import {
  apiWarehouseHealth,
  apiWarehouseLookup,
  apiWarehouseOverview,
  apiWarehousePackComplete,
  apiWarehouseScanError,
  apiWarehouseTsoftRetry,
} from "../utils/api";
import {
  classifyWarehouseScan,
  resolveQueueAfterPackComplete,
  resolveWarehouseBannerState,
  shouldApplyPackageMutationResponse,
  shouldHandleScanInputTab,
  shouldShowTsoftRetryButton,
  type WarehouseBannerAlert,
} from "../utils/warehousePackingLogic";

interface WarehousePageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
  readonly isLiveMode: boolean;
}

interface GroupedWarehouseRow {
  readonly key: string;
  readonly normalizedBarcode: string;
  readonly displayBarcode: string;
  readonly barcodeVerified: boolean;
  readonly productNames: readonly string[];
  readonly skus: readonly string[];
  readonly variants: readonly string[];
  readonly expectedQty: number;
}

interface ScanProgressEntry {
  readonly barcodeQty: number;
  readonly manualQty: number;
}

interface PendingSwitchConfirm {
  readonly message: string;
  readonly nextCode: string | null;
  readonly nextChannelId?: string | undefined;
}

interface ScanAlertState extends WarehouseBannerAlert {
  readonly unrecognizedCode?: string | undefined;
}

const AUTO_COMPLETE_STORAGE_KEY = "omni_warehouse_auto_complete_v1";

const MATCH_TYPE_LABELS: Readonly<Record<WarehouseMatchType, string>> = {
  package_key: "Tam Paket Kimliği (packageKey)",
  shipment_package_id: "Paket Barkodu",
  carrier_piece_barcode: "Resmî Kargo Parça Barkodu",
  carrier_shipment_id: "Resmî Kargo Gönderi Numarası",
  tracking_number: "Kargo Takip Barkodu",
  order_code: "Sipariş Kodu",
  raw_order_code: "Ham Sipariş Numarası",
};

function loadAutoCompletePref(): boolean {
  try {
    return window.localStorage.getItem(AUTO_COMPLETE_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function saveAutoCompletePref(enabled: boolean): void {
  try {
    window.localStorage.setItem(AUTO_COMPLETE_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage quota/access errors
  }
}

function playFeedbackTone(kind: "success" | "error", audioCtxRef: { current: AudioContext | null }): void {
  try {
    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioCtxRef.current || audioCtxRef.current.state === "closed") {
      audioCtxRef.current = new AudioCtx();
    }
    const ctx = audioCtxRef.current;
    if (ctx.state === "suspended") {
      void ctx.resume();
    }
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    if (kind === "success") {
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.setValueAtTime(1174.66, now + 0.07);
      gain.gain.setValueAtTime(0.16, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      osc.start(now);
      osc.stop(now + 0.19);
    } else {
      osc.type = "sawtooth";
      osc.frequency.setValueAtTime(220, now);
      osc.frequency.setValueAtTime(165, now + 0.12);
      gain.gain.setValueAtTime(0.18, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
      osc.start(now);
      osc.stop(now + 0.29);
    }
  } catch {
    // Audio playback is best-effort and must never break scanning
  }
}

function groupPackageItems(pkg: WarehouseMatchedPackage | null): readonly GroupedWarehouseRow[] {
  if (!pkg) return [];
  const grouped = new Map<
    string,
    {
      normalizedBarcode: string;
      displayBarcode: string;
      barcodeVerified: boolean;
      productNames: string[];
      skus: string[];
      variants: string[];
      expectedQty: number;
    }
  >();

  pkg.items.forEach((item, idx) => {
    const normalized = item.barcodeVerified !== false ? normalizeWarehouseBarcode(item.barcode) : "";
    const key = normalized ? `bc:${normalized}` : `missing:${idx}:${item.sku || item.productName}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.expectedQty += Math.max(0, Math.floor(item.qty));
      if (item.productName && !existing.productNames.includes(item.productName)) {
        existing.productNames.push(item.productName);
      }
      if (item.sku && !existing.skus.includes(item.sku)) {
        existing.skus.push(item.sku);
      }
      if (item.variant && !existing.variants.includes(item.variant)) {
        existing.variants.push(item.variant);
      }
    } else {
      grouped.set(key, {
        normalizedBarcode: normalized,
        displayBarcode: item.barcode?.trim() || "",
        barcodeVerified: Boolean(normalized) && item.barcodeVerified !== false,
        productNames: item.productName ? [item.productName] : ["—"],
        skus: item.sku ? [item.sku] : [],
        variants: item.variant ? [item.variant] : [],
        expectedQty: Math.max(0, Math.floor(item.qty)),
      });
    }
  });

  return Array.from(grouped.entries()).map(([key, row]) => ({
    key,
    ...row,
  }));
}

function isEditableElement(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function WarehousePage({ gatewayUrl, sessionToken, isLiveMode }: WarehousePageProps) {
  const [health, setHealth] = useState<WarehouseHealthResponse | null>(null);
  const [overview, setOverview] = useState<WarehouseOverviewResponse | null>(null);
  const [loadingOverview, setLoadingOverview] = useState<boolean>(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState<boolean>(false);

  const [scanInput, setScanInput] = useState<string>("");
  const [lookupLoading, setLookupLoading] = useState<boolean>(false);
  const [lookupResult, setLookupResult] = useState<WarehouseLookupResponse | null>(null);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [lookupIsNetworkError, setLookupIsNetworkError] = useState<boolean>(false);
  const [queuedCount, setQueuedCount] = useState<number>(0);

  const [scanProgress, setScanProgress] = useState<Readonly<Record<string, ScanProgressEntry>>>({});
  const [autoComplete, setAutoComplete] = useState<boolean>(() => loadAutoCompletePref());
  const [completing, setCompleting] = useState<boolean>(false);
  const [justCompleted, setJustCompleted] = useState<boolean>(false);
  const [tsoftRetrying, setTsoftRetrying] = useState<boolean>(false);
  const [tsoftStatusOverride, setTsoftStatusOverride] = useState<WarehouseTsoftSyncStatus | null>(null);
  const [tsoftMessage, setTsoftMessage] = useState<string | null>(null);
  const [scanAlert, setScanAlert] = useState<ScanAlertState | null>(null);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitchConfirm | null>(null);

  const scanInputRef = useRef<HTMLInputElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const lookupLoadingRef = useRef<boolean>(false);
  const pendingScanQueueRef = useRef<string[]>([]);
  const scanProgressRef = useRef<Readonly<Record<string, ScanProgressEntry>>>({});
  const activePackageRef = useRef<WarehouseMatchedPackage | null>(null);
  const groupedRowsRef = useRef<readonly GroupedWarehouseRow[]>([]);
  const autoCompleteTriggeredForRef = useRef<string | null>(null);
  const completingRef = useRef<boolean>(false);

  const activePackage =
    lookupResult && (lookupResult.status === "matched" || lookupResult.status === "conflict")
      ? lookupResult.package
      : null;

  const isPackable = Boolean(
    lookupResult?.status === "matched" &&
      activePackage &&
      activePackage.canVerify &&
      activePackage.verificationState === "verified",
  );

  const groupedRows = useMemo(() => groupPackageItems(activePackage), [activePackage]);

  useEffect(() => {
    scanProgressRef.current = scanProgress;
  }, [scanProgress]);

  useEffect(() => {
    activePackageRef.current = activePackage;
  }, [activePackage]);

  useEffect(() => {
    groupedRowsRef.current = groupedRows;
  }, [groupedRows]);

  useEffect(() => {
    completingRef.current = completing;
  }, [completing]);

  const focusScanInput = useCallback(() => {
    window.requestAnimationFrame(() => {
      scanInputRef.current?.focus();
    });
  }, []);

  const totalExpectedQty = useMemo(
    () => groupedRows.reduce((sum, row) => sum + row.expectedQty, 0),
    [groupedRows],
  );

  const totalScannedQty = useMemo(
    () =>
      groupedRows.reduce((sum, row) => {
        const entry = scanProgress[row.normalizedBarcode];
        return sum + (entry ? entry.barcodeQty + entry.manualQty : 0);
      }, 0),
    [groupedRows, scanProgress],
  );

  const allItemsMatched = useMemo(() => {
    if (!isPackable || groupedRows.length === 0) return false;
    return groupedRows.every((row) => {
      if (!row.barcodeVerified || !row.normalizedBarcode) return false;
      const entry = scanProgress[row.normalizedBarcode];
      const scanned = entry ? entry.barcodeQty + entry.manualQty : 0;
      return scanned === row.expectedQty;
    });
  }, [groupedRows, isPackable, scanProgress]);

  // Sort completed rows to bottom while keeping incomplete rows at top in stable order
  const orderedRows = useMemo(() => {
    if (!isPackable) return groupedRows;
    const incomplete: GroupedWarehouseRow[] = [];
    const done: GroupedWarehouseRow[] = [];
    for (const row of groupedRows) {
      const entry = row.normalizedBarcode ? scanProgress[row.normalizedBarcode] : undefined;
      const scanned = entry ? entry.barcodeQty + entry.manualQty : 0;
      if (row.barcodeVerified && scanned >= row.expectedQty) {
        done.push(row);
      } else {
        incomplete.push(row);
      }
    }
    return [...incomplete, ...done];
  }, [groupedRows, isPackable, scanProgress]);

  const effectiveTsoftStatus: WarehouseTsoftSyncStatus =
    tsoftStatusOverride ?? activePackage?.tsoftSyncStatus ?? "none";

  const isPacked = Boolean(activePackage && (activePackage.boardTab === "done" || activePackage.packedAt));
  const showTsoftRetry = shouldShowTsoftRetryButton(isPacked, effectiveTsoftStatus);

  const loadStatusAndOverview = useCallback(
    async (forceRefresh = false) => {
      if (!isLiveMode || !sessionToken) {
        setHealth(null);
        setOverview(null);
        setOverviewError("Depo servisine bağlanmak için canlı sunucu oturumu gereklidir.");
        return;
      }
      setLoadingOverview(true);
      setOverviewError(null);
      try {
        const ovRes = await apiWarehouseOverview(gatewayUrl, sessionToken, forceRefresh);
        if (ovRes.ok && ovRes.data) {
          setOverview(ovRes.data);
          setHealth(ovRes.data.health);
          return;
        }
        setOverview(null);
        const healthRes = await apiWarehouseHealth(gatewayUrl, sessionToken);
        if (healthRes.ok && healthRes.data) {
          setHealth(healthRes.data);
        } else {
          setHealth(null);
        }
        setOverviewError(ovRes.errorMessage ?? "Depo özeti alınamadı.");
      } finally {
        setLoadingOverview(false);
      }
    },
    [gatewayUrl, isLiveMode, sessionToken],
  );

  useEffect(() => {
    void loadStatusAndOverview(false);
    focusScanInput();
  }, [loadStatusAndOverview, focusScanInput]);

  // Global keydown listener: redirect barcode scanner keystrokes to scan input without hijacking other inputs
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const active = document.activeElement;
      if (active === scanInputRef.current) return;
      if (isEditableElement(active)) return;
      if (e.key.length === 1) {
        e.preventDefault();
        scanInputRef.current?.focus();
        setScanInput((prev) => prev + e.key);
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => {
      window.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, []);

  const reportScanError = useCallback(
    (pkg: WarehouseMatchedPackage, scannedBarcode: string, reason: "wrong_product" | "extra_quantity") => {
      if (!isLiveMode || !sessionToken) return;
      void apiWarehouseScanError(gatewayUrl, sessionToken, {
        packageKey: pkg.packageKey,
        orderCode: pkg.orderCode,
        channelLabel: pkg.channelLabel,
        scannedBarcode,
        reason,
      });
    },
    [gatewayUrl, isLiveMode, sessionToken],
  );

  const applyProductScan = useCallback(
    (rawCode: string, pkgOverride?: WarehouseMatchedPackage, rowsOverride?: readonly GroupedWarehouseRow[]) => {
      const pkg = pkgOverride ?? activePackageRef.current;
      const rows = rowsOverride ?? groupedRowsRef.current;
      if (!pkg) return;

      const normalized = normalizeWarehouseBarcode(rawCode);
      if (!normalized) return;

      const matchedRow = rows.find((r) => r.barcodeVerified && r.normalizedBarcode === normalized);
      if (!matchedRow) {
        playFeedbackTone("error", audioCtxRef);
        setInlineNotice(null);
        setScanAlert({
          kind: "wrong_product",
          detail: `${rawCode} bu pakette yok. Doğru ürünü okutun.`,
          unrecognizedCode: rawCode,
        });
        reportScanError(pkg, rawCode, "wrong_product");
        return;
      }

      const currentProgress = scanProgressRef.current;
      const existing = currentProgress[matchedRow.normalizedBarcode] ?? { barcodeQty: 0, manualQty: 0 };
      const currentTotal = existing.barcodeQty + existing.manualQty;

      if (currentTotal >= matchedRow.expectedQty) {
        playFeedbackTone("error", audioCtxRef);
        setInlineNotice(null);
        setScanAlert({
          kind: "extra_quantity",
          detail: `${matchedRow.productNames[0] ?? normalized} zaten tamamlandı (${currentTotal}/${matchedRow.expectedQty}). Fazla ürünü çıkarın.`,
        });
        reportScanError(pkg, rawCode, "extra_quantity");
        return;
      }

      const nextEntry: ScanProgressEntry = {
        barcodeQty: existing.barcodeQty + 1,
        manualQty: existing.manualQty,
      };
      const nextProgress: Readonly<Record<string, ScanProgressEntry>> = {
        ...currentProgress,
        [matchedRow.normalizedBarcode]: nextEntry,
      };
      scanProgressRef.current = nextProgress;
      setScanProgress(nextProgress);
      setScanAlert(null);
      setInlineNotice(null);
      playFeedbackTone("success", audioCtxRef);
    },
    [reportScanError],
  );

  const runLookup = useCallback(
    async (code: string, channelId?: string, forceRefresh = false) => {
      const trimmed = code.trim();
      if (!trimmed) return;
      if (!isLiveMode || !sessionToken) {
        setLookupError("Canlı oturum olmadan depo paket sorgusu yapılamaz.");
        return;
      }

      setPendingSwitch(null);
      setLookupResult(null);
      setLookupError(null);
      setLookupIsNetworkError(false);
      setScanAlert(null);
      setInlineNotice(null);
      setJustCompleted(false);
      setTsoftStatusOverride(null);
      setTsoftMessage(null);
      setScanProgress({});
      scanProgressRef.current = {};
      autoCompleteTriggeredForRef.current = null;
      lookupLoadingRef.current = true;
      setLookupLoading(true);

      try {
        const res = await apiWarehouseLookup(gatewayUrl, sessionToken, {
          code: trimmed,
          channelId,
          forceRefresh,
        });

        lookupLoadingRef.current = false;
        setLookupLoading(false);

        if (res.ok && res.data) {
          setLookupResult(res.data);
          const pkg = res.data.package;
          const canVerify = Boolean(
            res.data.status === "matched" && pkg && pkg.canVerify && pkg.verificationState === "verified",
          );

          if (canVerify && pkg) {
            playFeedbackTone("success", audioCtxRef);
            const rows = groupPackageItems(pkg);
            activePackageRef.current = pkg;
            groupedRowsRef.current = rows;

            // Drain any product scans queued while package was loading
            const queued = pendingScanQueueRef.current.splice(0);
            setQueuedCount(0);
            for (const queuedCode of queued) {
              applyProductScan(queuedCode, pkg, rows);
            }
          } else {
            // Package is blocked, ambiguous, already packed, or cancelled: discard queued scans
            pendingScanQueueRef.current = [];
            setQueuedCount(0);
            if (res.data.status === "conflict" || res.data.status === "ambiguous") {
              playFeedbackTone("error", audioCtxRef);
            }
          }
          return;
        }

        // Lookup failed: discard queued scans
        pendingScanQueueRef.current = [];
        setQueuedCount(0);
        setLookupResult(res.data ?? null);
        setLookupIsNetworkError(Boolean(res.isNetworkError));
        setLookupError(res.isNetworkError ? "Sunucuya ulaşılamadı." : (res.errorMessage ?? "Paket sorgusu başarısız oldu."));
        playFeedbackTone("error", audioCtxRef);
      } finally {
        lookupLoadingRef.current = false;
        setLookupLoading(false);
        focusScanInput();
      }
    },
    [applyProductScan, focusScanInput, gatewayUrl, isLiveMode, sessionToken],
  );

  const clearActivePackage = useCallback(() => {
    setLookupResult(null);
    setLookupError(null);
    setLookupIsNetworkError(false);
    setScanAlert(null);
    setInlineNotice(null);
    setJustCompleted(false);
    setScanProgress({});
    scanProgressRef.current = {};
    setTsoftStatusOverride(null);
    setTsoftMessage(null);
    autoCompleteTriggeredForRef.current = null;
    focusScanInput();
  }, [focusScanInput]);

  const requestSwitchToPackage = useCallback(
    (nextCode: string | null, nextChannelId?: string) => {
      const hasPartial = isPackable && totalScannedQty > 0;
      if (hasPartial) {
        setPendingSwitch({
          message: `Aktif pakette ${totalScannedQty}/${totalExpectedQty} ürün okutuldu. İlerleme silinip ${
            nextCode ? `"${nextCode}" paketine geçilsin mi?` : "paket bırakılsın mı?"
          }`,
          nextCode,
          nextChannelId,
        });
        focusScanInput();
        return;
      }
      if (nextCode) {
        void runLookup(nextCode, nextChannelId);
      } else {
        clearActivePackage();
      }
    },
    [clearActivePackage, focusScanInput, isPackable, runLookup, totalExpectedQty, totalScannedQty],
  );

  const handleConfirmSwitch = useCallback(() => {
    if (!pendingSwitch) return;
    const targetCode = pendingSwitch.nextCode;
    const targetChannel = pendingSwitch.nextChannelId;
    setPendingSwitch(null);
    if (targetCode) {
      void runLookup(targetCode, targetChannel);
    } else {
      clearActivePackage();
    }
  }, [clearActivePackage, pendingSwitch, runLookup]);

  const handleManualIncrement = useCallback(
    (row: GroupedWarehouseRow) => {
      if (!isPackable || !row.barcodeVerified || !row.normalizedBarcode || completing) return;
      const currentProgress = scanProgressRef.current;
      const existing = currentProgress[row.normalizedBarcode] ?? { barcodeQty: 0, manualQty: 0 };
      const currentTotal = existing.barcodeQty + existing.manualQty;
      if (currentTotal >= row.expectedQty) return;

      const nextEntry: ScanProgressEntry = {
        barcodeQty: existing.barcodeQty,
        manualQty: existing.manualQty + 1,
      };
      const nextProgress: Readonly<Record<string, ScanProgressEntry>> = {
        ...currentProgress,
        [row.normalizedBarcode]: nextEntry,
      };
      scanProgressRef.current = nextProgress;
      setScanProgress(nextProgress);
      setScanAlert(null);
      setInlineNotice(null);
      playFeedbackTone("success", audioCtxRef);
      focusScanInput();
    },
    [completing, focusScanInput, isPackable],
  );

  const handleRestartPackage = useCallback(() => {
    if (!isPackable || completing) return;
    setScanProgress({});
    scanProgressRef.current = {};
    autoCompleteTriggeredForRef.current = null;
    setPendingSwitch(null);
    setScanAlert(null);
    setInlineNotice("Okutmalar sıfırlandı. Ürünleri baştan okutabilirsiniz.");
    focusScanInput();
  }, [completing, focusScanInput, isPackable]);

  const handleCompletePacking = useCallback(async () => {
    if (!isLiveMode || !sessionToken || !activePackage || !isPackable || completingRef.current) return;

    const itemsPayload: WarehousePackCompleteItemInput[] = [];
    for (const row of groupedRows) {
      if (!row.barcodeVerified || !row.normalizedBarcode) continue;
      const entry = scanProgressRef.current[row.normalizedBarcode];
      if (!entry) continue;
      if (entry.barcodeQty > 0) {
        itemsPayload.push({
          barcode: row.normalizedBarcode,
          qty: entry.barcodeQty,
          source: "barcode",
        });
      }
      if (entry.manualQty > 0) {
        itemsPayload.push({
          barcode: row.normalizedBarcode,
          qty: entry.manualQty,
          source: "manual",
        });
      }
    }

    if (itemsPayload.length === 0) {
      setScanAlert({ kind: "missing_items", detail: "Paketlemeyi tamamlamak için tüm ürünleri okutun." });
      focusScanInput();
      return;
    }

    const requestPackageKey = activePackage.packageKey;
    completingRef.current = true;
    setCompleting(true);
    setScanAlert(null);
    setInlineNotice(null);
    setTsoftMessage(null);

    let nextQueuedPackageCode: string | null = null;

    const finalizeQueueOnSuccess = () => {
      const qDecision = resolveQueueAfterPackComplete(pendingScanQueueRef.current, true);
      pendingScanQueueRef.current = [...qDecision.remainingQueue];
      setQueuedCount(qDecision.remainingQueue.length);
      nextQueuedPackageCode = qDecision.nextPackageCode;
    };

    const finalizeQueueOnFailure = (fallbackText: string, alertKind: "error" | "retry_save" = "error") => {
      const qDecision = resolveQueueAfterPackComplete(pendingScanQueueRef.current, false);
      pendingScanQueueRef.current = [];
      setQueuedCount(0);
      if (shouldApplyPackageMutationResponse(requestPackageKey, activePackageRef.current?.packageKey)) {
        setScanAlert({
          kind: alertKind,
          detail: qDecision.warningMessage ? `${qDecision.warningMessage}. ${fallbackText}` : fallbackText,
        });
      }
    };

    try {
      const res = await apiWarehousePackComplete(gatewayUrl, sessionToken, {
        packageKey: requestPackageKey,
        items: itemsPayload,
      });

      if (res.ok && res.data) {
        const data = res.data;
        const isStillActive = shouldApplyPackageMutationResponse(requestPackageKey, activePackageRef.current?.packageKey);
        if (isStillActive) {
          playFeedbackTone("success", audioCtxRef);
          setTsoftStatusOverride(data.tsoftSyncStatus);
          setTsoftMessage(data.tsoftSyncMessage ?? null);
          setJustCompleted(true);
          setLookupResult((prev) => {
            if (!prev || !prev.package || prev.package.packageKey !== requestPackageKey) return prev;
            return {
              ...prev,
              package: {
                ...prev.package,
                boardTab: "done",
                packedAt: data.packedAt,
                manualCount: data.manualCount,
                tsoftSyncStatus: data.tsoftSyncStatus,
                canVerify: false,
                verificationState: "already_packed",
              },
            };
          });
          finalizeQueueOnSuccess();
        }
        void loadStatusAndOverview(false);
        return;
      }

      // Network / timeout error: preserve ALL scanned counts and verify server state via forceRefresh lookup
      if (res.isNetworkError) {
        if (shouldApplyPackageMutationResponse(requestPackageKey, activePackageRef.current?.packageKey)) {
          playFeedbackTone("error", audioCtxRef);
          setInlineNotice("Bağlantı koptu. Okutmalar korundu, sunucu kontrol ediliyor...");
        }

        let verifyRes: Awaited<ReturnType<typeof apiWarehouseLookup>> | null = null;
        try {
          verifyRes = await apiWarehouseLookup(gatewayUrl, sessionToken, {
            code: requestPackageKey,
            channelId: activePackage.channelId,
            forceRefresh: true,
          });
        } finally {
          if (shouldApplyPackageMutationResponse(requestPackageKey, activePackageRef.current?.packageKey)) {
            setInlineNotice(null);
          }
        }

        const isStillActive = shouldApplyPackageMutationResponse(requestPackageKey, activePackageRef.current?.packageKey);
        if (verifyRes?.ok && verifyRes.data?.package) {
          const verifiedPkg = verifyRes.data.package;
          if (verifiedPkg.boardTab === "done" || verifiedPkg.packedAt) {
            if (isStillActive) {
              playFeedbackTone("success", audioCtxRef);
              setLookupResult(verifyRes.data);
              setTsoftStatusOverride(verifiedPkg.tsoftSyncStatus ?? "none");
              setJustCompleted(true);
              finalizeQueueOnSuccess();
            }
            void loadStatusAndOverview(false);
          } else {
            finalizeQueueOnFailure(
              "Kayıt sunucuda oluşmadı. Okutmalar korundu, Tamamla düğmesine tekrar basın.",
              "retry_save",
            );
          }
        } else {
          finalizeQueueOnFailure(
            "Sunucuya ulaşılamıyor. Okutmalar korundu, bağlantı gelince tekrar deneyin.",
            "retry_save",
          );
        }
        return;
      }

      // Non-network rejection (409 conflict, cancelled, mismatch, etc.) — preserve scanned counts, clear queued scans
      playFeedbackTone("error", audioCtxRef);
      finalizeQueueOnFailure(res.errorMessage ?? "Paketleme tamamlanamadı.", "error");
    } finally {
      completingRef.current = false;
      setCompleting(false);
      if (nextQueuedPackageCode) {
        void runLookup(nextQueuedPackageCode);
      } else {
        focusScanInput();
      }
    }
  }, [activePackage, focusScanInput, gatewayUrl, groupedRows, isLiveMode, isPackable, loadStatusAndOverview, runLookup, sessionToken]);

  // Optional auto-complete trigger (persisted in localStorage, default OFF)
  useEffect(() => {
    if (!autoComplete || !isPackable || !activePackage || !allItemsMatched || completing) return;
    if (autoCompleteTriggeredForRef.current === activePackage.packageKey) return;
    autoCompleteTriggeredForRef.current = activePackage.packageKey;
    void handleCompletePacking();
  }, [activePackage, allItemsMatched, autoComplete, completing, handleCompletePacking, isPackable]);

  const handleTsoftRetry = useCallback(async () => {
    if (!isLiveMode || !sessionToken || !activePackage || tsoftRetrying) return;
    const requestPackageKey = activePackage.packageKey;
    setTsoftRetrying(true);
    setTsoftMessage(null);
    try {
      const res = await apiWarehouseTsoftRetry(gatewayUrl, sessionToken, requestPackageKey);
      if (!shouldApplyPackageMutationResponse(requestPackageKey, activePackageRef.current?.packageKey)) {
        return;
      }
      if (res.ok && res.data) {
        const nextStatus = res.data.tsoftSyncStatus;
        setTsoftStatusOverride(nextStatus);
        setTsoftMessage(res.data.message);
        setLookupResult((prev) => {
          if (!prev || !prev.package || prev.package.packageKey !== requestPackageKey) return prev;
          return {
            ...prev,
            package: {
              ...prev.package,
              tsoftSyncStatus: nextStatus,
            },
          };
        });
        playFeedbackTone(nextStatus === "synced" || nextStatus === "skipped" ? "success" : "error", audioCtxRef);
        setInlineNotice(res.data.message);
      } else {
        playFeedbackTone("error", audioCtxRef);
        setTsoftMessage(res.errorMessage ?? "T-Soft tekrar gönderimi başarısız oldu.");
      }
    } finally {
      setTsoftRetrying(false);
      focusScanInput();
    }
  }, [activePackage, focusScanInput, gatewayUrl, isLiveMode, sessionToken, tsoftRetrying]);

  const processScanValue = useCallback(
    (rawValue: string) => {
      const raw = rawValue.trim();
      setScanInput("");
      focusScanInput();

      const productNormalizedBarcodes = groupedRowsRef.current
        .filter((r) => r.barcodeVerified && r.normalizedBarcode)
        .map((r) => r.normalizedBarcode);

      const decision = classifyWarehouseScan({
        rawCode: raw,
        lookupLoading: lookupLoadingRef.current,
        completing: completingRef.current,
        isPackable,
        activePackage,
        productNormalizedBarcodes,
      });

      if (decision.action === "ignore") return;

      if (decision.action === "queue") {
        pendingScanQueueRef.current.push(decision.code);
        setQueuedCount(pendingScanQueueRef.current.length);
        return;
      }

      // Clear previous red alert on next active scan
      setScanAlert(null);

      if (decision.action === "already_open") {
        setInlineNotice(decision.message);
        return;
      }

      if (decision.action === "switch_package") {
        requestSwitchToPackage(decision.code);
        return;
      }

      if (decision.action === "product_scan") {
        applyProductScan(decision.code);
        return;
      }

      void runLookup(decision.code);
    },
    [activePackage, applyProductScan, focusScanInput, isPackable, requestSwitchToPackage, runLookup],
  );

  const handleScanSubmit = (e: FormEvent) => {
    e.preventDefault();
    processScanValue(scanInput);
  };

  const handleScanKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Tab" && shouldHandleScanInputTab(scanInput)) {
      e.preventDefault();
      processScanValue(scanInput);
    }
  };

  const isHealthy = health?.status === "healthy" && health.ordersHubConnected;
  const overviewWarnings = overview?.warnings ?? [];
  const lookupWarnings = lookupResult?.warnings ?? [];
  const allStoreWarnings = [...overviewWarnings, ...lookupWarnings];
  const hasDisconnectedWarning = allStoreWarnings.length > 0;

  const bannerState = useMemo(
    () =>
      resolveWarehouseBannerState({
        lookupLoading,
        completing,
        justCompleted,
        scanAlert,
        lookupStatus: lookupResult?.status ?? null,
        lookupError,
        lookupIsNetworkError,
        lookupMessage: lookupResult?.message ?? null,
        verificationState: activePackage?.verificationState ?? null,
        conflictReason: activePackage?.conflictReason ?? null,
        isPackable,
        allItemsMatched,
        totalScannedQty,
        totalExpectedQty,
      }),
    [
      activePackage?.conflictReason,
      activePackage?.verificationState,
      allItemsMatched,
      completing,
      isPackable,
      justCompleted,
      lookupError,
      lookupIsNetworkError,
      lookupLoading,
      lookupResult?.message,
      lookupResult?.status,
      scanAlert,
      totalExpectedQty,
      totalScannedQty,
    ],
  );

  const allSkus = useMemo(() => {
    const set = new Set<string>();
    for (const row of groupedRows) {
      for (const sku of row.skus) {
        if (sku) set.add(sku);
      }
    }
    return Array.from(set);
  }, [groupedRows]);

  return (
    <div className="warehouse-page">
      {/* a) Slim top bar */}
      <div className="warehouse-topbar">
        <div className="warehouse-topbar-left">
          <span className={`warehouse-conn-pill ${isHealthy ? "is-online" : "is-offline"}`}>
            <span className="warehouse-conn-dot" />
            {loadingOverview ? "Kontrol..." : isHealthy ? "Bağlı" : "Bağlantı yok"}
          </span>
          <span className="warehouse-top-stat">
            Bekleyen: <strong>{overview ? overview.counts.pending : "—"}</strong>
          </span>
          <span className="warehouse-top-stat">
            Paketlenen: <strong>{overview ? overview.counts.done : "—"}</strong>
          </span>
          {hasDisconnectedWarning && (
            <span className="warehouse-top-warn" title={allStoreWarnings.join(" | ")}>
              Mağaza uyarısı ({allStoreWarnings.length})
            </span>
          )}
        </div>
        <div className="warehouse-topbar-right">
          <button
            type="button"
            className="warehouse-details-btn"
            aria-expanded={detailsOpen}
            onClick={() => {
              setDetailsOpen((prev) => !prev);
              focusScanInput();
            }}
          >
            {detailsOpen ? "Ayrıntıyı gizle" : "Ayrıntı"}
          </button>
        </div>
      </div>

      {/* Collapsible Details Panel (default closed) */}
      {detailsOpen && (
        <div className="warehouse-details-panel">
          <div className="warehouse-details-row">
            <div>
              <strong>Servis:</strong> <code>{health?.service ?? "omni-commerce-warehouse-hub"}</code>
              {overview?.fetchedAt
                ? ` · Son güncelleme: ${new Date(overview.fetchedAt).toLocaleTimeString("tr-TR")}`
                : ""}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <label className="warehouse-details-toggle">
                <input
                  type="checkbox"
                  checked={autoComplete}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setAutoComplete(next);
                    saveAutoCompletePref(next);
                    focusScanInput();
                  }}
                />
                <span>Otomatik tamamla</span>
              </label>
              <button
                type="button"
                className="warehouse-details-btn"
                disabled={loadingOverview || !isLiveMode}
                onClick={() => void loadStatusAndOverview(true)}
              >
                {loadingOverview ? "Yenileniyor..." : "Bağlantıyı Yenile"}
              </button>
            </div>
          </div>

          <div className="warehouse-details-grid">
            <div>
              <strong>Hatalı Okutma:</strong> {overview ? overview.counts.errors : "—"}
            </div>
            <div>
              <strong>İptal Edilen:</strong> {overview ? overview.counts.cancelled : "—"}
            </div>
            {activePackage && (
              <>
                <div>
                  <strong>Takip No:</strong> <code>{activePackage.trackingNumber || "—"}</code>
                </div>
                <div>
                  <strong>Paket Barkodu:</strong> <code>{activePackage.shipmentPackageId || "—"}</code>
                </div>
                <div>
                  <strong>Desi:</strong> {activePackage.desi}
                </div>
                <div>
                  <strong>Eşleşme Türü:</strong>{" "}
                  {lookupResult?.matchType ? MATCH_TYPE_LABELS[lookupResult.matchType] : "—"}
                </div>
                <div>
                  <strong>SKU:</strong> <code>{allSkus.join(", ") || "—"}</code>
                </div>
                <div style={{ gridColumn: "1 / -1", wordBreak: "break-all" }}>
                  <strong>packageKey:</strong> <code>{activePackage.packageKey}</code>
                </div>
              </>
            )}
          </div>

          {overviewError && <div className="warehouse-details-err">{overviewError}</div>}

          {allStoreWarnings.length > 0 && (
            <div className="warehouse-details-warn">
              <strong>Mağaza Uyarıları:</strong>
              <ul>
                {allStoreWarnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* b) Large Guidance Banner */}
      <div className={`warehouse-banner tone-${bannerState.tone}`} role="status" aria-live="polite">
        <div className="warehouse-banner-copy">
          <h2 className="warehouse-banner-title">{bannerState.title}</h2>
          {bannerState.subtitle && <p className="warehouse-banner-sub">{bannerState.subtitle}</p>}
        </div>
        {scanAlert?.kind === "wrong_product" && scanAlert.unrecognizedCode && (
          <button
            type="button"
            className="warehouse-banner-action"
            onClick={() => requestSwitchToPackage(scanAlert.unrecognizedCode ?? null)}
          >
            Yeni paket olarak aç
          </button>
        )}
      </div>

      {/* c) Scan Input (no submit button; Enter & non-empty Tab submit; NEVER disabled) */}
      <form className="warehouse-scan-form" onSubmit={handleScanSubmit}>
        <input
          ref={scanInputRef}
          type="text"
          className="warehouse-scan-input"
          value={scanInput}
          onChange={(e) => setScanInput(e.target.value)}
          onKeyDown={handleScanKeyDown}
          placeholder={isPackable ? "Ürün barkodunu okutun..." : "Paket barkodunu okutun..."}
          autoComplete="off"
        />
      </form>

      {queuedCount > 0 && (
        <div className="warehouse-inline-notice is-info">
          <span>Sırada bekleyen {queuedCount} okutma var.</span>
        </div>
      )}

      {inlineNotice && (
        <div className="warehouse-inline-notice is-info">
          <span>{inlineNotice}</span>
        </div>
      )}

      {/* In-screen confirmation when leaving a partially scanned package (NO window.confirm) */}
      {pendingSwitch && (
        <div className="warehouse-confirm-box" role="alertdialog" aria-label="Paket değişim onayı">
          <span className="warehouse-confirm-text">{pendingSwitch.message}</span>
          <div className="warehouse-confirm-actions">
            <button type="button" className="btn btn-primary" onClick={handleConfirmSwitch}>
              Evet, devam et
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                setPendingSwitch(null);
                focusScanInput();
              }}
            >
              Vazgeç
            </button>
          </div>
        </div>
      )}

      {/* d) Order Strip */}
      {activePackage && (
        <div className="warehouse-order-bar">
          <div className="warehouse-order-main">
            <span className="warehouse-order-code">{activePackage.orderCode}</span>
            <span className="warehouse-order-meta">
              {activePackage.channelLabel} · {activePackage.cargo || "—"}
            </span>
          </div>
          <div className="warehouse-order-badges">
            {!activePackage.labelPrinted && (
              <span className="warehouse-label-warn">Kargo etiketi basılmamış</span>
            )}
            {effectiveTsoftStatus === "skipped" && (
              <span className="warehouse-tsoft-pill">T-Soft Durumu: Değiştirilmedi</span>
            )}
          </div>
        </div>
      )}

      {/* Always-visible T-Soft Retry Bar when sync failed or stayed pending */}
      {activePackage && showTsoftRetry && (
        <div className={`warehouse-tsoft-retry-bar ${effectiveTsoftStatus === "failed" ? "is-failed" : ""}`}>
          <span>
            {tsoftMessage ??
              (effectiveTsoftStatus === "pending"
                ? "T-Soft durumu beklemede kaldı."
                : "T-Soft durumu güncellenemedi.")}
          </span>
          <button
            type="button"
            className="btn btn-primary"
            disabled={tsoftRetrying}
            onClick={() => void handleTsoftRetry()}
          >
            {tsoftRetrying ? "Gönderiliyor..." : "Tekrar gönder"}
          </button>
        </div>
      )}

      {/* e) Scrollable Product Rows (or Ambiguous Package Selection Rows) */}
      <div className="warehouse-items-scroll">
        {lookupResult?.status === "ambiguous" &&
          lookupResult.candidates.map((cand) => (
            <div key={cand.packageKey} className="warehouse-candidate-row">
              <div className="warehouse-candidate-info">
                <div className="warehouse-candidate-code">{cand.orderCode}</div>
                <div className="warehouse-candidate-meta">
                  {cand.channelLabel} · {cand.cargo || "—"}
                </div>
              </div>
              <button
                type="button"
                className="warehouse-btn"
                disabled={lookupLoading}
                onClick={() => void runLookup(cand.packageKey, cand.channelId)}
              >
                Bu paketi seç
              </button>
            </div>
          ))}

        {activePackage &&
          orderedRows.map((row) => {
            const entry = row.normalizedBarcode ? scanProgress[row.normalizedBarcode] : undefined;
            const barcodeQty = entry?.barcodeQty ?? 0;
            const manualQty = entry?.manualQty ?? 0;
            const scannedQty = barcodeQty + manualQty;
            const displayScanned = activePackage.boardTab === "done" ? row.expectedQty : scannedQty;
            const isRowDone = isPackable && row.barcodeVerified && scannedQty >= row.expectedQty;

            return (
              <div key={row.key} className={`warehouse-item-row ${isRowDone ? "is-done" : ""}`}>
                <div className="warehouse-item-info">
                  <div className="warehouse-item-name">{row.productNames.join(" / ")}</div>
                  <div className="warehouse-item-meta">
                    {row.variants.length > 0 && <span>{row.variants.join(", ")}</span>}
                    {row.barcodeVerified ? (
                      <span className="warehouse-item-barcode">{row.displayBarcode || row.normalizedBarcode}</span>
                    ) : (
                      <span className="warehouse-item-missing">Barkod eksik</span>
                    )}
                    {manualQty > 0 && (
                      <span className="warehouse-item-manual-badge">Barkodsuz: {manualQty}</span>
                    )}
                  </div>
                </div>

                <div className="warehouse-item-right">
                  {isPackable && row.barcodeVerified && scannedQty < row.expectedQty && (
                    <button
                      type="button"
                      className="warehouse-manual-btn"
                      disabled={completing}
                      onClick={() => handleManualIncrement(row)}
                    >
                      Barkodsuz
                    </button>
                  )}
                  <div className="warehouse-item-count">
                    {displayScanned} / {row.expectedQty}
                  </div>
                </div>
              </div>
            );
          })}
      </div>

      {/* f) Bottom Fixed Action Bar */}
      <div className="warehouse-footer">
        <button
          type="button"
          className="warehouse-btn"
          disabled={completing || (!activePackage && lookupResult?.status !== "ambiguous")}
          onClick={() => requestSwitchToPackage(null)}
        >
          Paketi bırak
        </button>
        <button
          type="button"
          className="warehouse-btn"
          disabled={!isPackable || completing || totalScannedQty === 0}
          onClick={handleRestartPackage}
        >
          Baştan başlat
        </button>
        <button
          type="button"
          className="warehouse-btn warehouse-btn-primary"
          disabled={!isPackable || !allItemsMatched || completing}
          onClick={() => void handleCompletePacking()}
        >
          {completing ? "Kaydediliyor..." : "Tamamla"}
        </button>
      </div>
    </div>
  );
}
