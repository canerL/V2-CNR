import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import type {
  CatalogCategoryNode,
  CatalogFilterItem,
  CatalogImageItem,
  ErpGroupedModelRow,
  StorefrontAssignedFilter,
  StorefrontConnectionSummary,
  StorefrontCustomerGroup,
  StorefrontFilterGroup,
  StorefrontRelatedProduct,
} from "@omni-commerce/shared-contracts";
import {
  apiConnectGetCatalogModel,
  apiConnectGetLiveStorefrontProduct,
  apiConnectListCategories,
  apiConnectPullStorefrontCategories,
  apiConnectPushStorefrontModel,
  apiConnectSaveCatalogModel,
  apiConnectSearchStorefrontProducts,
  apiConnectSuggestCategories,
} from "../utils/api";

interface CatalogEditModalProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string;
  readonly model: ErpGroupedModelRow;
  readonly storefront?: StorefrontConnectionSummary | undefined;
  readonly onClose: () => void;
  readonly onSaved: (message: string) => void;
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
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^\d{1,6}$/.test(trimmed)) return false;
  return true;
}

interface StorefrontImageProps {
  readonly url: string;
  readonly alt: string;
  readonly gatewayUrl: string;
  readonly sessionToken: string;
  readonly storefrontId?: string | undefined;
}

function StorefrontImage({ url, alt, gatewayUrl, sessionToken, storefrontId }: StorefrontImageProps) {
  const [src, setSrc] = useState<string>(url);
  const [triedProxy, setTriedProxy] = useState<boolean>(false);
  const [failed, setFailed] = useState<boolean>(false);
  const blobUrlRef = useRef<string | null>(null);

  useEffect(() => {
    setSrc(url);
    setTriedProxy(false);
    setFailed(false);
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
    };
  }, [url]);

  async function handleError(): Promise<void> {
    if (triedProxy || !storefrontId || !/^https?:\/\//i.test(url)) {
      setFailed(true);
      return;
    }
    setTriedProxy(true);
    try {
      const base = gatewayUrl.replace(/\/+$/, "");
      const proxyUrl = `${base}/api/v1/connect/storefronts/${encodeURIComponent(storefrontId)}/image-proxy?url=${encodeURIComponent(url)}`;
      const res = await fetch(proxyUrl, {
        headers: { Authorization: `Bearer ${sessionToken}` },
      });
      if (!res.ok) {
        setFailed(true);
        return;
      }
      const blob = await res.blob();
      if (!blob.type.startsWith("image/") || blob.size === 0) {
        setFailed(true);
        return;
      }
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      const objUrl = URL.createObjectURL(blob);
      blobUrlRef.current = objUrl;
      setSrc(objUrl);
    } catch {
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
}: CatalogEditModalProps) {
  const [loading, setLoading] = useState<boolean>(true);
  const [liveLoading, setLiveLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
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
  const [imageUrlInput, setImageUrlInput] = useState<string>("");

  // Categories
  const [categories, setCategories] = useState<readonly CatalogCategoryNode[]>([]);
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<readonly string[]>([]);
  const [primaryCategoryId, setPrimaryCategoryId] = useState<string>("");
  const [categoryDrawerOpen, setCategoryDrawerOpen] = useState<boolean>(false);
  const [categorySearch, setCategorySearch] = useState<string>("");
  const [onlySelectedCats, setOnlySelectedCats] = useState<boolean>(false);
  const [expandedCatIds, setExpandedCatIds] = useState<ReadonlySet<string>>(new Set());
  const [refreshingCats, setRefreshingCats] = useState<boolean>(false);
  const [suggestions, setSuggestions] = useState<readonly SuggestedCategory[]>([]);
  const [suggestingCats, setSuggestingCats] = useState<boolean>(false);

  // Accordions: SEO, Related, Filters
  const [seoOpen, setSeoOpen] = useState<boolean>(false);
  const [seoTitle, setSeoTitle] = useState<string>("");
  const [seoDescription, setSeoDescription] = useState<string>("");
  const [seoSlug, setSeoSlug] = useState<string>("");

  // Related Products (rich cards + search + auto-match)
  const [relatedOpen, setRelatedOpen] = useState<boolean>(false);
  const [relatedItems, setRelatedItems] = useState<readonly StorefrontRelatedProduct[]>([]);
  const [relatedSearchQuery, setRelatedSearchQuery] = useState<string>("");
  const [relatedSearchResults, setRelatedSearchResults] = useState<readonly StorefrontRelatedProduct[]>([]);
  const [searchingRelated, setSearchingRelated] = useState<boolean>(false);
  const [pushRelated, setPushRelated] = useState<boolean>(false);
  const [crossRelate, setCrossRelate] = useState<boolean>(true);

  // T-Soft Product Filters
  const [filtersOpen, setFiltersOpen] = useState<boolean>(false);
  const [filters, setFilters] = useState<readonly CatalogFilterItem[]>([]);
  const [filterKeyInput, setFilterKeyInput] = useState<string>("");
  const [filterValInput, setFilterValInput] = useState<string>("");
  const [tsoftFilterGroups, setTsoftFilterGroups] = useState<readonly StorefrontFilterGroup[]>([]);
  const [assignedFiltersMap, setAssignedFiltersMap] = useState<Record<string, readonly string[]>>({});
  const [filterGroupSearch, setFilterGroupSearch] = useState<Record<string, string>>({});
  const [onlySelectedFilterGroups, setOnlySelectedFilterGroups] = useState<boolean>(false);
  const [pushFilters, setPushFilters] = useState<boolean>(false);

  // Dealer / Special Group Price (filtered to single configured dealer group)
  const visibleDealerGroups = useMemo(() => resolveDealerGroupsForModal(storefront), [storefront]);
  const defaultDealerId = visibleDealerGroups[0]?.id ?? "";
  const [dealerGroupCode, setDealerGroupCode] = useState<string>(defaultDealerId);
  const [dealerPriceText, setDealerPriceText] = useState<string>("");
  const [dealerActive, setDealerActive] = useState<boolean>(model.dealerActive);

  // Outbox / Storefront Push Flags
  const [pushImages, setPushImages] = useState<boolean>(false);
  const [pushCategories, setPushCategories] = useState<boolean>(false);
  const [pushStockPrices, setPushStockPrices] = useState<boolean>(false);
  const [pushDealerPrice, setPushDealerPrice] = useState<boolean>(false);

  const hydrateLiveStorefront = useCallback(async () => {
    if (!storefront || !model.externalProductId) return;
    setLiveLoading(true);
    try {
      const liveRes = await apiConnectGetLiveStorefrontProduct(
        gatewayUrl,
        sessionToken,
        storefront.id,
        model.externalProductId,
      );
      if (!liveRes.ok || !liveRes.data) return;
      const live = liveRes.data;

      if (live.descriptionHtml && isUsableLocalDescription(live.descriptionHtml)) {
        setDescriptionHtml(live.descriptionHtml);
      }
      if (live.desi > 0) {
        setDesi((prev) => (prev > 0 ? prev : live.desi));
      }
      if (live.images.length > 0) {
        setImages(live.images);
      }
      if (live.categoryIds.length > 0) {
        setSelectedCategoryIds(live.categoryIds);
      }
      if (live.primaryCategoryId) {
        setPrimaryCategoryId(live.primaryCategoryId);
      }
      if (live.seoTitle) setSeoTitle((prev) => prev || live.seoTitle);
      if (live.seoDescription) setSeoDescription((prev) => prev || live.seoDescription);
      if (live.slug) setSeoSlug((prev) => prev || live.slug);
      if (live.dealerPrice !== undefined && live.dealerPrice > 0) {
        setDealerPriceText(live.dealerPrice.toFixed(2));
      }
      if (live.dealerActive !== undefined) {
        setDealerActive(live.dealerActive);
      }

      if (live.relatedProducts.length > 0) {
        setRelatedItems(live.relatedProducts);
      }
      if (live.filterGroups.length > 0) {
        setTsoftFilterGroups(live.filterGroups);
      }
      const nextMap: Record<string, readonly string[]> = {};
      for (const af of live.assignedFilters) {
        nextMap[af.groupId] = af.optionIds;
      }
      setAssignedFiltersMap(nextMap);
    } finally {
      setLiveLoading(false);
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
          ov.relatedCodes
            .filter((code) => code !== model.externalProductId)
            .map((code) => ({
              id: code,
              name: `Ürün #${code}`,
              productCode: "",
              stock: 0,
            })),
        );
        setFilters(ov.filters);
        const resolvedDealer =
          visibleDealerGroups.length === 1
            ? visibleDealerGroups[0]!.id
            : ov.dealerGroupCode && visibleDealerGroups.some((g) => g.id === ov.dealerGroupCode)
              ? ov.dealerGroupCode
              : defaultDealerId || ov.dealerGroupCode || "";
        setDealerGroupCode(resolvedDealer);
        setDealerActive(ov.dealerActive);
        const initialDealerMinor = ov.dealerPriceMinor > 0 ? ov.dealerPriceMinor : model.dealerMinor;
        setDealerPriceText(initialDealerMinor > 0 ? (initialDealerMinor / 100).toFixed(2) : "");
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
    void loadData().then(() => hydrateLiveStorefront());
  }, [loadData, hydrateLiveStorefront]);

  useEffect(() => {
    if (!showHtmlSource && editorRef.current && editorRef.current.innerHTML !== descriptionHtml) {
      editorRef.current.innerHTML = descriptionHtml;
    }
  }, [descriptionHtml, showHtmlSource, loading]);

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
      if (file.size > 1_000_000) {
        setErrorMsg(`"${file.name}" 1 MB sınırını aşıyor. Daha küçük bir görsel seçin.`);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : "";
        if (!dataUrl) return;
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
      };
      reader.readAsDataURL(file);
    });
    event.target.value = "";
  }

  function handleAddImageUrl(): void {
    const trimmed = imageUrlInput.trim();
    if (!/^https?:\/\/.+/i.test(trimmed)) {
      setErrorMsg("Geçerli bir görsel web adresi girin.");
      return;
    }
    setImages((prev) =>
      normalizeImageOrder([
        ...prev,
        {
          id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          url: trimmed,
          sortOrder: prev.length,
          isCover: prev.length === 0,
        },
      ]),
    );
    setImageUrlInput("");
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
  }

  function removeImage(index: number): void {
    setImages((prev) => normalizeImageOrder(prev.filter((_, i) => i !== index)));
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

  function toggleExpandCategory(catId: string): void {
    setExpandedCatIds((prev) => {
      const next = new Set(prev);
      if (next.has(catId)) next.delete(catId);
      else next.add(catId);
      return next;
    });
  }

  async function handleSuggestCategories(): Promise<void> {
    setSuggestingCats(true);
    try {
      const res = await apiConnectSuggestCategories(
        gatewayUrl,
        sessionToken,
        model.connectionId,
        customTitle || model.productName,
        model.colorName || model.colorCode,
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
      const candidates = res.data.filter((p) => p.id !== model.externalProductId);
      if (candidates.length === 0) {
        setInfoMsg(`"${baseCode}" koduna bağlı başka renk/ürün bulunamadı.`);
        return;
      }
      let addedCount = 0;
      setRelatedItems((prev) => {
        const existing = new Set(prev.map((x) => x.id));
        const next = [...prev];
        for (const cand of candidates) {
          if (!existing.has(cand.id)) {
            next.push(cand);
            existing.add(cand.id);
            addedCount += 1;
          }
        }
        return next;
      });
      setPushRelated(true);
      setInfoMsg(
        addedCount > 0
          ? `"${baseCode}" modeline ait ${addedCount} kardeş renk ilişkili ürünlere eklendi.`
          : `"${baseCode}" modelinin tüm kardeş renkleri (${candidates.length}) zaten listede.`,
      );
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
      setRelatedSearchResults(res.data.filter((p) => p.id !== model.externalProductId));
    } finally {
      setSearchingRelated(false);
    }
  }

  function addRelatedProduct(prod: StorefrontRelatedProduct): void {
    if (prod.id === model.externalProductId) return;
    setRelatedItems((prev) => {
      if (prev.some((x) => x.id === prod.id)) return prev;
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

  function addFilterItem(): void {
    const k = filterKeyInput.trim();
    const v = filterValInput.trim();
    if (!k || !v) return;
    setFilters((prev) => [...prev, { key: k, value: v }]);
    setFilterKeyInput("");
    setFilterValInput("");
  }

  const totalSelectedFilterOptions = useMemo(() => {
    if (tsoftFilterGroups.length === 0) return filters.length;
    return Object.values(assignedFiltersMap).reduce((sum, list) => sum + list.length, 0);
  }, [assignedFiltersMap, filters.length, tsoftFilterGroups.length]);

  async function handleSave(): Promise<void> {
    setSaving(true);
    setErrorMsg(null);
    try {
      const parsedDealer = Number.parseFloat(dealerPriceText.replace(",", "."));
      const dealerPriceMinor = Number.isFinite(parsedDealer) && parsedDealer > 0 ? Math.round(parsedDealer * 100) : 0;

      // Mirror T-Soft filter selections into local CatalogFilterItem list for offline reference
      const localFilters: CatalogFilterItem[] =
        tsoftFilterGroups.length > 0
          ? tsoftFilterGroups.flatMap((g) => {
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

      const res = await apiConnectSaveCatalogModel(gatewayUrl, sessionToken, {
        connectionId: model.connectionId,
        groupKey: model.groupKey,
        productCode: model.productCode,
        colorCode: model.colorCode,
        customTitle: customTitle.trim(),
        descriptionHtml,
        desi: Number.isFinite(desi) && desi >= 0 ? desi : 0,
        isPublished,
        dealerActive,
        dealerGroupCode: dealerGroupCode.trim() || defaultDealerId || "",
        dealerPriceMinor,
        images: [...images],
        categoryIds: [...selectedCategoryIds],
        primaryCategoryId,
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
        setErrorMsg(res.errorMessage ?? "Ürün bilgileri kaydedilemedi.");
        return;
      }

      let finalMsg = res.data?.queuedOutbox
        ? `"${customTitle.trim() || model.productCode}" yerel kataloğa kaydedildi ve gönderim kuyruğuna eklendi.`
        : `"${customTitle.trim() || model.productCode}" yerel kataloğa kaydedildi.`;

      const shouldPushToStorefront =
        Boolean(storefront && model.externalProductId) &&
        (pushCategories ||
          pushStockPrices ||
          pushDealerPrice ||
          pushRelated ||
          pushFilters ||
          isPublished !== model.isPublished);

      if (shouldPushToStorefront && storefront && model.externalProductId) {
        const filterAssignments: (StorefrontAssignedFilter & { inputType?: "multi" | "single" | "decimal" })[] =
          pushFilters
            ? tsoftFilterGroups.map((g) => ({
                groupId: g.id,
                optionIds: assignedFiltersMap[g.id] ?? [],
                inputType: g.inputType,
              }))
            : [];

        const pushRes = await apiConnectPushStorefrontModel(gatewayUrl, sessionToken, storefront.id, {
          connectionId: model.connectionId,
          groupKey: model.groupKey,
          flags: {
            pushActive: true,
            pushCategories,
            pushStockPrices,
            pushDealerPrice,
            pushRelated,
            crossRelate: pushRelated && crossRelate,
            pushFilters,
          },
          ...(filterAssignments.length > 0 ? { filterAssignments } : {}),
        });
        if (pushRes.ok && pushRes.data) {
          finalMsg = `${finalMsg} ${pushRes.data.message}`;
        } else if (!pushRes.ok) {
          setErrorMsg(`Yerel kayıt başarılı ancak mağazaya gönderim başarısız: ${pushRes.errorMessage ?? ""}`);
          return;
        }
      }

      onSaved(finalMsg);
    } finally {
      setSaving(false);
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
        const isExpanded =
          filtering ? autoExpandSet.has(node.categoryId) : expandedCatIds.has(node.categoryId) || autoExpandSet.has(node.categoryId);
        rows.push({ node, depth, hasChildren, isExpanded });
        if (hasChildren && isExpanded) {
          walk(visibleKids, depth + 1);
        }
      }
    };
    walk(roots, 0);
    return rows;
  }, [categories, categorySearch, expandedCatIds, onlySelectedCats, selectedCategoryIds]);

  const displayedFilterGroups = tsoftFilterGroups.filter((g) => {
    if (!onlySelectedFilterGroups) return true;
    return (assignedFiltersMap[g.id]?.length ?? 0) > 0;
  });

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Ürün Düzenleme">
      <div className="modal-panel">
        <div className="modal-header">
          <div>
            <h3 style={{ margin: 0, fontSize: "17px" }}>{customTitle || model.productName || model.productCode}</h3>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "6px" }}>
              <span className="badge badge-neutral">Kod: {model.productCode}</span>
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

          {loading ? (
            <div className="empty-state">
              <strong>Katalog verisi yükleniyor...</strong>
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
                      + Görsel Yükle (Max 1 MB)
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

                <div style={{ display: "flex", gap: "8px" }}>
                  <input
                    className="input"
                    type="url"
                    placeholder="Veya görsel bağlantısı (URL) yapıştırın..."
                    value={imageUrlInput}
                    onChange={(e) => setImageUrlInput(e.target.value)}
                  />
                  <button type="button" className="btn btn-secondary" onClick={handleAddImageUrl}>
                    URL Ekle
                  </button>
                </div>

                {images.length > 0 && (
                  <div className="image-grid">
                    {images.map((img, idx) => (
                      <div key={img.id} className="image-card" title={img.url}>
                        <span className="cover-pill">{idx === 0 ? "#1 Kapak" : `#${idx + 1}`}</span>
                        <StorefrontImage
                          url={img.url}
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
                <div>
                  <div className="field-label" style={{ marginBottom: "2px" }}>KATEGORİLER</div>
                  <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                    {selectedCategoryIds.length > 0
                      ? `${selectedCategoryIds.length} kategori seçili`
                      : "Henüz kategori seçilmedi (Kategori Seç çekmecesinden ekleyin)."}
                  </span>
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
                      <label className="field-label" htmlFor="seo-slug">URL Kısa Adı (Slug)</label>
                      <input id="seo-slug" className="input" value={seoSlug} onChange={(e) => setSeoSlug(e.target.value)} />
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
                              <div style={{ fontSize: "13px", fontWeight: 600 }}>
                                <span style={{ color: "var(--text-muted)", marginRight: "6px" }}>#{idx + 1}</span>
                                {item.name}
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

              {/* ACCORDION: PRODUCT FILTERS (T-SOFT) */}
              <div className="accordion-box">
                <button type="button" className="accordion-trigger" onClick={() => setFiltersOpen((p) => !p)}>
                  <span>Ürün Filtreleri & Özellikleri ({totalSelectedFilterOptions})</span>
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
                              className="btn btn-secondary"
                              style={{ padding: "5px 10px", fontSize: "12px" }}
                              disabled={liveLoading}
                              onClick={() => void hydrateLiveStorefront()}
                            >
                              {liveLoading ? "Yenileniyor..." : "Filtreleri Yenile"}
                            </button>
                            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", cursor: "pointer" }}>
                              <input
                                type="checkbox"
                                checked={onlySelectedFilterGroups}
                                onChange={(e) => setOnlySelectedFilterGroups(e.target.checked)}
                              />
                              Sadece Seçili Gruplar
                            </label>
                          </div>
                          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", cursor: "pointer" }}>
                            <input
                              type="checkbox"
                              checked={pushFilters}
                              onChange={(e) => setPushFilters(e.target.checked)}
                            />
                            Mağazaya Gönder
                          </label>
                        </div>

                        <div className="filter-groups-grid">
                          {displayedFilterGroups.map((group) => {
                            const selectedOptIds = assignedFiltersMap[group.id] ?? [];
                            const searchVal = filterGroupSearch[group.id] ?? "";
                            const visibleOptions = group.options.filter((opt) =>
                              !searchVal.trim()
                                ? true
                                : opt.name.toLocaleLowerCase("tr").includes(searchVal.trim().toLocaleLowerCase("tr")),
                            );
                            return (
                              <div key={group.id} className="filter-group-card">
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "6px" }}>
                                  <strong style={{ fontSize: "12px" }}>{group.name}</strong>
                                  {selectedOptIds.length > 0 && (
                                    <span className="badge badge-success" style={{ fontSize: "10px", padding: "1px 6px" }}>
                                      {selectedOptIds.length}
                                    </span>
                                  )}
                                </div>
                                {group.options.length > 8 && (
                                  <input
                                    className="input"
                                    style={{ padding: "4px 8px", fontSize: "11px" }}
                                    placeholder={`${group.name} içinde ara...`}
                                    value={searchVal}
                                    onChange={(e) =>
                                      setFilterGroupSearch((prev) => ({ ...prev, [group.id]: e.target.value }))
                                    }
                                  />
                                )}
                                <div className="filter-options-list">
                                  {visibleOptions.length === 0 ? (
                                    <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>Seçenek yok</span>
                                  ) : (
                                    visibleOptions.map((opt) => {
                                      const checked = selectedOptIds.includes(opt.id);
                                      return (
                                        <label
                                          key={opt.id}
                                          style={{
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "6px",
                                            fontSize: "12px",
                                            cursor: "pointer",
                                          }}
                                        >
                                          <input
                                            type={group.inputType === "single" ? "radio" : "checkbox"}
                                            name={`filter_grp_${group.id}`}
                                            checked={checked}
                                            onChange={() => toggleFilterOption(group, opt.id)}
                                          />
                                          <span>{opt.name}</span>
                                        </label>
                                      );
                                    })
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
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
                      onChange={(e) => setDealerPriceText(e.target.value)}
                    />
                  </div>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center", fontSize: "13px" }}>
                  <label className="card" style={{ padding: "7px 12px", display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                    <input type="checkbox" checked={dealerActive} onChange={(e) => setDealerActive(e.target.checked)} />
                    Bayi Görünümü:{" "}
                    <span className={`badge ${dealerActive ? "badge-success" : "badge-neutral"}`}>
                      {dealerActive ? "Aktif" : "Pasif"}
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
              </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
            {storefront && model.externalProductId
              ? `Değişiklikler yerel kataloğa yazılır ve seçili alanlar "${storefront.label}" mağazasına gönderilir.`
              : "Değişiklikler önce yerel kataloğa kaydedilir, seçili gönderim kutucukları kuyruğa eklenir."}
          </span>
          <div style={{ display: "flex", gap: "8px" }}>
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              Vazgeç
            </button>
            <button type="button" className="btn btn-primary" disabled={saving || loading} onClick={() => void handleSave()}>
              {saving
                ? "Kaydediliyor..."
                : storefront && model.externalProductId
                  ? "Kaydet & Mağazaya Güncelle"
                  : "Kaydet & Kuyruğa Ekle"}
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
                              onClick={() => toggleExpandCategory(node.categoryId)}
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
                              if (hasChildren) toggleExpandCategory(node.categoryId);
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
