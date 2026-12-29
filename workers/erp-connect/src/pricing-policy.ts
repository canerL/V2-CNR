/**
 * Unified T-Soft VAT-excluded pricing & `showWithDiscount` policy.
 * Shared across outbox-drainer, storefront-routes, tsoft-v3, and tsoft-v1.
 */

export const PARENT_DISCOUNT_STATE_BARCODE = "__PARENT__";

export interface ErpSkuPriceInput {
  readonly stock_quantity: number;
  readonly site_list_minor: number;
  readonly site_sale_minor: number;
  readonly vat_rate_bps?: number;
}

export interface EvaluatedPricePair {
  readonly hasValidErpPrice: boolean;
  readonly normalTl: number;
  readonly discountTl: number;
  readonly isDiscounted: boolean;
  readonly invalidDiscount: boolean;
  readonly invalidReason: string | null;
}

export interface ModelPriceContext {
  readonly vatBps: number;
  readonly vatDiv: number;
  readonly modelListTl: number;
  readonly modelSaleTl: number;
  readonly hasValidErpPrice: boolean;
  readonly hasAnyValidDiscount: boolean;
  readonly hasAnyInvalidDiscount: boolean;
  readonly invalidDiscountReason: string | null;
  readonly shouldClearDiscount: boolean;
}

export interface VariantPriceResolution {
  readonly listTl: number;
  readonly saleTl: number;
  readonly hasValidErpPrice: boolean;
  readonly isDiscounted: boolean;
  readonly invalidDiscount: boolean;
  readonly invalidReason: string | null;
}

export function normalizeVatBps(rawVatBps: number | null | undefined, fallbackBps = 1000): number {
  if (typeof rawVatBps === "number" && Number.isFinite(rawVatBps) && rawVatBps >= 0) {
    return rawVatBps;
  }
  return fallbackBps;
}

export function minorToVatExcludedTl(minor: number, vatRateBps: number): number {
  if (!Number.isFinite(minor) || minor <= 0) return 0;
  const vatDiv = 1 + normalizeVatBps(vatRateBps) / 10000;
  return Number(((minor / 100) / vatDiv).toFixed(4));
}

export function round4(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Number(val.toFixed(4));
}

export function pricesDifferAt4Decimals(current: number | null | undefined, desired: number): boolean {
  if (!Number.isFinite(desired) || desired < 0) return false;
  if (current === null || current === undefined || !Number.isFinite(current)) {
    return desired > 0;
  }
  return Math.round(current * 10000) !== Math.round(desired * 10000);
}

export function evaluatePricePair(normalTlRaw: number, discountTlRaw: number): EvaluatedPricePair {
  const normalTl = Number.isFinite(normalTlRaw) && normalTlRaw > 0 ? round4(normalTlRaw) : 0;
  const discountRaw = Number.isFinite(discountTlRaw) && discountTlRaw > 0 ? round4(discountTlRaw) : 0;

  if (normalTl <= 0) {
    if (discountRaw > 0) {
      // Only a single price exists in ERP (no separate list price) -> treat as normal non-discounted price
      return {
        hasValidErpPrice: true,
        normalTl: discountRaw,
        discountTl: 0,
        isDiscounted: false,
        invalidDiscount: false,
        invalidReason: null,
      };
    }
    return {
      hasValidErpPrice: false,
      normalTl: 0,
      discountTl: 0,
      isDiscounted: false,
      invalidDiscount: false,
      invalidReason: null,
    };
  }

  if (discountRaw <= 0) {
    return {
      hasValidErpPrice: true,
      normalTl,
      discountTl: 0,
      isDiscounted: false,
      invalidDiscount: false,
      invalidReason: null,
    };
  }

  const normalScaled = Math.round(normalTl * 10000);
  const discountScaled = Math.round(discountRaw * 10000);

  if (discountScaled < normalScaled) {
    return {
      hasValidErpPrice: true,
      normalTl,
      discountTl: discountRaw,
      isDiscounted: true,
      invalidDiscount: false,
      invalidReason: null,
    };
  }

  if (discountScaled === normalScaled) {
    return {
      hasValidErpPrice: true,
      normalTl,
      discountTl: 0,
      isDiscounted: false,
      invalidDiscount: false,
      invalidReason: null,
    };
  }

  // discountRaw > normalTl -> invalid discount
  return {
    hasValidErpPrice: true,
    normalTl,
    discountTl: 0,
    isDiscounted: false,
    invalidDiscount: true,
    invalidReason: `İndirimli satış fiyatı (${discountRaw}) normal satış fiyatından (${normalTl}) büyük olamaz.`,
  };
}

export function computeModelPriceContext(skus: readonly ErpSkuPriceInput[]): ModelPriceContext {
  let vatBps = 1000;
  let vatAssigned = false;

  let activeNormalTl = 0;
  let activeDiscountTl = 0;
  let anyNormalTl = 0;
  let anyDiscountTl = 0;

  let hasAnyValidPrice = false;
  let hasAnyValidDiscount = false;
  let hasAnyInvalidDiscount = false;
  let invalidDiscountReason: string | null = null;

  for (const s of skus) {
    const skuVatBps = normalizeVatBps(s.vat_rate_bps, vatAssigned ? vatBps : 1000);
    if (!vatAssigned && typeof s.vat_rate_bps === "number" && Number.isFinite(s.vat_rate_bps) && s.vat_rate_bps >= 0) {
      vatBps = skuVatBps;
      vatAssigned = true;
    }

    const rawNormalTl = minorToVatExcludedTl(Number(s.site_list_minor ?? 0), skuVatBps);
    const rawDiscountTl = minorToVatExcludedTl(Number(s.site_sale_minor ?? 0), skuVatBps);
    const ev = evaluatePricePair(rawNormalTl, rawDiscountTl);

    if (ev.hasValidErpPrice) hasAnyValidPrice = true;
    if (ev.isDiscounted) hasAnyValidDiscount = true;
    if (ev.invalidDiscount) {
      hasAnyInvalidDiscount = true;
      if (!invalidDiscountReason) invalidDiscountReason = ev.invalidReason;
    }

    const qty = Math.max(0, Math.round(Number(s.stock_quantity ?? 0)));
    if (ev.normalTl > anyNormalTl) anyNormalTl = ev.normalTl;
    if (ev.isDiscounted && ev.discountTl > anyDiscountTl) anyDiscountTl = ev.discountTl;
    if (qty > 0) {
      if (ev.normalTl > activeNormalTl) activeNormalTl = ev.normalTl;
      if (ev.isDiscounted && ev.discountTl > activeDiscountTl) activeDiscountTl = ev.discountTl;
    }
  }

  const effectiveNormalTl = activeNormalTl > 0 ? activeNormalTl : anyNormalTl;
  const effectiveDiscountRaw = activeDiscountTl > 0 ? activeDiscountTl : anyDiscountTl;
  const parentEval = evaluatePricePair(effectiveNormalTl, effectiveDiscountRaw);

  const vatDiv = 1 + vatBps / 10000;
  const shouldClearDiscount = hasAnyValidPrice && !hasAnyValidDiscount && !hasAnyInvalidDiscount;

  return {
    vatBps,
    vatDiv,
    modelListTl: parentEval.normalTl,
    modelSaleTl: parentEval.isDiscounted ? parentEval.discountTl : 0,
    hasValidErpPrice: hasAnyValidPrice,
    hasAnyValidDiscount: hasAnyValidDiscount || parentEval.isDiscounted,
    hasAnyInvalidDiscount,
    invalidDiscountReason,
    shouldClearDiscount,
  };
}

/**
 * Resolves VAT-excluded normal & discounted prices for a single variant.
 * Preserves each variant's OWN valid ERP price regardless of stock quantity (including 0-stock variants).
 */
export function resolveVariantVatExcludedPrices(
  sku: ErpSkuPriceInput | undefined,
  modelCtx: ModelPriceContext,
): VariantPriceResolution {
  if (!sku) {
    // Unmatched T-Soft variant: fall back to model context
    const ev = evaluatePricePair(modelCtx.modelListTl, modelCtx.modelSaleTl);
    return {
      listTl: ev.normalTl,
      saleTl: ev.isDiscounted ? ev.discountTl : 0,
      hasValidErpPrice: ev.hasValidErpPrice,
      isDiscounted: ev.isDiscounted,
      invalidDiscount: ev.invalidDiscount,
      invalidReason: ev.invalidReason,
    };
  }

  const skuVatBps = normalizeVatBps(sku.vat_rate_bps, modelCtx.vatBps);
  const rawNormalTl = minorToVatExcludedTl(Number(sku.site_list_minor ?? 0), skuVatBps);
  const rawDiscountTl = minorToVatExcludedTl(Number(sku.site_sale_minor ?? 0), skuVatBps);

  // If this matched ERP SKU has missing/zero price on BOTH normal and sale fields,
  // mark hasValidErpPrice = false so callers protect existing T-Soft prices.
  if (rawNormalTl <= 0 && rawDiscountTl <= 0) {
    return {
      listTl: 0,
      saleTl: 0,
      hasValidErpPrice: false,
      isDiscounted: false,
      invalidDiscount: false,
      invalidReason: null,
    };
  }

  const ev = evaluatePricePair(rawNormalTl, rawDiscountTl);
  return {
    listTl: ev.normalTl,
    saleTl: ev.isDiscounted ? ev.discountTl : 0,
    hasValidErpPrice: ev.hasValidErpPrice,
    isDiscounted: ev.isDiscounted,
    invalidDiscount: ev.invalidDiscount,
    invalidReason: ev.invalidReason,
  };
}

export interface VariantPriceDiffResult {
  readonly attrs: Record<string, unknown>;
  readonly priceChanged: boolean;
  readonly discountChanged: boolean;
}

/**
 * Builds minimal variant price patch attributes:
 * - Skips price fields when unchanged (so stock-only updates never write unnecessary prices)
 * - Clears `salePriceDiscount: 0` when ERP discount is removed and current variant has a positive discount
 * - Protects existing T-Soft prices when ERP price is missing (`!desired.hasValidErpPrice`)
 */
export function matchesPriorErpDiscount(
  currentDiscount: number | null | undefined,
  priorErpDiscountTl: number | null | undefined,
): boolean {
  if (
    priorErpDiscountTl === null ||
    priorErpDiscountTl === undefined ||
    !Number.isFinite(priorErpDiscountTl) ||
    priorErpDiscountTl <= 0
  ) {
    return false;
  }
  if (
    currentDiscount === null ||
    currentDiscount === undefined ||
    !Number.isFinite(currentDiscount) ||
    currentDiscount <= 0
  ) {
    return false;
  }
  return !pricesDifferAt4Decimals(currentDiscount, priorErpDiscountTl);
}

export function computeRemainingVariantDiscountTl(
  variants: ReadonlyArray<{
    readonly stock: number;
    readonly salePrice: number | null | undefined;
    readonly salePriceDiscount: number | null | undefined;
  }>,
): number {
  let activeDiscount = 0;
  let anyDiscount = 0;
  for (const v of variants) {
    const disc = v.salePriceDiscount;
    if (disc === null || disc === undefined || !Number.isFinite(disc) || disc <= 0) continue;
    const price = v.salePrice;
    const hasValidPrice = price !== null && price !== undefined && Number.isFinite(price) && price > 0;
    if (hasValidPrice && Math.round(disc * 10000) >= Math.round(price * 10000)) continue;
    const roundedDisc = round4(disc);
    if (roundedDisc > anyDiscount) anyDiscount = roundedDisc;
    if (v.stock > 0 && roundedDisc > activeDiscount) activeDiscount = roundedDisc;
  }
  return activeDiscount > 0 ? activeDiscount : anyDiscount;
}

export function buildVariantPricePatchAttrs(params: {
  readonly currentSalePrice: number | null | undefined;
  readonly currentSalePriceDiscount: number | null | undefined;
  readonly desired: VariantPriceResolution;
  readonly protectZeroPrice: boolean;
  readonly canClearDiscount: boolean;
  readonly priorErpDiscountTl?: number | null;
}): VariantPriceDiffResult {
  const { currentSalePrice, currentSalePriceDiscount, desired, protectZeroPrice, canClearDiscount, priorErpDiscountTl } = params;
  const attrs: Record<string, unknown> = {};
  let priceChanged = false;
  let discountChanged = false;

  if (!desired.hasValidErpPrice) {
    return { attrs, priceChanged, discountChanged };
  }

  if (desired.listTl > 0 && (!protectZeroPrice || desired.listTl > 0)) {
    if (pricesDifferAt4Decimals(currentSalePrice, desired.listTl)) {
      attrs.salePrice = desired.listTl;
      priceChanged = true;
    }
  }

  const canSafelyClear =
    canClearDiscount &&
    (priorErpDiscountTl === undefined || matchesPriorErpDiscount(currentSalePriceDiscount, priorErpDiscountTl));

  if (desired.isDiscounted && desired.saleTl > 0) {
    const erpDiscountUnchanged =
      priorErpDiscountTl !== undefined &&
      priorErpDiscountTl !== null &&
      Number.isFinite(priorErpDiscountTl) &&
      priorErpDiscountTl > 0 &&
      !pricesDifferAt4Decimals(priorErpDiscountTl, desired.saleTl);
    const hasValidManualOverride =
      currentSalePriceDiscount !== null &&
      currentSalePriceDiscount !== undefined &&
      Number.isFinite(currentSalePriceDiscount) &&
      currentSalePriceDiscount > 0 &&
      (desired.listTl <= 0 || Math.round(currentSalePriceDiscount * 10000) < Math.round(desired.listTl * 10000)) &&
      pricesDifferAt4Decimals(currentSalePriceDiscount, desired.saleTl);
    if (erpDiscountUnchanged && hasValidManualOverride) {
      // ERP discount did not change since last push; preserve store admin's manual campaign override
    } else if (pricesDifferAt4Decimals(currentSalePriceDiscount, desired.saleTl)) {
      attrs.salePriceDiscount = desired.saleTl;
      discountChanged = true;
    }
  } else if (!desired.invalidDiscount) {
    const effectiveNormalTl =
      desired.listTl > 0
        ? desired.listTl
        : currentSalePrice !== null && currentSalePrice !== undefined && Number.isFinite(currentSalePrice) && currentSalePrice > 0
          ? currentSalePrice
          : 0;
    const hasInvalidHigherDiscount =
      currentSalePriceDiscount !== null &&
      currentSalePriceDiscount !== undefined &&
      Number.isFinite(currentSalePriceDiscount) &&
      currentSalePriceDiscount > 0 &&
      effectiveNormalTl > 0 &&
      Math.round(currentSalePriceDiscount * 10000) > Math.round(effectiveNormalTl * 10000);
    const hadEqualPriceAndDiscount =
      currentSalePrice !== null &&
      currentSalePrice !== undefined &&
      Number.isFinite(currentSalePrice) &&
      currentSalePrice > 0 &&
      currentSalePriceDiscount !== null &&
      currentSalePriceDiscount !== undefined &&
      Number.isFinite(currentSalePriceDiscount) &&
      currentSalePriceDiscount > 0 &&
      !pricesDifferAt4Decimals(currentSalePrice, currentSalePriceDiscount);
    if ((hasInvalidHigherDiscount || (hadEqualPriceAndDiscount && priceChanged)) && desired.listTl > 0) {
      // Corrupt higher discount or non-discounted variant whose price changed (up or down): keep salePriceDiscount aligned with VAT-excluded list price
      attrs.salePriceDiscount = desired.listTl;
      discountChanged = true;
    } else if (
      canSafelyClear &&
      currentSalePriceDiscount !== null &&
      currentSalePriceDiscount !== undefined &&
      Number.isFinite(currentSalePriceDiscount) &&
      currentSalePriceDiscount > 0
    ) {
      attrs.salePriceDiscount = 0;
      discountChanged = true;
    }
  }

  return { attrs, priceChanged, discountChanged };
}

/**
 * Computes the ERP-managed discounted price to persist in `storefront_subproduct_add_state.confirmed_sale_tl`.
 * Never copies a live T-Soft manual campaign discount into `confirmed_sale_tl`, keeping ERP-managed and
 * manual T-Soft discounts strictly separated across syncs.
 */
export function nextConfirmedErpSaleTl(
  resolved: VariantPriceResolution,
  priorConfirmedSaleTl: number | null | undefined,
): number | null {
  if (!resolved.hasValidErpPrice || resolved.invalidDiscount) {
    return priorConfirmedSaleTl !== null &&
      priorConfirmedSaleTl !== undefined &&
      Number.isFinite(priorConfirmedSaleTl) &&
      priorConfirmedSaleTl > 0
      ? priorConfirmedSaleTl
      : null;
  }
  return resolved.isDiscounted && resolved.saleTl > 0 ? resolved.saleTl : null;
}

export interface ParentPricePatchDecision {
  readonly priceAttrs: Record<string, unknown>;
  readonly showWithDiscount: boolean | undefined;
}

/**
 * Computes minimal parent product price & `showWithDiscount` patch attributes.
 * Never touches visibility, categories, images, SEO, or unrelated flags.
 */
export function buildParentPriceAndDiscountAttrs(params: {
  readonly currentParent: {
    readonly price: number;
    readonly discountPrice: number;
    readonly showWithDiscount: boolean | null;
  } | null;
  readonly modelCtx: ModelPriceContext;
  readonly hadPriorErpDiscount: boolean;
  readonly priorParentErpDiscountTl?: number | null;
  readonly hasRemainingVariantDiscount?: boolean;
  readonly remainingVariantDiscountTl?: number | null;
}): ParentPricePatchDecision {
  const {
    currentParent,
    modelCtx,
    hadPriorErpDiscount,
    priorParentErpDiscountTl,
    hasRemainingVariantDiscount = false,
    remainingVariantDiscountTl,
  } = params;
  const priceAttrs: Record<string, unknown> = {};
  let showWithDiscount: boolean | undefined = undefined;

  if (!modelCtx.hasValidErpPrice) {
    return { priceAttrs, showWithDiscount };
  }

  if (modelCtx.modelListTl > 0) {
    if (!currentParent || pricesDifferAt4Decimals(currentParent.price, modelCtx.modelListTl)) {
      priceAttrs.price = modelCtx.modelListTl;
    }
  }

  if (modelCtx.hasAnyValidDiscount) {
    const erpParentDiscountUnchanged =
      modelCtx.modelSaleTl > 0 &&
      priorParentErpDiscountTl !== undefined &&
      priorParentErpDiscountTl !== null &&
      Number.isFinite(priorParentErpDiscountTl) &&
      priorParentErpDiscountTl > 0 &&
      !pricesDifferAt4Decimals(priorParentErpDiscountTl, modelCtx.modelSaleTl);
    const parentHasValidManualOverride =
      currentParent !== null &&
      currentParent.discountPrice > 0 &&
      (modelCtx.modelListTl <= 0 || Math.round(currentParent.discountPrice * 10000) < Math.round(modelCtx.modelListTl * 10000)) &&
      pricesDifferAt4Decimals(currentParent.discountPrice, modelCtx.modelSaleTl);
    if (erpParentDiscountUnchanged && parentHasValidManualOverride) {
      // ERP discount did not change since last push; preserve store admin's manual parent campaign override
      return { priceAttrs, showWithDiscount };
    }
    if (modelCtx.modelSaleTl > 0) {
      if (!currentParent || pricesDifferAt4Decimals(currentParent.discountPrice, modelCtx.modelSaleTl)) {
        priceAttrs.discountPrice = modelCtx.modelSaleTl;
      }
    }
    if (!currentParent || currentParent.showWithDiscount !== true) {
      showWithDiscount = true;
    }
    return { priceAttrs, showWithDiscount };
  }

  if (modelCtx.shouldClearDiscount) {
    const parentMatchesErpDiscount =
      priorParentErpDiscountTl !== undefined
        ? currentParent !== null && matchesPriorErpDiscount(currentParent.discountPrice, priorParentErpDiscountTl)
        : hadPriorErpDiscount;
    const validRemainingTl =
      remainingVariantDiscountTl !== undefined &&
      remainingVariantDiscountTl !== null &&
      Number.isFinite(remainingVariantDiscountTl) &&
      remainingVariantDiscountTl > 0 &&
      (modelCtx.modelListTl <= 0 || remainingVariantDiscountTl < modelCtx.modelListTl)
        ? round4(remainingVariantDiscountTl)
        : 0;
    const hasAnyRemainingDiscount = hasRemainingVariantDiscount || validRemainingTl > 0;
    const effectiveParentTl =
      modelCtx.modelListTl > 0 ? modelCtx.modelListTl : (currentParent && currentParent.price > 0 ? currentParent.price : 0);
    const parentHasInvalidHigherDiscount =
      currentParent !== null &&
      currentParent.discountPrice > 0 &&
      effectiveParentTl > 0 &&
      Math.round(currentParent.discountPrice * 10000) > Math.round(effectiveParentTl * 10000);

    if (hasAnyRemainingDiscount) {
      // Another variant still carries a valid discount (e.g. preserved manual campaign).
      // If parent was showing the now-removed ERP discount or a corrupt higher discount, update it to the remaining valid campaign.
      if ((parentMatchesErpDiscount || parentHasInvalidHigherDiscount) && validRemainingTl > 0) {
        if (!currentParent || pricesDifferAt4Decimals(currentParent.discountPrice, validRemainingTl)) {
          priceAttrs.discountPrice = validRemainingTl;
        }
        if (!currentParent || currentParent.showWithDiscount !== true) {
          showWithDiscount = true;
        }
      }
      return { priceAttrs, showWithDiscount };
    }

    const currentHasValidManualDiscount =
      currentParent !== null &&
      currentParent.showWithDiscount === true &&
      currentParent.discountPrice > 0 &&
      (currentParent.price <= 0 || currentParent.discountPrice < currentParent.price);
    const parentHadEqualPriceAndDiscount =
      currentParent !== null &&
      currentParent.price > 0 &&
      currentParent.discountPrice > 0 &&
      !pricesDifferAt4Decimals(currentParent.price, currentParent.discountPrice);

    if (parentMatchesErpDiscount || parentHasInvalidHigherDiscount || (parentHadEqualPriceAndDiscount && priceAttrs.price !== undefined)) {
      // Parent discount is verified to match the last ERP-managed discount (or is corrupt > normal price, or old equal price on price change) and no other valid discount remains
      if (!currentParent || currentParent.discountPrice > 0) {
        priceAttrs.discountPrice = 0;
      }
      if (!currentParent || currentParent.showWithDiscount !== false) {
        showWithDiscount = false;
      }
    } else if (!currentHasValidManualDiscount) {
      // No valid manual T-Soft campaign exists; clean up dangling showWithDiscount=true without valid discount
      if (currentParent && currentParent.showWithDiscount === true) {
        showWithDiscount = false;
      }
    }
    // Otherwise (manual campaign or uncertain origin): preserve!
  }

  return { priceAttrs, showWithDiscount };
}

export interface PlannedInvalidVariantDiscountRepair {
  readonly storefrontId: string;
  readonly groupKey: string;
  readonly productCode: string;
  readonly productName: string;
  readonly externalProductId: string;
  readonly variantId: string;
  readonly barcode: string;
  readonly sizeLabel: string;
  readonly vatRateBps: number;
  readonly oldSalePrice: number;
  readonly oldSalePriceDiscount: number;
  readonly newSalePrice: number;
  readonly newSalePriceDiscount: number;
  readonly isRealDiscount: boolean;
  readonly reason: string;
}

export interface InvalidVariantDiscountRepairPlanResult {
  readonly changes: readonly PlannedInvalidVariantDiscountRepair[];
  readonly skippedConflictedVariants: number;
  readonly matchedUniqueVariants: number;
}

/**
 * Pure planner that detects ONLY variants whose live T-Soft `salePriceDiscount` is strictly greater than
 * their VAT-excluded normal price (e.g. VAT-inclusive price leaked into `salePriceDiscount`).
 * Never flags healthy variants, valid manual campaigns, or valid ERP discounts.
 */
export function planInvalidVariantDiscountRepairs(params: {
  readonly storefrontId?: string;
  readonly groupKey: string;
  readonly productCode: string;
  readonly productName: string;
  readonly externalProductId: string;
  readonly liveVariants: ReadonlyArray<{
    readonly id: string;
    readonly barcode: string;
    readonly typeName2?: string;
    readonly salePrice: number | null;
    readonly salePriceDiscount: number | null;
  }>;
  readonly erpSkus: ReadonlyArray<
    ErpSkuPriceInput & {
      readonly barcode: string;
      readonly size_name?: string;
      readonly size_code?: string;
    }
  >;
}): InvalidVariantDiscountRepairPlanResult {
  const liveByBarcode = new Map<string, Array<(typeof params.liveVariants)[number]>>();
  for (const lv of params.liveVariants) {
    const bc = lv.barcode.trim().toUpperCase();
    if (!bc) continue;
    const arr = liveByBarcode.get(bc) ?? [];
    arr.push(lv);
    liveByBarcode.set(bc, arr);
  }

  const erpByBarcode = new Map<string, Array<(typeof params.erpSkus)[number]>>();
  for (const sku of params.erpSkus) {
    const bc = sku.barcode.trim().toUpperCase();
    if (!bc) continue;
    const arr = erpByBarcode.get(bc) ?? [];
    arr.push(sku);
    erpByBarcode.set(bc, arr);
  }

  const modelCtx = computeModelPriceContext(params.erpSkus);
  const changes: PlannedInvalidVariantDiscountRepair[] = [];
  let skippedConflictedVariants = 0;
  let matchedUniqueVariants = 0;

  for (const [bcUpper, liveArr] of liveByBarcode.entries()) {
    const erpArr = erpByBarcode.get(bcUpper);
    if (!erpArr || erpArr.length === 0) continue;
    if (liveArr.length > 1 || erpArr.length > 1) {
      skippedConflictedVariants += liveArr.length;
      continue;
    }
    const lv = liveArr[0];
    const sku = erpArr[0];
    if (!lv || !sku) continue;
    matchedUniqueVariants += 1;

    const resolved = resolveVariantVatExcludedPrices(sku, modelCtx);
    if (!resolved.hasValidErpPrice || resolved.invalidDiscount || resolved.listTl <= 0) {
      continue;
    }

    const liveDisc = lv.salePriceDiscount;
    if (liveDisc === null || liveDisc === undefined || !Number.isFinite(liveDisc) || liveDisc <= 0) {
      continue;
    }
    const effectiveNormalTl = resolved.listTl;
    if (Math.round(liveDisc * 10000) <= Math.round(effectiveNormalTl * 10000)) {
      // Healthy non-discounted variant (<= normal) or valid discount (< normal) — never touch
      continue;
    }

    const skuVatBps = normalizeVatBps(sku.vat_rate_bps, modelCtx.vatBps);
    const newSalePrice = resolved.listTl;
    const newSalePriceDiscount = resolved.isDiscounted && resolved.saleTl > 0 ? resolved.saleTl : resolved.listTl;
    const oldSalePrice = lv.salePrice !== null && Number.isFinite(lv.salePrice) ? lv.salePrice : 0;
    changes.push({
      storefrontId: params.storefrontId ?? "",
      groupKey: params.groupKey,
      productCode: params.productCode,
      productName: params.productName,
      externalProductId: params.externalProductId,
      variantId: lv.id,
      barcode: lv.barcode.trim(),
      sizeLabel: (sku.size_name || sku.size_code || lv.typeName2 || "").trim(),
      vatRateBps: skuVatBps,
      oldSalePrice,
      oldSalePriceDiscount: liveDisc,
      newSalePrice,
      newSalePriceDiscount,
      isRealDiscount: resolved.isDiscounted,
      reason: `İndirimli satış fiyatı (${liveDisc}) normal satış fiyatından (${effectiveNormalTl}) büyük → ${newSalePrice} / ${newSalePriceDiscount}`,
    });
  }

  return { changes, skippedConflictedVariants, matchedUniqueVariants };
}
