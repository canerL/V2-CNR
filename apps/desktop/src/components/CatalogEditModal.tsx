import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import type {
  CatalogCategoryNode,
  CatalogFilterItem,
  CatalogImageItem,
  ErpGroupedModelRow,
  StorefrontConnectionSummary,
} from "@omni-commerce/shared-contracts";
import {
  apiConnectGetCatalogModel,
  apiConnectListCategories,
  apiConnectPushStorefrontModel,
  apiConnectSaveCatalogModel,
  apiConnectSaveCategory,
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

export function CatalogEditModal({
  gatewayUrl,
  sessionToken,
  model,
  storefront,
  onClose,
  onSaved,
}: CatalogEditModalProps) {
  const [loading, setLoading] = useState<boolean>(true);
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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
  const [suggestions, setSuggestions] = useState<readonly SuggestedCategory[]>([]);
  const [suggestingCats, setSuggestingCats] = useState<boolean>(false);
  const [newCatName, setNewCatName] = useState<string>("");
  const [newCatParentId, setNewCatParentId] = useState<string>("");

  // Accordions: SEO, Related, Filters
  const [seoOpen, setSeoOpen] = useState<boolean>(false);
  const [seoTitle, setSeoTitle] = useState<string>("");
  const [seoDescription, setSeoDescription] = useState<string>("");
  const [seoSlug, setSeoSlug] = useState<string>("");

  const [relatedOpen, setRelatedOpen] = useState<boolean>(false);
  const [relatedCodes, setRelatedCodes] = useState<readonly string[]>([]);
  const [relatedInput, setRelatedInput] = useState<string>("");

  const [filtersOpen, setFiltersOpen] = useState<boolean>(false);
  const [filters, setFilters] = useState<readonly CatalogFilterItem[]>([]);
  const [filterKeyInput, setFilterKeyInput] = useState<string>("");
  const [filterValInput, setFilterValInput] = useState<string>("");

  // Dealer / Special Group Price
  const [dealerGroupCode, setDealerGroupCode] = useState<string>("T9");
  const [dealerPriceText, setDealerPriceText] = useState<string>("");
  const [dealerActive, setDealerActive] = useState<boolean>(model.dealerActive);

  // Outbox Push Flags (ready for Phase 2B storefront connectors)
  const [pushImages, setPushImages] = useState<boolean>(false);
  const [pushCategories, setPushCategories] = useState<boolean>(false);
  const [pushStockPrices, setPushStockPrices] = useState<boolean>(false);
  const [pushDealerPrice, setPushDealerPrice] = useState<boolean>(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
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
        setDescriptionHtml(ov.descriptionHtml);
        setImages(ov.images);
        setSelectedCategoryIds(ov.categoryIds);
        setPrimaryCategoryId(ov.primaryCategoryId);
        setSeoTitle(ov.seoTitle);
        setSeoDescription(ov.seoDescription);
        setSeoSlug(ov.seoSlug);
        setRelatedCodes(ov.relatedCodes);
        setFilters(ov.filters);
        setDealerGroupCode(ov.dealerGroupCode || "T9");
        setDealerActive(ov.dealerActive);
        setDealerPriceText(ov.dealerPriceMinor > 0 ? (ov.dealerPriceMinor / 100).toFixed(2) : "");
      } else if (!ovRes.ok) {
        setErrorMsg(ovRes.errorMessage ?? "Yerel katalog kaydı okunamadı.");
      }
    } finally {
      setLoading(false);
    }
  }, [gatewayUrl, model.connectionId, model.groupKey, model.productCode, model.productName, sessionToken]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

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

  async function handleAddCategory(): Promise<void> {
    if (!newCatName.trim()) return;
    const res = await apiConnectSaveCategory(gatewayUrl, sessionToken, {
      connectionId: model.connectionId,
      parentId: newCatParentId,
      name: newCatName.trim(),
      sortOrder: categories.length,
    });
    if (!res.ok || !res.data) {
      setErrorMsg(res.errorMessage ?? "Kategori eklenemedi.");
      return;
    }
    const created = res.data;
    setCategories((prev) => [...prev, created]);
    setNewCatName("");
    toggleCategory(created.categoryId);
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
    const vatFactor = 1 + model.vatRateBps / 10000;
    const exVat = model.dealerMinor / 100 / (vatFactor > 0 ? vatFactor : 1);
    setDealerPriceText(exVat.toFixed(2));
  }

  function addRelatedCode(): void {
    const code = relatedInput.trim();
    if (!code || relatedCodes.includes(code)) return;
    setRelatedCodes((prev) => [...prev, code]);
    setRelatedInput("");
  }

  function addFilterItem(): void {
    const k = filterKeyInput.trim();
    const v = filterValInput.trim();
    if (!k || !v) return;
    setFilters((prev) => [...prev, { key: k, value: v }]);
    setFilterKeyInput("");
    setFilterValInput("");
  }

  async function handleSave(): Promise<void> {
    setSaving(true);
    setErrorMsg(null);
    try {
      const parsedDealer = Number.parseFloat(dealerPriceText.replace(",", "."));
      const dealerPriceMinor = Number.isFinite(parsedDealer) && parsedDealer > 0 ? Math.round(parsedDealer * 100) : 0;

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
        dealerGroupCode: dealerGroupCode.trim() || "T9",
        dealerPriceMinor,
        images: [...images],
        categoryIds: [...selectedCategoryIds],
        primaryCategoryId,
        seoTitle: seoTitle.trim(),
        seoDescription: seoDescription.trim(),
        seoSlug: seoSlug.trim(),
        relatedCodes: [...relatedCodes],
        filters: [...filters],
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

      if (
        storefront &&
        model.externalProductId &&
        (pushCategories || pushStockPrices || pushDealerPrice || isPublished !== model.isPublished)
      ) {
        const pushRes = await apiConnectPushStorefrontModel(gatewayUrl, sessionToken, storefront.id, {
          connectionId: model.connectionId,
          groupKey: model.groupKey,
          flags: {
            pushActive: true,
            pushCategories,
            pushStockPrices,
            pushDealerPrice,
          },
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

  const filteredCategories = categories.filter((cat) => {
    if (onlySelectedCats && !selectedCategoryIds.includes(cat.categoryId)) return false;
    if (!categorySearch.trim()) return true;
    const q = categorySearch.trim().toLocaleLowerCase("tr");
    return cat.name.toLocaleLowerCase("tr").includes(q) || cat.fullPath.toLocaleLowerCase("tr").includes(q);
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
                      <div key={img.id} className="image-card">
                        <span className="cover-pill">{idx === 0 ? "#1 Kapak" : `#${idx + 1}`}</span>
                        <img src={img.url} alt={`Görsel ${idx + 1}`} />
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
                  <span>İlişkili Ürünler ({relatedCodes.length})</span>
                  <span>{relatedOpen ? "▾ Kapat" : "▸ Aç"}</span>
                </button>
                {relatedOpen && (
                  <div className="accordion-content">
                    <div style={{ display: "flex", gap: "8px" }}>
                      <input
                        className="input"
                        placeholder="İlişkili model veya ürün kodu ekleyin..."
                        value={relatedInput}
                        onChange={(e) => setRelatedInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            addRelatedCode();
                          }
                        }}
                      />
                      <button type="button" className="btn btn-secondary" onClick={addRelatedCode}>
                        Ekle
                      </button>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                      {relatedCodes.map((code) => (
                        <span key={code} className="badge badge-neutral" style={{ display: "inline-flex", gap: "6px" }}>
                          {code}
                          <button
                            type="button"
                            style={{ border: "none", background: "none", cursor: "pointer", padding: 0, color: "inherit" }}
                            onClick={() => setRelatedCodes((prev) => prev.filter((c) => c !== code))}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              {/* ACCORDION: FILTERS */}
              <div className="accordion-box">
                <button type="button" className="accordion-trigger" onClick={() => setFiltersOpen((p) => !p)}>
                  <span>Ürün Filtreleri & Özellikleri ({filters.length})</span>
                  <span>{filtersOpen ? "▾ Kapat" : "▸ Aç"}</span>
                </button>
                {filtersOpen && (
                  <div className="accordion-content">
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
                  </div>
                )}
              </div>

              {/* DEALER / SPECIAL GROUP PRICE */}
              <div className="card" style={{ padding: "14px", display: "flex", flexDirection: "column", gap: "12px" }}>
                <div className="field-label" style={{ marginBottom: 0 }}>ÖZEL GRUP FİYATI (BAYİ)</div>
                <div className="settings-grid">
                  <div>
                    <label className="field-label" htmlFor="dealer-group">Üye Grubu (Bayi)</label>
                    {storefront && storefront.customerGroups.length > 0 ? (
                      <select
                        id="dealer-group"
                        className="input"
                        value={dealerGroupCode}
                        onChange={(e) => setDealerGroupCode(e.target.value)}
                      >
                        <option value="">Grup Seçin...</option>
                        {storefront.customerGroups.map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.name} (ID: {g.id}{g.code ? ` · ${g.code}` : ""})
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id="dealer-group"
                        className="input"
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
                    Özel Grup (Bayi) Fiyatını Kuyruğa Al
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
              <div>
                <h3 style={{ margin: 0, fontSize: "15px" }}>
                  Kategoriler [{selectedCategoryIds.length} öğe seçili]
                </h3>
                <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                  Ana kategori yapmak için yıldız simgesine tıklayın.
                </span>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setCategoryDrawerOpen(false)}>
                ×
              </button>
            </div>

            <div className="modal-body" style={{ gap: "12px" }}>
              <div style={{ display: "flex", gap: "8px" }}>
                <input
                  className="input"
                  placeholder="Kategori ara..."
                  value={categorySearch}
                  onChange={(e) => setCategorySearch(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={suggestingCats}
                  onClick={() => void handleSuggestCategories()}
                >
                  Öner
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

              {/* Quick add local category */}
              <div className="card" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: "8px" }}>
                <span style={{ fontSize: "12px", fontWeight: 600 }}>Hızlı Kategori Ekle</span>
                <select className="input" value={newCatParentId} onChange={(e) => setNewCatParentId(e.target.value)}>
                  <option value="">Üst Kategori Yok (Ana Kök)</option>
                  {categories.map((c) => (
                    <option key={c.categoryId} value={c.categoryId}>
                      {c.fullPath}
                    </option>
                  ))}
                </select>
                <div style={{ display: "flex", gap: "6px" }}>
                  <input
                    className="input"
                    placeholder="Yeni kategori adı (ör. Comfort, Günlük)"
                    value={newCatName}
                    onChange={(e) => setNewCatName(e.target.value)}
                  />
                  <button type="button" className="btn btn-primary" onClick={() => void handleAddCategory()}>
                    Ekle
                  </button>
                </div>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                {filteredCategories.length === 0 ? (
                  <div className="empty-state" style={{ padding: "20px" }}>
                    <strong>Kategori bulunamadı</strong>
                    <span>Yukarıdan kategori ekleyebilir veya Faz 2B'de mağazadan otomatik çekebilirsiniz.</span>
                  </div>
                ) : (
                  filteredCategories.map((cat) => {
                    const checked = selectedCategoryIds.includes(cat.categoryId);
                    const isPrimary = primaryCategoryId === cat.categoryId;
                    return (
                      <div
                        key={cat.categoryId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          padding: "8px 10px",
                          borderRadius: "8px",
                          border: "1px solid var(--border-color)",
                          background: checked ? "var(--accent-soft)" : "var(--bg-surface)",
                          fontSize: "13px",
                        }}
                      >
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", flex: 1 }}>
                          <input type="checkbox" checked={checked} onChange={() => toggleCategory(cat.categoryId)} />
                          <span>{cat.fullPath}</span>
                        </label>
                        {checked && (
                          <button
                            type="button"
                            className={`btn ${isPrimary ? "btn-primary" : "btn-secondary"}`}
                            style={{ padding: "2px 8px", fontSize: "11px" }}
                            title="Ana kategori yap"
                            onClick={() => setPrimaryCategoryId(cat.categoryId)}
                          >
                            {isPrimary ? "★ Ana" : "☆"}
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div className="modal-footer">
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px" }}>
                <input
                  type="checkbox"
                  checked={onlySelectedCats}
                  onChange={(e) => setOnlySelectedCats(e.target.checked)}
                />
                Sadece Seçililer
              </label>
              <button type="button" className="btn btn-primary" onClick={() => setCategoryDrawerOpen(false)}>
                Tamam
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
