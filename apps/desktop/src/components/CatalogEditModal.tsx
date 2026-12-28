import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { sanitizeRichHtml } from "../utils/htmlSanitizer";
import type {
  CatalogCategoryNode,
  CatalogFilterItem,
  CatalogImageItem,
  ErpGroupedModelRow,
  StorefrontAssignedFilter,
  StorefrontConnectionSummary,
  StorefrontCustomerGroup,
  StorefrontFilterGroup,
  StorefrontPushResultsMap,
  StorefrontPushStepResult,
  StorefrontRelatedProduct,
} from "@omni-commerce/shared-contracts";
import {
  apiConnectCheckStorefrontSlug,
  apiConnectGetCatalogModel,
  apiConnectGetLiveStorefrontProduct,
  apiConnectListCategories,
  apiConnectPullStorefrontCategories,
  apiConnectPushStorefrontModel,
  apiConnectSaveCatalogModel,
  apiConnectSearchStorefrontProducts,
  apiConnectSuggestCategories,
  apiConnectSuggestDescription,
  type StorefrontSlugCheckResult,
} from "../utils/api";

interface CatalogEditModalProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string;
  readonly model: ErpGroupedModelRow;
  readonly storefront?: StorefrontConnectionSummary | undefined;
  readonly onClose: () => void;
  readonly onSaved: (message: string) => void;
  readonly onUpdated?: (message: string) => void;
}

interface SaveLogEntry {
  readonly ok: boolean;
  readonly status: "success" | "partial" | "error";
  readonly timestamp: string;
  readonly summary: string;
  readonly errors: readonly string[];
  readonly results?: StorefrontPushResultsMap;
  readonly rawJson: Record<string, unknown>;
}

interface SuggestedCategory {
  readonly categoryId: string;
  readonly name: string;
  readonly fullPath: string;
  readonly score: number;
  readonly reason: string;
}

function resolveDealerGroupsForModal(
  storefront: StorefrontConnectionSummary | undefined,
): readonly StorefrontCustomerGroup[] {
  if (!storefront || storefront.customerGroups.length === 0) return [];
  if (storefront.defaultDealerGroupId) {
    const exact = storefront.customerGroups.find((g) => g.id === storefront.defaultDealerGroupId);
    if (exact) return [exact];
  }
  const dealerMatches = storefront.customerGroups.filter((g) =>
    g.name.toLocaleLowerCase("tr").includes("bayi"),
  );
  if (dealerMatches.length === 1) return dealerMatches;
  if (dealerMatches.length > 1) {
    // Prefer the most specific / newest dealer group (e.g. "Bayi Yeni" over generic "Bayi")
    const specific = [...dealerMatches].sort((a, b) => Number(b.id) - Number(a.id))[0];
    return specific ? [specific] : dealerMatches;
  }
  return storefront.customerGroups;
}

function isUsableLocalDescription(raw: string): boolean {
  const plain = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .trim();
  if (!plain) return false;
  if (/^\d{1,6}$/.test(plain)) return false;
  return true;
}

interface StorefrontImageProps {
  readonly url: string;
  readonly fallbackUrl?: string | undefined;
  readonly alt: string;
  readonly gatewayUrl: string;
  readonly sessionToken: string;
  readonly storefrontId?: string | undefined;
}

function StorefrontImage({ url, fallbackUrl, alt, gatewayUrl, sessionToken, storefrontId }: StorefrontImageProps) {
  const [src, setSrc] = useState<string>(url);
  const [failed, setFailed] = useState<boolean>(false);
  const blobUrlRef = useRef<string | null>(null);
  const attemptRef = useRef<number>(0);
  const retryTimerRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    attemptRef.current = 0;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setSrc(url);
    setFailed(false);
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, [url]);

  async function tryProxyFetch(targetUrl: string): Promise<boolean> {
    if (!storefrontId || !/^https?:\/\//i.test(targetUrl)) return false;
    try {
      const base = gatewayUrl.replace(/\/+$/, "");
      const proxyUrl = `${base}/api/v1/connect/storefronts/${encodeURIComponent(storefrontId)}/image-proxy?url=${encodeURIComponent(targetUrl)}`;
      const res = await fetch(proxyUrl, {
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      if (!res.ok) return false;
      const blob = await res.blob();
      if (!blob.type.startsWith("image/") || blob.size === 0) return false;
      if (!mountedRef.current) return true;
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      const objUrl = URL.createObjectURL(blob);
      blobUrlRef.current = objUrl;
      setFailed(false);
      setSrc(objUrl);
      return true;
    } catch {
      return false;
    }
  }

  async function handleError(): Promise<void> {
    if (!/^https?:\/\//i.test(url)) {
      if (fallbackUrl && src !== fallbackUrl) {
        setSrc(fallbackUrl);
        return;
      }
      setFailed(true);
      return;
    }

    const attempt = attemptRef.current;
    attemptRef.current += 1;

    // Show local preview immediately if available while CDN finishes processing
    if (fallbackUrl && src !== fallbackUrl) {
      setSrc(fallbackUrl);
    }

    // Attempt 0: try proxy immediately (handles Referer/hotlink protection)
    if (attempt === 0) {
      const ok = await tryProxyFetch(url);
      if (ok || !mountedRef.current) return;
    }

    // Retries 1..3: wait for newly uploaded image to propagate on T-Soft CDN
    const delays = [1500, 2500, 4000];
    if (attempt < delays.length) {
      const delayMs = delays[attempt] ?? 2000;
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return;
        const sep = url.includes("?") ? "&" : "?";
        const busted = `${url}${sep}_r=${Date.now()}`;
        void tryProxyFetch(busted).then((ok) => {
          if (!ok && mountedRef.current) {
            if (!fallbackUrl) {
              setSrc(busted);
            } else {
              void handleError();
            }
          }
        });
      }, delayMs);
      return;
    }

    if (!fallbackUrl) {
      setFailed(true);
    }
  }

  if (failed) {
    return (
      <div
        style={{
          width: "100%",
          height: "112px",
          borderRadius: "6px",
          background: "var(--bg-muted, #f3f4f6)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: "11px",
          color: "var(--text-muted)",
          textAlign: "center",
          padding: "6px",
        }}
      >
        Görsel yüklenemedi
      </div>
    );
  }

  return <img src={src} alt={alt} onError={() => void handleError()} />;
}

export function CatalogEditModal({
  gatewayUrl,
  sessionToken,
  model,
  storefront,
  onClose,
  onSaved,
  onUpdated,
}: CatalogEditModalProps) {
  const [loading, setLoading] = useState<boolean>(true);
  const [liveLoading, setLiveLoading] = useState<boolean>(false);
  const [initialLoading, setInitialLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const localPreviewByIdRef = useRef<Map<string, string>>(new Map());
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const [customTitle, setCustomTitle] = useState<string>(model.customTitle || model.productName || model.productCode);
  const [desi, setDesi] = useState<number>(0);
  const [isPublished, setIsPublished] = useState<boolean>(model.isPublished);
  const [descriptionHtml, setDescriptionHtml] = useState<string>("");
  const [showHtmlSource, setShowHtmlSource] = useState<boolean>(false);
  const editorRef = useRef<HTMLDivElement | null>(null);

  // Images
  const [images, setImages] = useState<readonly CatalogImageItem[]>([]);

  // Categories
  const [categories, setCategories] = useState<readonly CatalogCategoryNode[]>([]);
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<readonly string[]>([]);
  const [primaryCategoryId, setPrimaryCategoryId] = useState<string>("");
  const primaryCategoryNode = useMemo(
    () => (primaryCategoryId ? categories.find((cat) => cat.categoryId === primaryCategoryId) ?? null : null),
    [categories, primaryCategoryId],
  );
  const [categoryDrawerOpen, setCategoryDrawerOpen] = useState<boolean>(false);
  const [categorySearch, setCategorySearch] = useState<string>("");
  const [onlySelectedCats, setOnlySelectedCats] = useState<boolean>(false);
  const [expandOverrides, setExpandOverrides] = useState<Record<string, boolean>>({});
  const [refreshingCats, setRefreshingCats] = useState<boolean>(false);
  const [suggestions, setSuggestions] = useState<readonly SuggestedCategory[]>([]);
  const [suggestingCats, setSuggestingCats] = useState<boolean>(false);
  const [suggestingDesc, setSuggestingDesc] = useState<boolean>(false);

  // Accordions: SEO, Related, Filters
  const [seoOpen, setSeoOpen] = useState<boolean>(false);
  const [seoTitle, setSeoTitle] = useState<string>("");
  const [seoDescription, setSeoDescription] = useState<string>("");
  const [seoSlug, setSeoSlug] = useState<string>("");
  const [slugChecking, setSlugChecking] = useState<boolean>(false);
  const [slugCheckResult, setSlugCheckResult] = useState<StorefrontSlugCheckResult | null>(null);

  const slugifySeoLink = useCallback((raw: string): string => {
    const trMap: Record<string, string> = {
      ç: "c",
      Ç: "c",
      ğ: "g",
      Ğ: "g",
      ı: "i",
      İ: "i",
      I: "i",
      ö: "o",
      Ö: "o",
      ş: "s",
      Ş: "s",
      ü: "u",
      Ü: "u",
    };
    return raw
      .trim()
      .replace(/^\/+/, "")
      .replace(/[çÇğĞıİIöÖşŞüÜ]/g, (ch) => trMap[ch] ?? ch)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
  }, []);

  const trimmedSeoSlug = seoSlug.trim();
  const isSeoSlugFormatValid = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(trimmedSeoSlug);



  // Related Products (rich cards + search + auto-match)
  const [relatedOpen, setRelatedOpen] = useState<boolean>(false);
  const [relatedItems, setRelatedItems] = useState<readonly StorefrontRelatedProduct[]>([]);
  const [relatedSearchQuery, setRelatedSearchQuery] = useState<string>("");
  const [relatedSearchResults, setRelatedSearchResults] = useState<readonly StorefrontRelatedProduct[]>([]);
  const [searchingRelated, setSearchingRelated] = useState<boolean>(false);
  const [pushRelated, setPushRelated] = useState<boolean>(false);
  const [crossRelate, setCrossRelate] = useState<boolean>(true);

  // Storefront Product Filters
  const [filtersOpen, setFiltersOpen] = useState<boolean>(false);
  const [filters, setFilters] = useState<readonly CatalogFilterItem[]>([]);
  const [filterKeyInput, setFilterKeyInput] = useState<string>("");
  const [filterValInput, setFilterValInput] = useState<string>("");
  const [tsoftFilterGroups, setTsoftFilterGroups] = useState<readonly StorefrontFilterGroup[]>([]);
  const [assignedFiltersMap, setAssignedFiltersMap] = useState<Record<string, readonly string[]>>({});
  const [assignedDecimalMap, setAssignedDecimalMap] = useState<Record<string, string>>({});
  const [visibleFilterGroupIds, setVisibleFilterGroupIds] = useState<readonly string[]>([]);
  const [filterPickerOpen, setFilterPickerOpen] = useState<boolean>(false);
  const [filterPickerSearch, setFilterPickerSearch] = useState<string>("");
  const [refreshingFilters, setRefreshingFilters] = useState<boolean>(false);
  const initialFilterGroupIdsRef = useRef<Set<string>>(new Set());
  const [filterGroupSearch, setFilterGroupSearch] = useState<Record<string, string>>({});
  const [pushFilters, setPushFilters] = useState<boolean>(false);

  // Dealer / Special Group Price (filtered to single configured dealer group)
  const visibleDealerGroups = useMemo(() => resolveDealerGroupsForModal(storefront), [storefront]);
  const defaultDealerId = visibleDealerGroups[0]?.id ?? "";
  const [dealerGroupCode, setDealerGroupCode] = useState<string>(defaultDealerId);
  const [dealerPriceText, setDealerPriceText] = useState<string>("");
  const [dealerActive, setDealerActive] = useState<boolean>(model.dealerMinor > 0 ? model.dealerActive : false);
  const hasAppDealerSettingRef = useRef<boolean>(false);

  // Outbox / Storefront Push Flags
  const [pushImages, setPushImages] = useState<boolean>(false);
  const [pushCategories, setPushCategories] = useState<boolean>(false);
  const [pushStockPrices, setPushStockPrices] = useState<boolean>(false);
  const [pushDealerPrice, setPushDealerPrice] = useState<boolean>(false);

  // Save / Push Activity Log Panel
  const [saveLog, setSaveLog] = useState<SaveLogEntry | null>(null);
  const [logExpanded, setLogExpanded] = useState<boolean>(false);
  const [logCopied, setLogCopied] = useState<boolean>(false);

  const [resolvedExternalId, setResolvedExternalId] = useState<string>(model.externalProductId ?? "");

  const handleCheckSeoSlug = useCallback(async (overrideRaw?: string): Promise<void> => {
    const source = (overrideRaw ?? seoSlug).trim() || customTitle.trim() || model.productName || model.productCode;
    const normalized = slugifySeoLink(source);
    if (!normalized) {
      setSlugCheckResult({
        normalizedSlug: "",
        formatValid: false,
        available: false,
        checkedLive: false,
        message: "Geçerli bir SEO linki girin veya ürün başlığı yazın.",
      });
      return;
    }
    if (normalized !== seoSlug) {
      setSeoSlug(normalized);
    }
    if (!storefront) {
      setSlugCheckResult({
        normalizedSlug: normalized,
        formatValid: true,
        available: true,
        checkedLive: false,
        message: "Geçerli link formatı",
      });
      return;
    }
    setSlugChecking(true);
    try {
      const res = await apiConnectCheckStorefrontSlug(
        gatewayUrl,
        sessionToken,
        storefront.id,
        normalized,
        model.groupKey,
        resolvedExternalId || model.externalProductId,
      );
      if (!res.ok || !res.data) {
        setSlugCheckResult({
          normalizedSlug: normalized,
          formatValid: true,
          available: true,
          checkedLive: false,
          message: res.errorMessage ?? "Geçerli link formatı (canlı kontrol yapılamadı)",
        });
        return;
      }
      if (res.data.normalizedSlug && res.data.normalizedSlug !== normalized) {
        setSeoSlug(res.data.normalizedSlug);
      }
      setSlugCheckResult(res.data);
    } finally {
      setSlugChecking(false);
    }
  }, [
    customTitle,
    gatewayUrl,
    model.externalProductId,
    model.groupKey,
    model.productCode,
    model.productName,
    resolvedExternalId,
    seoSlug,
    sessionToken,
    slugifySeoLink,
    storefront,
  ]);

  const hydrateLiveStorefront = useCallback(async () => {
    if (!storefront) return;
    setLiveLoading(true);
    try {
      const liveRes = await apiConnectGetLiveStorefrontProduct(
        gatewayUrl,
        sessionToken,
        storefront.id,
        model.externalProductId || "resolve",
        {
          connectionId: model.connectionId,
          groupKey: model.groupKey,
          productCode: model.productCode,
          colorCode: model.colorCode,
        },
      );
      if (!liveRes.ok || !liveRes.data) return;
      const live = liveRes.data;
      if (live.externalProductId) {
        setResolvedExternalId(live.externalProductId);
      }
      if (live.name) {
        setCustomTitle((prev) => (!prev || prev === model.productName ? live.name : prev));
      }

      if (live.descriptionHtml && isUsableLocalDescription(live.descriptionHtml)) {
        setDescriptionHtml(live.descriptionHtml);
      }
      if (live.desi > 0) {
        setDesi((prev) => (prev > 0 ? prev : live.desi));
      }
      const usableLiveImages = live.images.filter(
        (img) =>
          Boolean(img.url?.trim()) &&
          !/no-?image|resim-?yok|gorsel-?yok|urun-gorseli|yakinda|hazirlaniyor|placeholder|\/default\.(jpg|jpeg|png|webp)/i.test(
            img.url,
          ),
      );
      if (usableLiveImages.length > 0) {
        setImages(usableLiveImages);
      }
      if (live.categoryIds.length > 1) {
        const nextCats = live.primaryCategoryId
          ? Array.from(new Set([live.primaryCategoryId, ...live.categoryIds]))
          : live.categoryIds;
        setSelectedCategoryIds(nextCats);
      } else if (live.categoryIds.length === 1) {
        setSelectedCategoryIds((prev) => {
          if (prev.length === 0 || prev.length >= 25) return live.categoryIds;
          return Array.from(new Set([...prev, ...live.categoryIds]));
        });
      }
      if (live.primaryCategoryId) {
        setPrimaryCategoryId(live.primaryCategoryId);
      }
      if (live.seoTitle) setSeoTitle((prev) => prev || live.seoTitle);
      if (live.seoDescription) setSeoDescription((prev) => prev || live.seoDescription);
      if (live.slug) setSeoSlug((prev) => prev || live.slug);
      if (live.dealerPrice !== undefined && live.dealerPrice > 0) {
        setDealerPriceText((prev) => (prev ? prev : live.dealerPrice!.toFixed(2)));
      }
      if (live.dealerActive !== undefined) {
        setDealerActive(model.dealerMinor > 0 ? live.dealerActive : false);
      }

      if (live.relatedProducts.length > 0) {
        setRelatedItems(live.relatedProducts);
      }
      if (live.filterGroups.length > 0) {
        setTsoftFilterGroups(live.filterGroups);
      }
      const nextMap: Record<string, readonly string[]> = {};
      const nextDecimals: Record<string, string> = {};
      const initGroups = new Set<string>();
      const initialVisible: string[] = [];
      for (const af of live.assignedFilters) {
        nextMap[af.groupId] = af.optionIds;
        if (af.decimalValue) {
          nextDecimals[af.groupId] = af.decimalValue;
        }
        if (af.optionIds.length > 0 || (af.decimalValue && af.decimalValue.trim().length > 0)) {
          initGroups.add(af.groupId);
          initialVisible.push(af.groupId);
        }
      }
      initialFilterGroupIdsRef.current = initGroups;
      setAssignedFiltersMap(nextMap);
      setAssignedDecimalMap(nextDecimals);
      setVisibleFilterGroupIds(initialVisible);
    } finally {
      setLiveLoading(false);
    }
  }, [
    gatewayUrl,
    model.colorCode,
    model.connectionId,
    model.externalProductId,
    model.groupKey,
    model.productCode,
    model.productName,
    sessionToken,
    storefront,
  ]);

  const handleRefreshFilters = useCallback(async () => {
    if (!storefront) return;
    setRefreshingFilters(true);
    try {
      const liveRes = await apiConnectGetLiveStorefrontProduct(
        gatewayUrl,
        sessionToken,
        storefront.id,
        resolvedExternalId || model.externalProductId || "resolve",
        {
          connectionId: model.connectionId,
          groupKey: model.groupKey,
          productCode: model.productCode,
          colorCode: model.colorCode,
        },
      );
      if (!liveRes.ok || !liveRes.data) return;
      const live = liveRes.data;
      if (live.filterGroups.length > 0) {
        setTsoftFilterGroups(live.filterGroups);
      }
      const nextMap: Record<string, readonly string[]> = {};
      const nextDecimals: Record<string, string> = {};
      const initGroups = new Set<string>();
      const liveAssignedIds: string[] = [];
      for (const af of live.assignedFilters) {
        nextMap[af.groupId] = af.optionIds;
        if (af.decimalValue) {
          nextDecimals[af.groupId] = af.decimalValue;
        }
        if (af.optionIds.length > 0 || (af.decimalValue && af.decimalValue.trim().length > 0)) {
          initGroups.add(af.groupId);
          liveAssignedIds.push(af.groupId);
        }
      }
      initialFilterGroupIdsRef.current = initGroups;
      setAssignedFiltersMap(nextMap);
      setAssignedDecimalMap(nextDecimals);
      setVisibleFilterGroupIds(liveAssignedIds);
      setPushFilters(false);
    } finally {
      setRefreshingFilters(false);
    }
  }, [gatewayUrl, model.externalProductId, sessionToken, storefront]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const [ovRes, catRes] = await Promise.all([
        apiConnectGetCatalogModel(gatewayUrl, sessionToken, model.connectionId, model.groupKey),
        apiConnectListCategories(gatewayUrl, sessionToken, model.connectionId),
      ]);

      if (catRes.ok && catRes.data) {
        setCategories(catRes.data);
      }

      if (ovRes.ok && ovRes.data) {
        const ov = ovRes.data;
        setCustomTitle(ov.customTitle || model.productName || model.productCode);
        setDesi(ov.desi);
        setIsPublished(ov.isPublished);
        setDescriptionHtml(isUsableLocalDescription(ov.descriptionHtml) ? ov.descriptionHtml : "");
        setImages(ov.images);
        setSelectedCategoryIds(ov.categoryIds);
        setPrimaryCategoryId(ov.primaryCategoryId);
        setSeoTitle(ov.seoTitle);
        setSeoDescription(ov.seoDescription);
        setSeoSlug(ov.seoSlug);
        setRelatedItems(
          ov.relatedCodes.map((code) =>
            code === model.externalProductId
              ? {
                  id: code,
                  name: ov.customTitle || model.productName || model.productCode,
                  productCode: model.productCode,
                  stock: model.totalStock,
                }
              : {
                  id: code,
                  name: `Ürün #${code}`,
                  productCode: "",
                  stock: 0,
                },
          ),
        );
        setFilters(ov.filters);
        const resolvedDealer =
          visibleDealerGroups.length === 1
            ? visibleDealerGroups[0]!.id
            : ov.dealerGroupCode && visibleDealerGroups.some((g) => g.id === ov.dealerGroupCode)
              ? ov.dealerGroupCode
              : defaultDealerId || ov.dealerGroupCode || "";
        setDealerGroupCode(resolvedDealer);
        hasAppDealerSettingRef.current = Boolean(ov.dealerGroupCode);
        // Prefer ERP connected dealer price (BAGLANTILI SATIS FIYATI) automatically unless overridden
        const initialDealerMinor = model.dealerMinor > 0 ? model.dealerMinor : ov.dealerPriceMinor;
        setDealerPriceText(initialDealerMinor > 0 ? (initialDealerMinor / 100).toFixed(2) : "");
        setDealerActive(initialDealerMinor > 0 ? ov.dealerActive : false);
      } else if (!ovRes.ok) {
        setErrorMsg(ovRes.errorMessage ?? "Yerel katalog kaydı okunamadı.");
      }
    } finally {
      setLoading(false);
    }
  }, [
    defaultDealerId,
    gatewayUrl,
    model.connectionId,
    model.dealerMinor,
    model.externalProductId,
    model.groupKey,
    model.productCode,
    model.productName,
    sessionToken,
    visibleDealerGroups,
  ]);

  useEffect(() => {
    let active = true;
    setInitialLoading(true);
    void loadData()
      .then(() => hydrateLiveStorefront())
      .finally(() => {
        if (active) setInitialLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadData, hydrateLiveStorefront]);

  useEffect(() => {
    const safeHtml = sanitizeRichHtml(descriptionHtml);
    if (!showHtmlSource && editorRef.current && editorRef.current.innerHTML !== safeHtml) {
      editorRef.current.innerHTML = safeHtml;
    }
  }, [descriptionHtml, showHtmlSource, loading, initialLoading]);

  function normalizeImageOrder(list: readonly CatalogImageItem[]): readonly CatalogImageItem[] {
    return list.map((img, idx) => ({
      ...img,
      sortOrder: idx,
      isCover: idx === 0,
    }));
  }

  function handleFileUpload(event: ChangeEvent<HTMLInputElement>): void {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    setErrorMsg(null);

    Array.from(files).forEach((file) => {
      if (file.size > 10_000_000) {
        setErrorMsg(`"${file.name}" 10 MB sınırını aşıyor. Daha küçük bir görsel seçin.`);
        return;
      }
      const reader = new FileReader();
      reader.onerror = () => {
        setErrorMsg(`"${file.name}" okunamadı.`);
      };
      reader.onload = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : "";
        if (!dataUrl) {
          setErrorMsg(`"${file.name}" boş görsel verisi döndürdü.`);
          return;
        }
        setImages((prev) =>
          normalizeImageOrder([
            ...prev,
            {
              id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              url: dataUrl,
              sortOrder: prev.length,
              isCover: prev.length === 0,
            },
          ]),
        );
        setPushImages(true);
      };
      reader.readAsDataURL(file);
    });
    event.target.value = "";
  }


  function moveImage(index: number, delta: -1 | 1): void {
    const target = index + delta;
    if (target < 0 || target >= images.length) return;
    const copy = [...images];
    const current = copy[index];
    const swap = copy[target];
    if (!current || !swap) return;
    copy[index] = swap;
    copy[target] = current;
    setImages(normalizeImageOrder(copy));
    setPushImages(true);
  }

  function removeImage(index: number): void {
    setImages((prev) => normalizeImageOrder(prev.filter((_, i) => i !== index)));
    setPushImages(true);
  }

  function execFormat(cmd: string, value?: string): void {
    if (showHtmlSource) return;
    editorRef.current?.focus();
    document.execCommand(cmd, false, value);
    if (editorRef.current) {
      setDescriptionHtml(editorRef.current.innerHTML);
    }
  }

  function toggleCategory(catId: string): void {
    setSelectedCategoryIds((prev) => {
      const exists = prev.includes(catId);
      const next = exists ? prev.filter((id) => id !== catId) : [...prev, catId];
      if (!exists && !primaryCategoryId) {
        setPrimaryCategoryId(catId);
      } else if (exists && primaryCategoryId === catId) {
        setPrimaryCategoryId(next[0] ?? "");
      }
      return next;
    });
    setPushCategories(true);
  }

  async function handleRefreshCategories(): Promise<void> {
    setRefreshingCats(true);
    setErrorMsg(null);
    try {
      if (storefront) {
        await apiConnectPullStorefrontCategories(gatewayUrl, sessionToken, storefront.id);
      }
      const catRes = await apiConnectListCategories(gatewayUrl, sessionToken, model.connectionId);
      if (catRes.ok && catRes.data) {
        setCategories(catRes.data);
      }
    } finally {
      setRefreshingCats(false);
    }
  }

  function toggleExpandCategory(catId: string, currentlyExpanded: boolean): void {
    setExpandOverrides((prev) => ({
      ...prev,
      [catId]: !currentlyExpanded,
    }));
  }

  async function handleSuggestCategories(): Promise<void> {
    setSuggestingCats(true);
    try {
      const selectedFilterLabels: string[] = [];
      for (const fg of tsoftFilterGroups) {
        const pickedIds = assignedFiltersMap[fg.id] ?? [];
        if (pickedIds.length === 0) continue;
        const optMap = new Map(fg.options.map((o) => [o.id, o.name]));
        for (const oid of pickedIds) {
          const label = optMap.get(oid);
          if (label) selectedFilterLabels.push(label);
        }
      }
      for (const f of filters) {
        if (f.value) selectedFilterLabels.push(f.value);
      }
      const res = await apiConnectSuggestCategories(
        gatewayUrl,
        sessionToken,
        model.connectionId,
        customTitle || model.productName,
        model.colorName || model.colorCode,
        descriptionHtml,
        selectedFilterLabels,
      );
      if (res.ok && res.data) {
        setSuggestions(res.data);
        setCategoryDrawerOpen(true);
      }
    } finally {
      setSuggestingCats(false);
    }
  }

  function applySuggestedCategories(): void {
    if (suggestions.length === 0) return;
    const ids = suggestions.map((s) => s.categoryId);
    setSelectedCategoryIds((prev) => Array.from(new Set([...prev, ...ids])));
    if (!primaryCategoryId && ids[0]) {
      setPrimaryCategoryId(ids[0]);
    }
    setPushCategories(true);
  }

  async function handleSuggestDescription(): Promise<void> {
    setSuggestingDesc(true);
    setErrorMsg(null);
    try {
      const catMap = new Map(categories.map((c) => [c.categoryId, c.fullPath || c.name]));
      const selectedCategoryNames = selectedCategoryIds
        .map((id) => catMap.get(id))
        .filter((v): v is string => Boolean(v));

      const filterPairs: Array<{ groupName: string; value: string }> = [];
      for (const fg of tsoftFilterGroups) {
        const pickedIds = assignedFiltersMap[fg.id] ?? [];
        if (pickedIds.length === 0) continue;
        const optMap = new Map(fg.options.map((o) => [o.id, o.name]));
        const labels = pickedIds.map((oid) => optMap.get(oid)).filter((v): v is string => Boolean(v));
        if (labels.length > 0) {
          filterPairs.push({ groupName: fg.name, value: labels.join(", ") });
        }
      }
      for (const f of filters) {
        if (f.key && f.value) {
          filterPairs.push({ groupName: f.key, value: f.value });
        }
      }

      const res = await apiConnectSuggestDescription(gatewayUrl, sessionToken, {
        title: customTitle || model.productName,
        modelCode: model.productCode,
        color: model.colorName || model.colorCode,
        ...(Number(desi) > 0 ? { desi: Number(desi) } : {}),
        categories: selectedCategoryNames,
        filters: filterPairs,
        existingDescription: descriptionHtml,
      });

      if (!res.ok || !res.data?.descriptionHtml) {
        setErrorMsg(res.errorMessage ?? "AI açıklaması oluşturulamadı.");
        return;
      }

      const generated = sanitizeRichHtml(res.data.descriptionHtml);
      setDescriptionHtml(generated);
      if (editorRef.current) {
        editorRef.current.innerHTML = generated;
      }
    } finally {
      setSuggestingDesc(false);
    }
  }

  function pullErpDealerPrice(): void {
    if (model.dealerMinor <= 0) {
      setErrorMsg("Bu model için ERP'den gelen bayi fiyatı 0 görünüyor.");
      return;
    }
    setDealerPriceText((model.dealerMinor / 100).toFixed(2));
  }

  async function handleAutoMatchSameModel(): Promise<void> {
    if (!storefront) {
      setErrorMsg("Otomatik eşleştirme için bağlı bir T-Soft mağazası gereklidir.");
      return;
    }
    const baseCode = model.productCode.trim();
    if (!baseCode) {
      setErrorMsg("Bu kaydın model kodu boş.");
      return;
    }
    setSearchingRelated(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await apiConnectSearchStorefrontProducts(gatewayUrl, sessionToken, storefront.id, baseCode, "prefix");
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Aynı modelin diğer renkleri aranamadı.");
        return;
      }
      const selfFromSearch = model.externalProductId
        ? res.data.find((p) => p.id === model.externalProductId)
        : undefined;
      const selfItem: StorefrontRelatedProduct | null = selfFromSearch
        ? selfFromSearch
        : model.externalProductId
          ? {
              id: model.externalProductId,
              name: (customTitle || model.productName || model.productCode).trim(),
              productCode: model.productCode,
              stock: model.totalStock,
            }
          : null;
      const candidates = res.data.filter((p) => p.id !== model.externalProductId);
      if (candidates.length === 0 && !selfItem) {
        setInfoMsg(`"${baseCode}" koduna bağlı başka renk/ürün bulunamadı.`);
        return;
      }
      const prev = relatedItems;
      const next: StorefrontRelatedProduct[] = [];
      const existing = new Set<string>();
      const selfPrepended = Boolean(selfItem && prev[0]?.id !== selfItem.id);
      if (selfItem) {
        next.push(selfItem);
        existing.add(selfItem.id);
      }
      for (const item of prev) {
        if (!existing.has(item.id)) {
          next.push(item);
          existing.add(item.id);
        }
      }
      let addedSiblings = 0;
      for (const cand of candidates) {
        if (!existing.has(cand.id)) {
          next.push(cand);
          existing.add(cand.id);
          addedSiblings += 1;
        }
      }
      setRelatedItems(next);
      setPushRelated(true);
      if (addedSiblings > 0 && selfPrepended) {
        setInfoMsg(`Ana ürün en başa (#1) eklendi ve "${baseCode}" modeline ait ${addedSiblings} kardeş renk eşleştirildi.`);
      } else if (addedSiblings > 0) {
        setInfoMsg(`"${baseCode}" modeline ait ${addedSiblings} kardeş renk ilişkili ürünlere eklendi.`);
      } else if (selfPrepended) {
        setInfoMsg(`Ana ürün en başa (#1) eklendi; "${baseCode}" modelinin tüm kardeş renkleri zaten listede.`);
      } else {
        setInfoMsg(`Ana ürün (#1) ve "${baseCode}" modelinin tüm kardeş renkleri (${candidates.length}) zaten listede.`);
      }
    } finally {
      setSearchingRelated(false);
    }
  }

  async function handleSearchRelatedProducts(): Promise<void> {
    const q = relatedSearchQuery.trim();
    if (!q) return;
    if (!storefront) {
      if (!relatedItems.some((r) => r.id === q)) {
        setRelatedItems((prev) => [...prev, { id: q, name: `Ürün #${q}`, productCode: q, stock: 0 }]);
        setRelatedSearchQuery("");
      }
      return;
    }
    setSearchingRelated(true);
    setErrorMsg(null);
    try {
      const res = await apiConnectSearchStorefrontProducts(gatewayUrl, sessionToken, storefront.id, q, "search");
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Ürün araması başarısız.");
        return;
      }
      setRelatedSearchResults(res.data);
    } finally {
      setSearchingRelated(false);
    }
  }

  function addRelatedProduct(prod: StorefrontRelatedProduct): void {
    setRelatedItems((prev) => {
      if (prev.some((x) => x.id === prod.id)) return prev;
      if (prod.id === model.externalProductId) {
        return [prod, ...prev];
      }
      return [...prev, prod];
    });
    setPushRelated(true);
  }

  function removeRelatedProduct(prodId: string): void {
    setRelatedItems((prev) => prev.filter((x) => x.id !== prodId));
    setPushRelated(true);
  }

  function toggleFilterOption(group: StorefrontFilterGroup, optionId: string): void {
    setAssignedFiltersMap((prev) => {
      const current = prev[group.id] ?? [];
      if (group.inputType === "single") {
        const next = current.includes(optionId) ? [] : [optionId];
        return { ...prev, [group.id]: next };
      }
      const next = current.includes(optionId) ? current.filter((id) => id !== optionId) : [...current, optionId];
      return { ...prev, [group.id]: next };
    });
    setPushFilters(true);
  }

  function updateDecimalFilter(groupId: string, value: string): void {
    setAssignedDecimalMap((prev) => ({ ...prev, [groupId]: value }));
    setPushFilters(true);
  }

  function addFilterGroupToView(groupId: string): void {
    setVisibleFilterGroupIds((prev) => (prev.includes(groupId) ? prev : [...prev, groupId]));
  }

  function addAllFilterGroupsToView(): void {
    setVisibleFilterGroupIds(tsoftFilterGroups.map((g) => g.id));
    setFilterPickerOpen(false);
    setFilterPickerSearch("");
  }

  function removeFilterGroupFromView(groupId: string): void {
    const hadSelections = (assignedFiltersMap[groupId]?.length ?? 0) > 0 || Boolean(assignedDecimalMap[groupId]?.trim());
    const wasInitiallyAssigned = initialFilterGroupIdsRef.current.has(groupId);
    setAssignedFiltersMap((prev) => ({ ...prev, [groupId]: [] }));
    setAssignedDecimalMap((prev) => ({ ...prev, [groupId]: "" }));
    setVisibleFilterGroupIds((prev) => prev.filter((id) => id !== groupId));
    setFilterGroupSearch((prev) => {
      if (!(groupId in prev)) return prev;
      const next = { ...prev };
      delete next[groupId];
      return next;
    });
    if (hadSelections || wasInitiallyAssigned) {
      setPushFilters(true);
    }
  }

  function addFilterItem(): void {
    const k = filterKeyInput.trim();
    const v = filterValInput.trim();
    if (!k || !v) return;
    setFilters((prev) => [...prev, { key: k, value: v }]);
    setFilterKeyInput("");
    setFilterValInput("");
  }

  const activeFilterGroupCount = useMemo(() => {
    if (tsoftFilterGroups.length === 0) return filters.length;
    return tsoftFilterGroups.filter((g) => {
      const hasOpts = (assignedFiltersMap[g.id]?.length ?? 0) > 0;
      const hasDec = Boolean(assignedDecimalMap[g.id]?.trim());
      return hasOpts || hasDec;
    }).length;
  }, [assignedDecimalMap, assignedFiltersMap, filters.length, tsoftFilterGroups]);

  async function handleSave(closeAfter: boolean): Promise<void> {
    setSaving(true);
    setErrorMsg(null);
    setLogCopied(false);
    const nowTime = new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    try {
      const parsedDealer = Number.parseFloat(dealerPriceText.replace(",", "."));
      const dealerPriceMinor = Number.isFinite(parsedDealer) && parsedDealer > 0 ? Math.round(parsedDealer * 100) : 0;

      // Mirror storefront filter selections into local CatalogFilterItem list for offline reference
      const localFilters: CatalogFilterItem[] =
        tsoftFilterGroups.length > 0
          ? tsoftFilterGroups.flatMap((g) => {
              if (g.inputType === "decimal" && g.options.length === 0) {
                const dec = assignedDecimalMap[g.id]?.trim() ?? "";
                return dec ? [{ key: g.name, value: dec }] : [];
              }
              const selIds = assignedFiltersMap[g.id] ?? [];
              return selIds
                .map((optId) => {
                  const opt = g.options.find((o) => o.id === optId);
                  return opt ? { key: g.name, value: opt.name } : null;
                })
                .filter((x): x is CatalogFilterItem => x !== null);
            })
          : [...filters];

      const relatedIds = relatedItems.map((r) => r.id);
      const latestDescriptionHtml =
        !showHtmlSource && editorRef.current ? editorRef.current.innerHTML : descriptionHtml;

      const effectivePrimaryCategoryId =
        selectedCategoryIds.length > 0
          ? selectedCategoryIds.includes(primaryCategoryId)
            ? primaryCategoryId
            : (selectedCategoryIds[0] ?? "")
          : primaryCategoryId;
      if (effectivePrimaryCategoryId !== primaryCategoryId) {
        setPrimaryCategoryId(effectivePrimaryCategoryId);
      }

      const willPushImagesDirectly = Boolean(storefront) && pushImages;
      const hasInlineDataImages = images.some((img) => img.url.startsWith("data:"));
      if (!willPushImagesDirectly && hasInlineDataImages && JSON.stringify(images).length > 900_000) {
        const errText =
          "Büyük görselleri sıkıştırmadan yüklemek için 'Görselleri & Sırasını Gönder' seçeneğini açık bırakın.";
        setErrorMsg(errText);
        setSaveLog({
          ok: false,
          status: "error",
          timestamp: nowTime,
          summary: errText,
          errors: [errText],
          rawJson: { ok: false, error: errText, results: { dbSaved: false } },
        });
        setLogExpanded(true);
        return;
      }

      const imagesForDb = willPushImagesDirectly
        ? normalizeImageOrder(images.filter((img) => !img.url.startsWith("data:")))
        : [...images];

      const res = await apiConnectSaveCatalogModel(gatewayUrl, sessionToken, {
        connectionId: model.connectionId,
        groupKey: model.groupKey,
        productCode: model.productCode,
        colorCode: model.colorCode,
        customTitle: customTitle.trim(),
        descriptionHtml: latestDescriptionHtml,
        desi: Number.isFinite(desi) && desi >= 0 ? desi : 0,
        isPublished,
        dealerActive,
        dealerGroupCode: dealerGroupCode.trim() || defaultDealerId || "",
        dealerPriceMinor,
        images: [...imagesForDb],
        categoryIds: [...selectedCategoryIds],
        primaryCategoryId: effectivePrimaryCategoryId,
        seoTitle: seoTitle.trim(),
        seoDescription: seoDescription.trim(),
        seoSlug: seoSlug.trim(),
        relatedCodes: relatedIds,
        filters: localFilters,
        queueOutboxFlags: {
          pushActive: isPublished,
          pushImages,
          pushCategories,
          pushStockPrices,
          pushDealerPrice,
        },
      });

      if (!res.ok) {
        const errText = res.errorMessage ?? "Ürün bilgileri yerel kataloğa kaydedilemedi.";
        setErrorMsg(errText);
        setSaveLog({
          ok: false,
          status: "error",
          timestamp: nowTime,
          summary: errText,
          errors: [errText],
          rawJson: {
            ok: false,
            error: errText,
            results: { dbSaved: false },
          },
        });
        setLogExpanded(true);
        return;
      }

      let finalMsg = res.data?.queuedOutbox
        ? `"${customTitle.trim() || model.productCode}" yerel kataloğa kaydedildi ve gönderim kuyruğuna eklendi.`
        : `"${customTitle.trim() || model.productCode}" yerel kataloğa kaydedildi.`;

      const shouldPushToStorefront = Boolean(storefront);
      let allStepsOk = true;

      if (shouldPushToStorefront && storefront) {
        // Only push filter groups that currently have selections OR were previously assigned and cleared
        const filterAssignments: (StorefrontAssignedFilter & { inputType?: "multi" | "single" | "decimal" })[] =
          pushFilters
            ? tsoftFilterGroups
                .filter((g) => {
                  const sel = assignedFiltersMap[g.id] ?? [];
                  const dec = assignedDecimalMap[g.id]?.trim() ?? "";
                  return sel.length > 0 || dec.length > 0 || initialFilterGroupIdsRef.current.has(g.id);
                })
                .map((g) => {
                  const dec = assignedDecimalMap[g.id]?.trim() ?? "";
                  return {
                    groupId: g.id,
                    optionIds: assignedFiltersMap[g.id] ?? [],
                    ...(dec ? { decimalValue: dec } : {}),
                    inputType: g.inputType,
                  };
                })
            : [];

        const pushRes = await apiConnectPushStorefrontModel(gatewayUrl, sessionToken, storefront.id, {
          connectionId: model.connectionId,
          groupKey: model.groupKey,
          flags: {
            pushActive: true,
            pushImages,
            pushCategories,
            pushStockPrices,
            pushDealerPrice,
            pushRelated,
            crossRelate: pushRelated && crossRelate,
            pushFilters,
          },
          ...(filterAssignments.length > 0 ? { filterAssignments } : {}),
          ...(pushImages ? { images: [...images] } : {}),
        });

        if (pushRes.ok && pushRes.data) {
          const data = pushRes.data;
          const stepErrors = data.errors ?? [];
          allStepsOk = data.allSucceeded !== false && stepErrors.length === 0;
          finalMsg = `${finalMsg} ${data.message}`;
          if (pushImages && data.results?.tsoftImages?.ok) {
            const imgResp = data.results.tsoftImages.response as { images?: CatalogImageItem[] } | undefined;
            if (Array.isArray(imgResp?.images) && (imgResp.images.length > 0 || images.length === 0)) {
              // Remember local data: previews so freshly uploaded CDN images never flash 'Görsel yüklenemedi'
              const prevDataUrls = images
                .map((it, idx) => ({ idx, url: it.url }))
                .filter((it) => it.url.startsWith("data:"));
              if (prevDataUrls.length > 0) {
                for (const item of prevDataUrls) {
                  const target = imgResp.images[item.idx];
                  if (target?.id) {
                    localPreviewByIdRef.current.set(target.id, item.url);
                  }
                }
              }
              setImages(imgResp.images);
            }
          }
          if (pushFilters && allStepsOk) {
            const nextInit = new Set<string>();
            for (const g of tsoftFilterGroups) {
              const hasOpts = (assignedFiltersMap[g.id] ?? []).length > 0;
              const hasDec = Boolean(assignedDecimalMap[g.id]?.trim());
              if (hasOpts || hasDec) nextInit.add(g.id);
            }
            initialFilterGroupIdsRef.current = nextInit;
          }
          setSaveLog({
            ok: allStepsOk,
            status: allStepsOk ? "success" : data.pushed ? "partial" : "error",
            timestamp: nowTime,
            summary: data.message,
            errors: stepErrors,
            ...(data.results ? { results: data.results } : {}),
            rawJson: {
              ok: allStepsOk,
              externalProductId: data.externalProductId,
              actionsApplied: data.actionsApplied,
              ...(stepErrors.length > 0 ? { errors: stepErrors } : {}),
              results: data.results ?? { dbSaved: true },
            },
          });
          if (!allStepsOk) {
            setLogExpanded(true);
            setErrorMsg(`Bazı adımlarda hata oluştu: ${stepErrors.join(" | ")}`);
          }
        } else if (!pushRes.ok) {
          allStepsOk = false;
          const errText = pushRes.errorMessage ?? "Mağaza API isteği başarısız oldu.";
          setErrorMsg(`Yerel kayıt başarılı ancak mağazaya gönderim başarısız: ${errText}`);
          setSaveLog({
            ok: false,
            status: "error",
            timestamp: nowTime,
            summary: `Mağaza gönderimi başarısız: ${errText}`,
            errors: [errText],
            rawJson: {
              ok: false,
              error: errText,
              results: { dbSaved: true },
            },
          });
          setLogExpanded(true);
        }
      } else {
        setSaveLog({
          ok: true,
          status: "success",
          timestamp: nowTime,
          summary: finalMsg,
          errors: [],
          results: {
            dbSaved: true,
            tsoftProduct: null,
            tsoftDescription: null,
            tsoftCategories: null,
            tsoftRelated: null,
            tsoftFilters: null,
            tsoftDealerPrice: null,
          },
          rawJson: {
            ok: true,
            results: { dbSaved: true },
          },
        });
      }

      if (closeAfter && allStepsOk) {
        onSaved(finalMsg);
      } else {
        onUpdated?.(finalMsg);
      }
    } finally {
      setSaving(false);
    }
  }

  function handleCopyLogJson(): void {
    if (!saveLog) return;
    try {
      void navigator.clipboard.writeText(JSON.stringify(saveLog.rawJson, null, 2));
      setLogCopied(true);
      setTimeout(() => setLogCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  }

  const categoryTreeData = useMemo(() => {
    const selectedSet = new Set(selectedCategoryIds);
    const activeCategories = categories.filter((c) => c.isActive !== false || selectedSet.has(c.categoryId));
    const byId = new Map<string, CatalogCategoryNode>();
    const childrenMap = new Map<string, CatalogCategoryNode[]>();
    for (const c of activeCategories) {
      byId.set(c.categoryId, c);
    }
    const roots: CatalogCategoryNode[] = [];
    for (const c of activeCategories) {
      if (c.parentId && byId.has(c.parentId) && c.parentId !== c.categoryId) {
        const arr = childrenMap.get(c.parentId) ?? [];
        arr.push(c);
        childrenMap.set(c.parentId, arr);
      } else {
        roots.push(c);
      }
    }
    const sortNodes = (list: CatalogCategoryNode[]): CatalogCategoryNode[] =>
      list.sort((a, b) => {
        const aHasKids = (childrenMap.get(a.categoryId)?.length ?? 0) > 0;
        const bHasKids = (childrenMap.get(b.categoryId)?.length ?? 0) > 0;
        if (aHasKids !== bHasKids) return aHasKids ? -1 : 1;
        return a.name.localeCompare(b.name, "tr");
      });
    sortNodes(roots);
    for (const list of childrenMap.values()) sortNodes(list);
    const q = categorySearch.trim().toLocaleLowerCase("tr");
    const visibleSet = new Set<string>();
    const autoExpandSet = new Set<string>();

    const markAncestors = (catId: string): void => {
      let cur = byId.get(catId)?.parentId;
      let guard = 0;
      while (cur && byId.has(cur) && guard < 12) {
        visibleSet.add(cur);
        autoExpandSet.add(cur);
        cur = byId.get(cur)?.parentId;
        guard += 1;
      }
    };

    for (const c of activeCategories) {
      if (selectedSet.has(c.categoryId)) {
        markAncestors(c.categoryId);
      }
    }

    if (q || onlySelectedCats) {
      for (const c of activeCategories) {
        const matchSelected = !onlySelectedCats || selectedSet.has(c.categoryId);
        const matchSearch =
          !q ||
          c.name.toLocaleLowerCase("tr").includes(q) ||
          c.fullPath.toLocaleLowerCase("tr").includes(q);
        if (matchSelected && matchSearch) {
          visibleSet.add(c.categoryId);
          markAncestors(c.categoryId);
        }
      }
    }

    interface FlatTreeRow {
      readonly node: CatalogCategoryNode;
      readonly depth: number;
      readonly hasChildren: boolean;
      readonly isExpanded: boolean;
    }
    const rows: FlatTreeRow[] = [];
    const filtering = Boolean(q || onlySelectedCats);

    const walk = (list: readonly CatalogCategoryNode[], depth: number): void => {
      for (const node of list) {
        if (filtering && !visibleSet.has(node.categoryId)) continue;
        const kids = childrenMap.get(node.categoryId) ?? [];
        const visibleKids = filtering ? kids.filter((k) => visibleSet.has(k.categoryId)) : kids;
        const hasChildren = visibleKids.length > 0;
        const isExpanded = filtering
          ? autoExpandSet.has(node.categoryId)
          : (expandOverrides[node.categoryId] ?? autoExpandSet.has(node.categoryId));
        rows.push({ node, depth, hasChildren, isExpanded });
        if (hasChildren && isExpanded) {
          walk(visibleKids, depth + 1);
        }
      }
    };
    walk(roots, 0);
    return rows;
  }, [categories, categorySearch, expandOverrides, onlySelectedCats, selectedCategoryIds]);

  const visibleFilterGroupSet = useMemo(() => new Set(visibleFilterGroupIds), [visibleFilterGroupIds]);
  const displayedFilterGroups = useMemo(
    () => tsoftFilterGroups.filter((g) => visibleFilterGroupSet.has(g.id)),
    [tsoftFilterGroups, visibleFilterGroupSet],
  );
  const remainingFilterGroups = useMemo(
    () => tsoftFilterGroups.filter((g) => !visibleFilterGroupSet.has(g.id)),
    [tsoftFilterGroups, visibleFilterGroupSet],
  );

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Ürün Düzenleme">
      <div className="modal-panel">
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0, fontSize: "17px" }}>{customTitle || model.productName || model.productCode}</h3>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "6px" }}>
              <span className="badge badge-neutral">
                Kod:{" "}
                {model.externalProductCode?.trim() ||
                  (model.colorCode &&
                  model.colorCode.trim().toUpperCase() !== "STD" &&
                  !model.productCode.endsWith(`-${model.colorCode.trim()}`)
                    ? `${model.productCode}-${model.colorCode.trim()}`
                    : model.productCode)}
              </span>
              <span className="badge badge-neutral">Renk: {model.colorName || model.colorCode || "-"}</span>
              <span className="badge badge-neutral">KDV %{(model.vatRateBps / 100).toFixed(0)}</span>
              <span className="badge badge-success">Toplam Stok: {model.totalStock}</span>
              {model.externalProductId && (
                <span className="badge badge-success">Mağaza ID: #{model.externalProductId}</span>
              )}
              {liveLoading && <span className="badge badge-neutral">Canlı mağaza verisi çekiliyor...</span>}
            </div>
          </div>
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            × Kapat
          </button>
        </div>

        <div className="modal-body">
          {errorMsg && (
            <div
              className="card"
              style={{ padding: "10px 14px", borderColor: "rgba(239, 68, 68, 0.45)", color: "#ef4444" }}
            >
              {errorMsg}
            </div>
          )}
          {infoMsg && (
            <div
              className="card"
              style={{ padding: "10px 14px", borderColor: "var(--accent)", background: "var(--accent-soft)", fontSize: "13px" }}
            >
              {infoMsg}
            </div>
          )}

          {loading || initialLoading ? (
            <div className="search-loading-box" role="status" aria-live="polite" style={{ minHeight: "340px" }}>
              <div className="search-loading-bar" />
              <span className="spinner" style={{ width: "40px", height: "40px", borderWidth: "4px" }} />
              <strong style={{ fontSize: "16px", color: "var(--accent)" }}>
                {storefront && model.externalProductId
                  ? "Canlı mağaza verisi yükleniyor..."
                  : "Katalog verisi yükleniyor..."}
              </strong>
              <span style={{ fontSize: "13px", opacity: 0.72 }}>
                {storefront && model.externalProductId
                  ? "Görseller, kategoriler, filtreler ve bayi fiyatları geldiğinde düzenleme ekranı otomatik açılacaktır."
                  : "Ürün bilgileri hazır olduğunda düzenleme ekranı otomatik açılacaktır."}
              </span>
            </div>
          ) : (
            <>
              {/* IMAGES */}
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                  <div>
                    <div className="field-label" style={{ marginBottom: "2px" }}>
                      ÜRÜN GÖRSELLERİ & SIRALAMA
                    </div>
                    <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      1. görsel kapak fotoğrafıdır. Sıralama bağlanacak tüm mağaza ve pazaryerleri için geçerlidir.
                    </span>
                  </div>
                  <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                    <label className="btn btn-secondary" style={{ cursor: "pointer" }}>
                      + Görsel Yükle (Max 10 MB)
                      <input
                        type="file"
                        accept="image/*"
                        multiple
                        style={{ display: "none" }}
                        onChange={handleFileUpload}
                      />
                    </label>
                  </div>
                </div>


                {images.length > 0 && (
                  <div className="image-grid">
                    {images.map((img, idx) => (
                      <div key={img.id} className="image-card" title={img.url}>
                        <span className="cover-pill">{idx === 0 ? "#1 Kapak" : `#${idx + 1}`}</span>
                        <StorefrontImage
                          url={img.url}
                          fallbackUrl={localPreviewByIdRef.current.get(img.id)}
                          alt={`Görsel ${idx + 1}`}
                          gatewayUrl={gatewayUrl}
                          sessionToken={sessionToken}
                          storefrontId={storefront?.id}
                        />
                        <div style={{ display: "flex", justifyContent: "space-between", gap: "4px" }}>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: "3px 7px", fontSize: "11px" }}
                            disabled={idx === 0}
                            onClick={() => moveImage(idx, -1)}
                          >
                            ←
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: "3px 7px", fontSize: "11px" }}
                            disabled={idx === images.length - 1}
                            onClick={() => moveImage(idx, 1)}
                          >
                            →
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: "3px 7px", fontSize: "11px", color: "#ef4444" }}
                            onClick={() => removeImage(idx)}
                          >
                            ×
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* TITLE & DESI */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 140px", gap: "12px" }}>
                <div>
                  <label className="field-label" htmlFor="cat-title">ÜRÜN ADI</label>
                  <input
                    id="cat-title"
                    className="input"
                    value={customTitle}
                    onChange={(e) => setCustomTitle(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="cat-desi">DESİ</label>
                  <input
                    id="cat-desi"
                    className="input"
                    type="number"
                    min={0}
                    step="0.1"
                    value={desi}
                    onChange={(e) => setDesi(Number(e.target.value) || 0)}
                  />
                </div>
              </div>

              {/* STOREFRONT PUSH CHECKBOXES */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", fontSize: "13px" }}>
                <label className="card" style={{ padding: "8px 12px", display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                  <input type="checkbox" checked={isPublished} onChange={(e) => setIsPublished(e.target.checked)} />
                  Mağazada Aktif (Yayında)
                </label>
                <label className="card" style={{ padding: "8px 12px", display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                  <input type="checkbox" checked={pushImages} onChange={(e) => setPushImages(e.target.checked)} />
                  Görselleri & Sırasını Gönder
                </label>
                <label className="card" style={{ padding: "8px 12px", display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                  <input type="checkbox" checked={pushCategories} onChange={(e) => setPushCategories(e.target.checked)} />
                  Kategorileri de Gönder
                </label>
                <label className="card" style={{ padding: "8px 12px", display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                  <input type="checkbox" checked={pushStockPrices} onChange={(e) => setPushStockPrices(e.target.checked)} />
                  ERP Stok & Fiyatlarını da Gönder
                </label>
              </div>

              {/* CATEGORIES BAR */}
              <div className="card" style={{ padding: "12px 14px", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
                <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0, flex: "1 1 260px" }}>
                  <div className="field-label" style={{ marginBottom: 0 }}>KATEGORİLER</div>
                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                    <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      {selectedCategoryIds.length > 0
                        ? `${selectedCategoryIds.length} kategori seçili`
                        : "Henüz kategori seçilmedi (Kategori Seç çekmecesinden ekleyin)."}
                    </span>
                    {primaryCategoryId ? (
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "var(--accent)",
                          background: "rgba(79, 70, 229, 0.08)",
                          border: "1px solid rgba(79, 70, 229, 0.22)",
                          borderRadius: "999px",
                          padding: "2px 10px",
                          maxWidth: "100%",
                        }}
                        title={primaryCategoryNode?.fullPath || primaryCategoryNode?.name || `#${primaryCategoryId}`}
                      >
                        <span>🔗</span>
                        <span>Ana Kategori:</span>
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {primaryCategoryNode?.fullPath || primaryCategoryNode?.name || `#${primaryCategoryId}`}
                        </span>
                      </span>
                    ) : null}
                  </div>
                </div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  <button type="button" className="btn btn-secondary" onClick={() => setCategoryDrawerOpen(true)}>
                    Kategorileri Seç ({selectedCategoryIds.length})
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={suggestingCats}
                    onClick={() => void handleSuggestCategories()}
                  >
                    {suggestingCats ? "Öneriliyor..." : "Kategori Öner"}
                  </button>
                </div>
              </div>

              {/* RICH DESCRIPTION EDITOR */}
              <div>
                <div className="field-label">ÜRÜN AÇIKLAMASI</div>
                <div className="editor-toolbar">
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("bold")}><strong>B</strong></button>
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("italic")}><em>I</em></button>
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("underline")}><u>U</u></button>
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("formatBlock", "H2")}>H2</button>
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("formatBlock", "H3")}>H3</button>
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("formatBlock", "P")}>P</button>
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("insertUnorderedList")}>• Liste</button>
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("insertOrderedList")}>1. Liste</button>
                  <button type="button" className="btn btn-secondary" style={{ padding: "4px 9px" }} onClick={() => execFormat("removeFormat")}>Biçim Sil</button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={suggestingDesc}
                    style={{
                      padding: "4px 10px",
                      marginLeft: "6px",
                      color: "var(--accent)",
                      background: "rgba(79, 70, 229, 0.08)",
                      borderColor: "rgba(79, 70, 229, 0.25)",
                      fontWeight: 600,
                    }}
                    onClick={() => void handleSuggestDescription()}
                  >
                    {suggestingDesc ? "✨ Hazırlanıyor..." : "✨ AI ile Açıklama Öner"}
                  </button>
                  <button
                    type="button"
                    className={`btn ${showHtmlSource ? "btn-primary" : "btn-secondary"}`}
                    style={{ padding: "4px 9px", marginLeft: "auto" }}
                    onClick={() => setShowHtmlSource((prev) => !prev)}
                  >
                    {"</> HTML Kaynak"}
                  </button>
                </div>
                {showHtmlSource ? (
                  <textarea
                    className="editor-surface"
                    style={{ width: "100%", fontFamily: "monospace", resize: "vertical" }}
                    value={descriptionHtml}
                    onChange={(e) => setDescriptionHtml(e.target.value)}
                  />
                ) : (
                  <div
                    ref={editorRef}
                    className="editor-surface"
                    contentEditable
                    suppressContentEditableWarning
                    onInput={(e) => setDescriptionHtml(e.currentTarget.innerHTML)}
                  />
                )}
              </div>

              {/* ACCORDION: SEO */}
              <div className="accordion-box">
                <button type="button" className="accordion-trigger" onClick={() => setSeoOpen((p) => !p)}>
                  <span>SEO Ayarlarını Düzenle</span>
                  <span>{seoOpen ? "▾ Kapat" : "▸ Aç"}</span>
                </button>
                {seoOpen && (
                  <div className="accordion-content">
                    <div>
                      <label className="field-label" htmlFor="seo-title">SEO Başlık (Meta Title)</label>
                      <input id="seo-title" className="input" value={seoTitle} onChange={(e) => setSeoTitle(e.target.value)} />
                    </div>
                    <div>
                      <label className="field-label" htmlFor="seo-desc">SEO Açıklama (Meta Description)</label>
                      <textarea
                        id="seo-desc"
                        className="input"
                        rows={2}
                        value={seoDescription}
                        onChange={(e) => setSeoDescription(e.target.value)}
                      />
                    </div>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "6px" }}>
                        <label className="field-label" htmlFor="seo-slug" style={{ marginBottom: 0 }}>SEO Linki</label>
                        <span
                          style={{
                            fontSize: "12px",
                            fontWeight: 500,
                            color: slugChecking
                              ? "var(--text-muted)"
                              : slugCheckResult
                                ? slugCheckResult.formatValid && slugCheckResult.available
                                  ? "var(--success, #22c55e)"
                                  : "var(--danger, #ef4444)"
                                : !trimmedSeoSlug
                                  ? "var(--text-muted)"
                                  : isSeoSlugFormatValid
                                    ? "var(--success, #22c55e)"
                                    : "var(--warning, #f59e0b)",
                          }}
                        >
                          {slugChecking
                            ? "Kontrol ediliyor..."
                            : slugCheckResult
                              ? slugCheckResult.formatValid && slugCheckResult.available
                                ? `✓ ${slugCheckResult.message}`
                                : `✕ ${slugCheckResult.message}`
                              : !trimmedSeoSlug
                                ? "Kontrol et ile başlıktan oluşturulabilir"
                                : isSeoSlugFormatValid
                                  ? "✓ Geçerli link formatı"
                                  : "⚠ Geçersiz format (boşluk / büyük harf / Türkçe karakter)"}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "stretch", width: "100%" }}>
                        <input
                          id="seo-slug"
                          className="input"
                          style={{
                            flex: 1,
                            borderTopRightRadius: 0,
                            borderBottomRightRadius: 0,
                            borderRight: "none",
                          }}
                          placeholder="ornek-urun-seo-linki"
                          value={seoSlug}
                          onChange={(e) => {
                            setSeoSlug(e.target.value);
                            setSlugCheckResult(null);
                          }}
                        />
                        <button
                          type="button"
                          className="btn"
                          disabled={slugChecking}
                          onClick={() => void handleCheckSeoSlug()}
                          style={{
                            borderTopLeftRadius: 0,
                            borderBottomLeftRadius: 0,
                            whiteSpace: "nowrap",
                            padding: "0 16px",
                            fontWeight: 600,
                            borderColor: slugCheckResult && !slugCheckResult.available
                              ? "var(--danger, #ef4444)"
                              : "rgba(34, 197, 94, 0.35)",
                            background: slugCheckResult && !slugCheckResult.available
                              ? "rgba(239, 68, 68, 0.14)"
                              : "rgba(34, 197, 94, 0.14)",
                            color: slugCheckResult && !slugCheckResult.available
                              ? "#fca5a5"
                              : "#86efac",
                          }}
                          title="SEO link formatını düzeltir ve T-Soft / katalogda çakışma olup olmadığını kontrol eder"
                        >
                          {slugChecking ? "Kontrol..." : "✓ Kontrol et"}
                        </button>
                      </div>
                      {slugCheckResult && !slugCheckResult.available && slugCheckResult.suggestedSlug && (
                        <div
                          style={{
                            marginTop: "6px",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: "8px",
                            fontSize: "12px",
                            color: "var(--text-muted)",
                          }}
                        >
                          <span>
                            Önerilen boş link: <strong style={{ color: "var(--text-primary)" }}>{slugCheckResult.suggestedSlug}</strong>
                          </span>
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: "3px 10px", fontSize: "11px" }}
                            onClick={() => {
                              const next = slugCheckResult.suggestedSlug ?? "";
                              setSeoSlug(next);
                              setSlugCheckResult(null);
                              void handleCheckSeoSlug(next);
                            }}
                          >
                            Öneriyi Uygula
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* ACCORDION: RELATED PRODUCTS */}
              <div className="accordion-box">
                <button type="button" className="accordion-trigger" onClick={() => setRelatedOpen((p) => !p)}>
                  <span>İlişkili Ürünler ({relatedItems.length})</span>
                  <span>{relatedOpen ? "▾ Kapat" : "▸ Aç"}</span>
                </button>
                {relatedOpen && (
                  <div className="accordion-content">
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center", justifyContent: "space-between" }}>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                        {storefront && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            style={{ padding: "6px 12px", fontSize: "12px" }}
                            disabled={searchingRelated}
                            onClick={() => void handleAutoMatchSameModel()}
                          >
                            {searchingRelated ? "Aranıyor..." : "⚡ Aynı Modeli Otomatik Eşleştir"}
                          </button>
                        )}
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={crossRelate}
                            onChange={(e) => setCrossRelate(e.target.checked)}
                          />
                          ⇄ Çapraz (Karşılıklı) Bağla
                        </label>
                      </div>
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={pushRelated}
                          onChange={(e) => setPushRelated(e.target.checked)}
                        />
                        Mağazaya Gönder
                      </label>
                    </div>

                    {/* Linked items list */}
                    {relatedItems.length === 0 ? (
                      <div style={{ fontSize: "12px", color: "var(--text-muted)", padding: "8px 0" }}>
                        Henüz ilişkili ürün ekli değil. Yukarıdan aynı modeli otomatik eşleştirebilir veya aşağıdan ürün adı/kodu ile arayabilirsiniz.
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                        {relatedItems.map((item, idx) => (
                          <div key={item.id} className="related-list-row">
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: "13px", fontWeight: 600, display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                <span style={{ color: "var(--text-muted)" }}>#{idx + 1}</span>
                                <span>{item.name}</span>
                                {item.id === model.externalProductId && (
                                  <span className="badge badge-info" style={{ fontSize: "10px", padding: "2px 6px" }}>
                                    Ana Ürün
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "2px" }}>
                                {item.productCode ? `${item.productCode} · ` : ""}
                                ID: {item.id} · Stok: {item.stock}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ padding: "4px 9px", fontSize: "12px", color: "#ef4444" }}
                              onClick={() => removeRelatedProduct(item.id)}
                            >
                              Kaldır
                            </button>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Search bar */}
                    <div style={{ display: "flex", gap: "8px", marginTop: "4px" }}>
                      <input
                        className="input"
                        placeholder="Ürün adı veya Webservis kodu ile ara..."
                        value={relatedSearchQuery}
                        onChange={(e) => setRelatedSearchQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleSearchRelatedProducts();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={searchingRelated}
                        onClick={() => void handleSearchRelatedProducts()}
                      >
                        {searchingRelated ? "Aranıyor..." : "Ara"}
                      </button>
                    </div>

                    {relatedSearchResults.length > 0 && (
                      <div
                        className="card"
                        style={{ padding: "10px", display: "flex", flexDirection: "column", gap: "6px", maxHeight: "220px", overflowY: "auto" }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "var(--text-muted)" }}>
                          <span>Arama Sonuçları ({relatedSearchResults.length})</span>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            style={{ padding: "2px 8px", fontSize: "11px" }}
                            onClick={() => setRelatedSearchResults([])}
                          >
                            Temizle
                          </button>
                        </div>
                        {relatedSearchResults.map((resItem) => {
                          const alreadyAdded = relatedItems.some((r) => r.id === resItem.id);
                          return (
                            <div key={resItem.id} className="related-list-row" style={{ padding: "7px 10px" }}>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontSize: "12px", fontWeight: 600 }}>{resItem.name}</div>
                                <div style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                                  {resItem.productCode ? `${resItem.productCode} · ` : ""}
                                  ID: {resItem.id} · Stok: {resItem.stock}
                                </div>
                              </div>
                              <button
                                type="button"
                                className={`btn ${alreadyAdded ? "btn-secondary" : "btn-primary"}`}
                                style={{ padding: "4px 10px", fontSize: "11px" }}
                                disabled={alreadyAdded}
                                onClick={() => addRelatedProduct(resItem)}
                              >
                                {alreadyAdded ? "✓ Eklendi" : "+ Ekle"}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* ACCORDION: PRODUCT FILTERS */}
              <div className="accordion-box">
                <button type="button" className="accordion-trigger" onClick={() => setFiltersOpen((p) => !p)}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                    <span>Ürün Filtreleri & Özellikleri</span>
                    <span
                      className={activeFilterGroupCount > 0 ? "filter-count-badge" : "badge badge-neutral"}
                      style={{ fontSize: "11px", padding: "1px 7px" }}
                    >
                      {activeFilterGroupCount}
                    </span>
                  </span>
                  <span>{filtersOpen ? "▾ Kapat" : "▸ Aç"}</span>
                </button>
                {filtersOpen && (
                  <div className="accordion-content">
                    {tsoftFilterGroups.length > 0 ? (
                      <>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center", justifyContent: "space-between" }}>
                          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                            <button
                              type="button"
                              className="btn btn-primary"
                              style={{ padding: "6px 12px", fontSize: "12px" }}
                              disabled={remainingFilterGroups.length === 0}
                              onClick={() => setFilterPickerOpen((p) => !p)}
                            >
                              + Filtre Grupları Seç ({remainingFilterGroups.length})
                            </button>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ padding: "6px 12px", fontSize: "12px" }}
                              disabled={remainingFilterGroups.length === 0}
                              onClick={addAllFilterGroupsToView}
                            >
                              + Tümünü Ekle
                            </button>
                          </div>
                          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                            <button
                              type="button"
                              className="btn btn-secondary"
                              style={{ padding: "6px 10px", fontSize: "12px" }}
                              disabled={liveLoading || refreshingFilters}
                              onClick={() => void handleRefreshFilters()}
                            >
                              {refreshingFilters ? "Yenileniyor..." : "↻ Filtreleri Yenile"}
                            </button>
                            <label
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                                fontSize: "12px",
                                cursor: "pointer",
                                padding: "5px 10px",
                                border: "1px solid var(--border-color)",
                                borderRadius: "8px",
                                background: "var(--bg-surface, #ffffff)",
                              }}
                            >
                              <input
                                type="checkbox"
                                checked={pushFilters}
                                onChange={(e) => setPushFilters(e.target.checked)}
                              />
                              Mağazaya Gönder
                            </label>
                          </div>
                        </div>

                        <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                          {tsoftFilterGroups.length} filtre grubu hazır.
                        </div>

                        {filterPickerOpen && remainingFilterGroups.length > 0 && (
                          <div className="filter-picker-box">
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                              <strong style={{ fontSize: "12px" }}>Eklenebilir Filtre Grupları ({remainingFilterGroups.length})</strong>
                              <button
                                type="button"
                                className="btn btn-secondary"
                                style={{ padding: "2px 8px", fontSize: "11px" }}
                                onClick={() => {
                                  setFilterPickerOpen(false);
                                  setFilterPickerSearch("");
                                }}
                              >
                                Kapat
                              </button>
                            </div>
                            {remainingFilterGroups.length > 8 && (
                              <input
                                className="input"
                                style={{ padding: "5px 9px", fontSize: "12px" }}
                                placeholder="Filtre grubu ara..."
                                value={filterPickerSearch}
                                onChange={(e) => setFilterPickerSearch(e.target.value)}
                              />
                            )}
                            <div className="filter-picker-grid">
                              {remainingFilterGroups
                                .filter((g) =>
                                  !filterPickerSearch.trim()
                                    ? true
                                    : g.name
                                        .toLocaleLowerCase("tr")
                                        .includes(filterPickerSearch.trim().toLocaleLowerCase("tr")),
                                )
                                .map((g) => (
                                  <button
                                    key={g.id}
                                    type="button"
                                    className="filter-picker-chip"
                                    onClick={() => addFilterGroupToView(g.id)}
                                  >
                                    <span>+ {g.name}</span>
                                    {g.options.length > 0 && (
                                      <span style={{ fontSize: "10px", color: "var(--text-muted)" }}>({g.options.length})</span>
                                    )}
                                  </button>
                                ))}
                            </div>
                          </div>
                        )}

                        {displayedFilterGroups.length === 0 ? (
                          <div style={{ fontSize: "13px", color: "var(--text-muted)", padding: "8px 2px" }}>
                            Bu üründe atanmış filtre yok. Yukarıdan filtre grubu ekleyebilirsiniz.
                          </div>
                        ) : (
                          <div className="filter-groups-grid">
                            {displayedFilterGroups.map((group) => {
                              const selectedOptIds = assignedFiltersMap[group.id] ?? [];
                              const selectedSet = new Set(selectedOptIds);
                              const decimalVal = assignedDecimalMap[group.id] ?? "";
                              const isDecimalOnly = group.inputType === "decimal" && group.options.length === 0;
                              const selectedCount = isDecimalOnly ? (decimalVal.trim() ? 1 : 0) : selectedOptIds.length;
                              const searchVal = filterGroupSearch[group.id] ?? "";
                              const filteredOptions = group.options.filter((opt) =>
                                !searchVal.trim()
                                  ? true
                                  : opt.name.toLocaleLowerCase("tr").includes(searchVal.trim().toLocaleLowerCase("tr")),
                              );
                              // Pin selected options to the top of the card
                              const orderedOptions = [
                                ...filteredOptions.filter((opt) => selectedSet.has(opt.id)),
                                ...filteredOptions.filter((opt) => !selectedSet.has(opt.id)),
                              ];
                              return (
                                <div key={group.id} className="filter-group-card">
                                  <div className="filter-group-header">
                                    <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", minWidth: 0 }}>
                                      <strong style={{ fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                        {group.name}
                                      </strong>
                                      {selectedCount > 0 && (
                                        <span className="filter-count-badge" style={{ fontSize: "10px", padding: "1px 6px" }}>
                                          {selectedCount}
                                        </span>
                                      )}
                                    </div>
                                    <button
                                      type="button"
                                      className="filter-remove-btn"
                                      title="Bu filtre grubunu üründen kaldır"
                                      aria-label={`${group.name} grubunu kaldır`}
                                      onClick={() => removeFilterGroupFromView(group.id)}
                                    >
                                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <polyline points="3 6 5 6 21 6" />
                                        <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                                        <path d="M10 11v6" />
                                        <path d="M14 11v6" />
                                        <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                                      </svg>
                                    </button>
                                  </div>
                                  {isDecimalOnly ? (
                                    <input
                                      className="input"
                                      type="text"
                                      inputMode="decimal"
                                      style={{ padding: "6px 9px", fontSize: "12px" }}
                                      placeholder="Sayısal değer girin..."
                                      value={decimalVal}
                                      onChange={(e) => updateDecimalFilter(group.id, e.target.value)}
                                    />
                                  ) : (
                                    <>
                                      {group.options.length > 6 && (
                                        <input
                                          className="input"
                                          style={{ padding: "5px 8px", fontSize: "11px" }}
                                          placeholder="Seçenek ara..."
                                          value={searchVal}
                                          onChange={(e) =>
                                            setFilterGroupSearch((prev) => ({ ...prev, [group.id]: e.target.value }))
                                          }
                                        />
                                      )}
                                      <div className="filter-options-list">
                                        {orderedOptions.length === 0 ? (
                                          <span style={{ fontSize: "11px", color: "var(--text-muted)", padding: "4px 2px" }}>
                                            Seçenek bulunamadı
                                          </span>
                                        ) : (
                                          orderedOptions.map((opt) => {
                                            const checked = selectedSet.has(opt.id);
                                            return (
                                              <label
                                                key={opt.id}
                                                className={`filter-option-row${checked ? " selected" : ""}`}
                                              >
                                                <span>{opt.name}</span>
                                                <input
                                                  type="checkbox"
                                                  checked={checked}
                                                  onChange={() => toggleFilterOption(group, opt.id)}
                                                />
                                              </label>
                                            );
                                          })
                                        )}
                                      </div>
                                    </>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                          {storefront && model.externalProductId
                            ? liveLoading
                              ? "T-Soft filtre grupları yükleniyor..."
                              : "T-Soft mağazasından filtre grubu bulunamadı. Manuel özellik ekleyebilirsiniz:"
                            : "Yerel özellik ekleyebilirsiniz:"}
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: "8px" }}>
                          <input
                            className="input"
                            placeholder="Özellik (ör. Materyal, Kalıp)"
                            value={filterKeyInput}
                            onChange={(e) => setFilterKeyInput(e.target.value)}
                          />
                          <input
                            className="input"
                            placeholder="Değer (ör. Hakiki Deri, Geniş Kalıp)"
                            value={filterValInput}
                            onChange={(e) => setFilterValInput(e.target.value)}
                          />
                          <button type="button" className="btn btn-secondary" onClick={addFilterItem}>
                            Ekle
                          </button>
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                          {filters.map((f, idx) => (
                            <span key={`${f.key}_${idx}`} className="badge badge-neutral" style={{ display: "inline-flex", gap: "6px" }}>
                              <strong>{f.key}:</strong> {f.value}
                              <button
                                type="button"
                                style={{ border: "none", background: "none", cursor: "pointer", padding: 0, color: "inherit" }}
                                onClick={() => setFilters((prev) => prev.filter((_, i) => i !== idx))}
                              >
                                ×
                              </button>
                            </span>
                          ))}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* DEALER / SPECIAL GROUP PRICE */}
              <div className="card" style={{ padding: "14px", display: "flex", flexDirection: "column", gap: "12px" }}>
                <div className="field-label" style={{ marginBottom: 0 }}>ÖZEL GRUP FİYATI (BAYİ)</div>
                <div className="settings-grid">
                  <div>
                    <label className="field-label" htmlFor="dealer-group">Üye Grubu (Bayi)</label>
                    {visibleDealerGroups.length > 0 ? (
                      <select
                        id="dealer-group"
                        className="input"
                        value={dealerGroupCode}
                        onChange={(e) => setDealerGroupCode(e.target.value)}
                      >
                        {visibleDealerGroups.length > 1 && <option value="">Grup Seçin...</option>}
                        {visibleDealerGroups.map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.name} (ID: {g.id}{g.code ? ` · ${g.code}` : ""})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="dealer-group"
                        className="input"
                        placeholder="Grup ID"
                        value={dealerGroupCode}
                        onChange={(e) => setDealerGroupCode(e.target.value)}
                      />
                    )}
                  </div>
                  <div>
                    <label className="field-label" htmlFor="dealer-price">Özel Grup Fiyatı (KDV Hariç TL)</label>
                    <input
                      id="dealer-price"
                      className="input"
                      placeholder="ör. 1890.00"
                      value={dealerPriceText}
                      onChange={(e) => {
                        setDealerPriceText(e.target.value);
                        setPushDealerPrice(true);
                      }}
                    />
                  </div>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center", fontSize: "13px" }}>
                  <label
                    className="card"
                    style={{
                      padding: "7px 12px",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "8px",
                      cursor: (Number(dealerPriceText.replace(",", ".")) || 0) > 0 ? "pointer" : "not-allowed",
                      opacity: (Number(dealerPriceText.replace(",", ".")) || 0) > 0 ? 1 : 0.65,
                    }}
                    title={(Number(dealerPriceText.replace(",", ".")) || 0) <= 0 ? "Bağlantılı satış fiyatı 0 iken bayi görünümü pasiftir." : undefined}
                  >
                    <input
                      type="checkbox"
                      disabled={(Number(dealerPriceText.replace(",", ".")) || 0) <= 0}
                      checked={dealerActive && (Number(dealerPriceText.replace(",", ".")) || 0) > 0}
                      onChange={(e) => {
                        setDealerActive(e.target.checked);
                        setPushDealerPrice(true);
                      }}
                    />
                    Bayi Görünümü:{" "}
                    <span className={`badge ${dealerActive && (Number(dealerPriceText.replace(",", ".")) || 0) > 0 ? "badge-success" : "badge-neutral"}`}>
                      {dealerActive && (Number(dealerPriceText.replace(",", ".")) || 0) > 0 ? "Aktif" : "Pasif"}
                    </span>
                  </label>
                  <label className="card" style={{ padding: "7px 12px", display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                    <input type="checkbox" checked={pushDealerPrice} onChange={(e) => setPushDealerPrice(e.target.checked)} />
                    Özel Grup (Bayi) Fiyatını Gönder
                  </label>
                  <button type="button" className="btn btn-secondary" onClick={pullErpDealerPrice}>
                    ERP Bağlantılı Fiyatı Çek
                  </button>
                </div>
                {model.dealerMinor <= 0 && (Number(dealerPriceText.replace(",", ".")) || 0) <= 0 ? (
                  <div style={{ fontSize: "11.5px", color: "var(--text-muted)" }}>
                    ERP bağlantılı satış fiyatı 0 olduğu için bayi görünümü otomatik pasif tutulur.
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>

        {/* SAVE / PUSH ACTIVITY LOG PANEL */}
        {saveLog && (
          <div
            style={{
              borderTop: "1px solid var(--border)",
              background: saveLog.status === "success" ? "rgba(22, 163, 74, 0.07)" : saveLog.status === "partial" ? "rgba(217, 119, 6, 0.08)" : "rgba(220, 38, 38, 0.08)",
              padding: "10px 20px",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, flex: 1 }}>
                <span
                  className={`badge ${saveLog.status === "success" ? "badge-success" : saveLog.status === "partial" ? "badge-warning" : "badge-danger"}`}
                  style={{ whiteSpace: "nowrap" }}
                >
                  {saveLog.status === "success" ? "✓ Başarılı" : saveLog.status === "partial" ? "! Kısmi Hata" : "✕ Hata"}
                </span>
                <span style={{ fontSize: "11.5px", color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                  {saveLog.timestamp}
                </span>
                <span
                  style={{
                    fontSize: "12.5px",
                    fontWeight: 500,
                    color: saveLog.status === "success" ? "#166534" : saveLog.status === "partial" ? "#92400e" : "#991b1b",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                  title={saveLog.summary}
                >
                  {saveLog.summary}
                </span>
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: "3px 10px", fontSize: "11.5px" }}
                  onClick={handleCopyLogJson}
                >
                  {logCopied ? "Kopyalandı ✓" : "JSON Kopyala"}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: "3px 10px", fontSize: "11.5px" }}
                  onClick={() => setLogExpanded((v) => !v)}
                >
                  {logExpanded ? "Detayı Gizle ▲" : "Detayı Gör ▼"}
                </button>
              </div>
            </div>

            {logExpanded && (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px", maxHeight: "220px", overflowY: "auto", paddingTop: "4px" }}>
                {saveLog.results && (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(210px, 1fr))", gap: "6px" }}>
                    {([
                      { label: "Yerel Veritabanı", step: { ok: saveLog.results.dbSaved, message: saveLog.results.dbSaved ? "Kaydedildi" : "Kaydedilemedi" } as StorefrontPushStepResult },
                      { label: "Ürün & SEO (v3)", step: saveLog.results.tsoftProduct },
                      { label: "Açıklama & Manuel SEO (v1)", step: saveLog.results.tsoftDescription },
                      { label: "Kategoriler", step: saveLog.results.tsoftCategories },
                      { label: "İlişkili Ürünler", step: saveLog.results.tsoftRelated },
                      { label: "Filtreler", step: saveLog.results.tsoftFilters },
                      { label: "Bayi Fiyat & Görünürlük", step: saveLog.results.tsoftDealerPrice },
                    ] as const)
                      .filter((item) => item.step !== null && item.step !== undefined)
                      .map((item) => {
                        const st = item.step!;
                        return (
                          <div
                            key={item.label}
                            style={{
                              background: "var(--surface)",
                              border: `1px solid ${st.ok ? "rgba(22, 163, 74, 0.35)" : "rgba(220, 38, 38, 0.45)"}`,
                              borderRadius: "6px",
                              padding: "6px 8px",
                              fontSize: "11.5px",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", fontWeight: 600 }}>
                              <span>{item.label}</span>
                              <span style={{ color: st.ok ? "#16a34a" : "#dc2626" }}>{st.ok ? "✓" : "✕"}</span>
                            </div>
                            <div style={{ color: st.ok ? "var(--text-muted)" : "#b91c1c", marginTop: "2px", wordBreak: "break-word" }}>
                              {st.ok ? (st.message || "Güncellendi") : (st.error || "Bilinmeyen hata")}
                            </div>
                          </div>
                        );
                      })}
                  </div>
                )}

                <pre
                  style={{
                    margin: 0,
                    padding: "10px 12px",
                    borderRadius: "8px",
                    background: "#0f172a",
                    color: "#e2e8f0",
                    fontSize: "11px",
                    lineHeight: 1.45,
                    overflowX: "auto",
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                  }}
                >
                  {JSON.stringify(saveLog.rawJson, null, 2)}
                </pre>
              </div>
            )}
          </div>
        )}

        <div className="modal-footer">
          <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
            {storefront && model.externalProductId
              ? `Değişiklikler yerel kataloğa yazılır ve seçili alanlar "${storefront.label}" mağazasına gönderilir.`
              : "Değişiklikler önce yerel kataloğa kaydedilir, seçili gönderim kutucukları kuyruğa eklenir."}
          </span>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Vazgeç
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ borderColor: "var(--primary)", color: "var(--primary)", fontWeight: 600 }}
              disabled={saving || loading || initialLoading}
              onClick={() => void handleSave(false)}
            >
              {saving ? "Kaydediliyor..." : "Kaydet"}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={saving || loading || initialLoading}
              onClick={() => void handleSave(true)}
            >
              {saving ? "Kaydediliyor..." : "Kaydet & Kapat"}
            </button>
          </div>
        </div>
      </div>

      {/* CATEGORY TREE DRAWER */}
      {categoryDrawerOpen && (
        <div className="drawer-backdrop" onClick={() => setCategoryDrawerOpen(false)}>
          <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div style={{ display: "flex", alignItems: "flex-start", gap: "10px" }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ padding: "4px 9px" }}
                  onClick={() => setCategoryDrawerOpen(false)}
                >
                  ×
                </button>
                <div>
                  <h3 style={{ margin: 0, fontSize: "15px" }}>
                    Kategoriler [{selectedCategoryIds.length} öğe seçili]
                  </h3>
                  <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                    Ana kategori seçmek için kategori üzerine gelip 🔗 ikonuna tıklayınız.
                  </span>
                </div>
              </div>
            </div>

            <div className="modal-body" style={{ gap: "10px", padding: "14px 16px" }}>
              <div style={{ display: "flex", gap: "8px" }}>
                <input
                  className="input"
                  placeholder="Ara..."
                  value={categorySearch}
                  onChange={(e) => setCategorySearch(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ whiteSpace: "nowrap" }}
                  disabled={suggestingCats}
                  onClick={() => void handleSuggestCategories()}
                >
                  {suggestingCats ? "Öneriliyor..." : "✨ Kategori Öner"}
                </button>
              </div>

              {suggestions.length > 0 && (
                <div className="card" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <strong style={{ fontSize: "12px" }}>Önerilen Kategoriler ({suggestions.length})</strong>
                    <button type="button" className="btn btn-primary" style={{ padding: "4px 10px", fontSize: "12px" }} onClick={applySuggestedCategories}>
                      Önerilenleri Uygula
                    </button>
                  </div>
                  {suggestions.map((s) => (
                    <div key={s.categoryId} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "12px" }}>
                      <div>
                        <strong>{s.fullPath}</strong>
                        <div style={{ fontSize: "11px", color: "var(--text-muted)" }}>{s.reason}</div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ padding: "3px 8px", fontSize: "11px" }}
                        onClick={() => toggleCategory(s.categoryId)}
                      >
                        {selectedCategoryIds.includes(s.categoryId) ? "✓ Seçili" : "Seç"}
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                {categoryTreeData.length === 0 ? (
                  <div className="empty-state" style={{ padding: "20px" }}>
                    <strong>Kategori bulunamadı</strong>
                    <span>Aşağıdaki Yenile butonuyla mağaza kategorilerini çekebilirsiniz.</span>
                  </div>
                ) : (
                  categoryTreeData.map(({ node, depth, hasChildren, isExpanded }) => {
                    const checked = selectedCategoryIds.includes(node.categoryId);
                    const isPrimary = primaryCategoryId === node.categoryId;
                    return (
                      <div
                        key={node.categoryId}
                        className={`cat-tree-row ${checked ? "selected" : ""}`}
                        style={{ paddingLeft: `${10 + depth * 20}px` }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0, flex: 1 }}>
                          {hasChildren ? (
                            <button
                              type="button"
                              className="cat-tree-toggle"
                              onClick={() => toggleExpandCategory(node.categoryId, isExpanded)}
                            >
                              {isExpanded ? "▾" : "▸"}
                            </button>
                          ) : (
                            <span style={{ width: "18px", display: "inline-block" }} />
                          )}
                          <span style={{ fontSize: "13px" }}>{hasChildren ? "📁" : "📄"}</span>
                          <span
                            style={{
                              cursor: hasChildren ? "pointer" : "default",
                              fontWeight: hasChildren ? 600 : 400,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                            onClick={() => {
                              if (hasChildren) toggleExpandCategory(node.categoryId, isExpanded);
                              else toggleCategory(node.categoryId);
                            }}
                            title={node.fullPath}
                          >
                            {node.name}
                          </span>
                        </div>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                          <button
                            type="button"
                            className={`cat-primary-btn ${isPrimary ? "active" : ""}`}
                            title={isPrimary ? "Ana Kategori" : "Ana kategori yap"}
                            onClick={() => {
                              if (!checked) toggleCategory(node.categoryId);
                              setPrimaryCategoryId(node.categoryId);
                              setPushCategories(true);
                            }}
                          >
                            🔗
                          </button>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleCategory(node.categoryId)}
                          />
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div className="modal-footer">
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", cursor: "pointer" }}>
                <input type="checkbox" checked={onlySelectedCats} onChange={(e) => setOnlySelectedCats(e.target.checked)} />
                Sadece Seçililer
              </label>
              <div style={{ display: "flex", gap: "8px" }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={refreshingCats}
                  onClick={() => void handleRefreshCategories()}
                >
                  {refreshingCats ? "Yenileniyor..." : "↻ Yenile"}
                </button>
                <button type="button" className="btn btn-primary" onClick={() => setCategoryDrawerOpen(false)}>
                  Tamam
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
