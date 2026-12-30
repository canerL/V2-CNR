import type { CargoLabelResponse, PicklistResponse } from "@omni-commerce/shared-contracts";
import { loadPrinterPreferences, type PicklistPaperMode } from "./printerPrefs";
import { buildCode128Svg, buildZplRenderOptionsForLabel, renderZplToResultAsync, resolveZplPrintMargin } from "./zplRenderer";

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function openPrintWindow(html: string, title: string): void {
  const existing = document.getElementById("__omni_print_iframe__");
  if (existing) existing.remove();

  const iframe = document.createElement("iframe");
  iframe.id = "__omni_print_iframe__";
  iframe.title = title;
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  iframe.style.visibility = "hidden";
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow?.document;
  if (!doc || !iframe.contentWindow) {
    iframe.remove();
    alert("Yazdırma alanı oluşturulamadı.");
    return;
  }

  doc.open();
  doc.write(html);
  doc.close();
  doc.title = title;

  const triggerPrint = () => {
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } finally {
      window.setTimeout(() => {
        iframe.remove();
      }, 60_000);
    }
  };

  // Görsellerin (PNG / dataURL) tam yüklenmesini bekle
  const imgs = Array.from(doc.images);
  if (imgs.length === 0) {
    window.setTimeout(triggerPrint, 120);
    return;
  }
  let remaining = imgs.length;
  let fired = false;
  const done = () => {
    if (fired) return;
    remaining -= 1;
    if (remaining <= 0) {
      fired = true;
      window.setTimeout(triggerPrint, 120);
    }
  };
  for (const img of imgs) {
    if (img.complete) {
      done();
    } else {
      img.addEventListener("load", done, { once: true });
      img.addEventListener("error", done, { once: true });
    }
  }
  window.setTimeout(() => {
    if (!fired) {
      fired = true;
      triggerPrint();
    }
  }, 1500);
}

export function isDhlOfficialLabelBlocked(
  label: Pick<CargoLabelResponse, "official" | "format" | "cargo"> | null | undefined,
): boolean {
  if (!label || label.official || label.format !== "fallback") return false;
  return /\b(dhl|mng)\b/i.test(label.cargo || "");
}

export async function printCargoLabel100x150(
  label: CargoLabelResponse,
): Promise<{
  readonly ok: boolean;
  readonly silent?: boolean;
  readonly printer?: string;
  readonly error?: string;
  readonly warnings?: readonly string[];
}> {
  if (isDhlOfficialLabelBlocked(label)) {
    return {
      ok: false,
      error:
        label.note ||
        "Resmi DHL etiketi alınamadığı için basit Code128 referans etiketi resmi barkod gibi yazdırılamaz.",
    };
  }
  let { offsetXMm, offsetYMm, scalePct } = label.margin;
  let bodyMarkup = "";
  let renderWarnings: readonly string[] | undefined;

  if (label.format === "png" && label.imageDataUrl) {
    bodyMarkup = `<img src="${label.imageDataUrl}" class="label-img" alt="Kargo Barkodu" />`;
  } else if (label.format === "zpl" && label.zpl) {
    const rendered = await renderZplToResultAsync(
      label.zpl,
      label.zplSize,
      label.zplRotation,
      buildZplRenderOptionsForLabel(label),
    );
    if (!rendered.ok || !rendered.dataUrl) {
      return {
        ok: false,
        error: rendered.error || "ZPL kargo etiketindeki barkod çizilemediği için yazdırma iptal edildi.",
      };
    }
    renderWarnings = rendered.warnings;
    const boundsCheck = resolveZplPrintMargin(rendered, label.margin);
    ({ offsetXMm, offsetYMm, scalePct } = boundsCheck.margin);
    if (!boundsCheck.ok) {
      return {
        ok: false,
        error: boundsCheck.error || "Kare barkod etiket sınırlarının dışında kaldığı için yazdırma durduruldu.",
      };
    }
    bodyMarkup = `<img src="${rendered.dataUrl}" class="label-img" alt="Kargo Barkodu" />`;
  } else if (label.fallbackData) {
    const fb = label.fallbackData;
    const svg = buildCode128Svg(fb.trackingNumber || fb.orderCode, 76, 2);
    const itemsHtml = fb.items
      .slice(0, 8)
      .map(
        (it) =>
          `<tr><td>${esc(it.name)}${it.variant ? ` <small>(${esc(it.variant)})</small>` : ""}</td><td style="text-align:right;font-weight:700">${it.qty}</td></tr>`,
      )
      .join("");
    bodyMarkup = `
      <div class="fb-card">
        <div class="fb-head">
          <div>
            <div class="fb-carrier">${esc(fb.cargo)}</div>
            <div class="fb-channel">${esc(fb.channelLabel)}</div>
          </div>
          <div class="fb-desi">DESİ: ${fb.desi}</div>
        </div>
        <div class="fb-barcode">
          ${svg}
          <div class="fb-code">${esc(fb.trackingNumber || fb.orderCode)}</div>
        </div>
        <div class="fb-section">
          <div class="fb-label">SİPARİŞ NO</div>
          <div class="fb-val-lg">${esc(fb.orderCode)}</div>
        </div>
        <div class="fb-section">
          <div class="fb-label">ALICI</div>
          <div class="fb-val">${esc(fb.customerName)}</div>
          ${fb.customerSub ? `<div class="fb-sub">${esc(fb.customerSub)}</div>` : ""}
          ${fb.phone ? `<div class="fb-sub">Tel: ${esc(fb.phone)}</div>` : ""}
          ${fb.addressSummary ? `<div class="fb-addr">${esc(fb.addressSummary)}</div>` : ""}
        </div>
        ${
          itemsHtml
            ? `<table class="fb-table"><thead><tr><th>Ürün</th><th style="text-align:right">Adet</th></tr></thead><tbody>${itemsHtml}</tbody></table>`
            : ""
        }
      </div>
    `;
  }

  const html = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8" />
<style>
  @page { size: 100mm 150mm; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100mm; height: 150mm; background: #fff; font-family: Arial, Helvetica, sans-serif; overflow: hidden; }
  .stage {
    width: 100mm; height: 150mm; padding: 3mm;
    transform: translate(${offsetXMm}mm, ${offsetYMm}mm) scale(${scalePct / 100});
    transform-origin: top left;
  }
  .label-img { width: 100%; height: 100%; object-fit: contain; display: block; image-rendering: -webkit-optimize-contrast; image-rendering: crisp-edges; }
  .fb-card { border: 1.5px solid #000; border-radius: 2mm; padding: 3mm; height: 144mm; display: flex; flex-direction: column; gap: 2.5mm; }
  .fb-head { display: flex; justify-content: space-between; align-items: center; border-bottom: 1.5px solid #000; padding-bottom: 2mm; }
  .fb-carrier { font-size: 16pt; font-weight: 800; }
  .fb-channel { font-size: 9pt; color: #333; }
  .fb-desi { font-size: 11pt; font-weight: 700; border: 1.5px solid #000; padding: 1mm 2.5mm; border-radius: 1.5mm; }
  .fb-barcode { text-align: center; padding: 2mm 0; border-bottom: 1px dashed #666; }
  .fb-code { font-family: monospace; font-size: 11pt; font-weight: 700; margin-top: 1mm; letter-spacing: 0.6px; }
  .fb-section { border-bottom: 1px solid #ddd; padding-bottom: 1.5mm; }
  .fb-label { font-size: 7.5pt; font-weight: 700; color: #555; text-transform: uppercase; }
  .fb-val-lg { font-size: 13pt; font-weight: 800; font-family: monospace; }
  .fb-val { font-size: 11pt; font-weight: 700; }
  .fb-sub { font-size: 8.5pt; color: #222; }
  .fb-addr { font-size: 8.5pt; line-height: 1.3; margin-top: 1mm; }
  .fb-table { width: 100%; border-collapse: collapse; font-size: 8pt; margin-top: auto; }
  .fb-table th, .fb-table td { border-top: 1px solid #ccc; padding: 1mm 0.5mm; text-align: left; }
</style>
</head>
<body>
  <div class="stage">${bodyMarkup}</div>
</body>
</html>`;

  if (window.desktopBridge?.printLabelHtml) {
    const prefs = loadPrinterPreferences();
    const printOut = await window.desktopBridge.printLabelHtml(html, prefs.labelPrinter || undefined);
    return renderWarnings && renderWarnings.length > 0 ? { ...printOut, warnings: renderWarnings } : printOut;
  }
  openPrintWindow(html, `Kargo Barkodu - ${label.orderCode}`);
  return renderWarnings && renderWarnings.length > 0
    ? { ok: true, silent: false, warnings: renderWarnings }
    : { ok: true, silent: false };
}

export interface PicklistCategoryBucket {
  readonly categoryLabel: string;
  readonly items: readonly PicklistResponse["sections"][number]["items"][number][];
}

const PICKLIST_CAT_LABELS = [
  "AYAKKABILAR",
  "BOTLAR",
  "SANDALETLER",
  "TERLİKLER",
  "ÇANTA & AKSESUAR",
] as const;

function classifyPicklistCategoryIndex(productName: string): number {
  const up = productName.toLocaleUpperCase("tr-TR");
  if (
    up.includes("ÇANTA") ||
    up.includes("CANTA") ||
    up.includes("CÜZDAN") ||
    up.includes("CUZDAN") ||
    up.includes("KEMER") ||
    up.includes("TABANLIK") ||
    up.includes("BAKIM") ||
    up.includes("SPREY") ||
    up.includes("ÇORAP") ||
    up.includes("CORAP")
  ) {
    return 4;
  }
  if (up.includes("TERLİK") || up.includes("TERLIK") || up.includes("SABO") || up.includes("MULE")) {
    return 3;
  }
  if (up.includes("SANDALET")) {
    return 2;
  }
  if (up.includes("BOT") || up.includes("ÇİZME") || up.includes("CIZME") || up.includes("POSTAL")) {
    return 1;
  }
  return 0;
}

export function formatPicklistSectionTitle(rawTitle: string): string {
  const norm = rawTitle.trim().toLocaleLowerCase("tr-TR");
  if (norm === "kadın" || norm === "kadin") return "KADIN ÜRÜNLERİ";
  if (norm === "erkek") return "ERKEK ÜRÜNLERİ";
  if (norm === "diğer" || norm === "diger") return "DİĞER ÜRÜNLER";
  if (norm.includes("çanta") || norm.includes("canta")) return "ÇANTA & AKSESUAR";
  return rawTitle.toLocaleUpperCase("tr-TR");
}

function hasFootwearOrApparelHint(items: readonly PicklistResponse["sections"][number]["items"][number][]): boolean {
  return items.some((it) =>
    /AYAKKABI|BOT|ÇİZME|CIZME|POSTAL|SANDALET|TERLİK|TERLIK|SABO|MULE|SNEAKER|LOAFER|BABET|ÇANTA|CANTA|CÜZDAN|CUZDAN|KEMER|TABANLIK|ÇORAP|CORAP/i.test(
      it.productName,
    ),
  );
}

export function groupPicklistSectionItems(
  section: PicklistResponse["sections"][number],
): readonly PicklistCategoryBucket[] {
  const formattedTitle = formatPicklistSectionTitle(section.title);
  const showSubCategories = formattedTitle !== "ÇANTA & AKSESUAR";

  if (!showSubCategories) {
    const sorted = [...section.items].sort(
      (a, b) =>
        a.productName.localeCompare(b.productName, "tr") ||
        (a.variant || "").localeCompare(b.variant || "", "tr"),
    );
    return [{ categoryLabel: "", items: sorted }];
  }

  // White-label fallback: non-footwear tenants get a clean generic "ÜRÜNLER" header
  if (!hasFootwearOrApparelHint(section.items)) {
    const sorted = [...section.items].sort(
      (a, b) =>
        a.productName.localeCompare(b.productName, "tr") ||
        (a.variant || "").localeCompare(b.variant || "", "tr"),
    );
    return [{ categoryLabel: "ÜRÜNLER", items: sorted }];
  }

  const byCat = new Map<number, Array<PicklistResponse["sections"][number]["items"][number]>>();
  for (const item of section.items) {
    const idx = classifyPicklistCategoryIndex(item.productName);
    const list = byCat.get(idx);
    if (list) list.push(item);
    else byCat.set(idx, [item]);
  }

  return Array.from(byCat.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([idx, list]) => ({
      categoryLabel: PICKLIST_CAT_LABELS[idx] ?? "AYAKKABILAR",
      items: list.sort(
        (a, b) =>
          a.productName.localeCompare(b.productName, "tr") ||
          (a.variant || "").localeCompare(b.variant || "", "tr"),
      ),
    }));
}

interface PrintablePicklistSection {
  readonly title: string;
  readonly subTitle?: string;
  readonly totalQty: number;
  readonly rows: ReadonlyArray<
    | { readonly kind: "cat"; readonly label: string }
    | { readonly kind: "item"; readonly productName: string; readonly variant: string; readonly qty: number; readonly categoryLabel: string }
  >;
}

interface PrintablePageBlock {
  readonly title: string;
  readonly subTitle?: string;
  readonly totalQty: number;
  readonly isContinuation: boolean;
  readonly rowsHtml: string[];
}

export function buildPicklistA5Html(
  picklist: PicklistResponse,
  paperMode: PicklistPaperMode = "a5_a4_tray_center",
): string {
  const isBayi = picklist.scope === "bayi";
  const sourceSections: PrintablePicklistSection[] = [];

  if (isBayi) {
    for (const grp of picklist.bayiGroups) {
      sourceSections.push({
        title: grp.dealerName,
        subTitle: `${grp.cityDistrict || "-"} · Siparişler: ${grp.orderCodes.join(", ")}`,
        totalQty: grp.totalQty,
        rows: grp.items.map((it) => ({
          kind: "item" as const,
          productName: it.productName,
          variant: it.variant || "—",
          qty: it.qty,
          categoryLabel: "",
        })),
      });
    }
  } else {
    for (const sec of picklist.sections) {
      const heading = formatPicklistSectionTitle(sec.title);
      const buckets = groupPicklistSectionItems(sec);
      const flatRows: Array<
        | { readonly kind: "cat"; readonly label: string }
        | { readonly kind: "item"; readonly productName: string; readonly variant: string; readonly qty: number; readonly categoryLabel: string }
      > = [];
      for (const bucket of buckets) {
        if (bucket.categoryLabel) {
          flatRows.push({ kind: "cat", label: bucket.categoryLabel });
        }
        for (const it of bucket.items) {
          flatRows.push({
            kind: "item",
            productName: it.productName,
            variant: it.variant || "—",
            qty: it.qty,
            categoryLabel: bucket.categoryLabel,
          });
        }
      }
      sourceSections.push({
        title: heading,
        totalQty: sec.totalQty,
        rows: flatRows,
      });
    }
  }

  // Paginate strictly into target paper height (~195mm for A5, ~275mm for A4)
  const MAX_UNITS_PER_A5_PAGE = paperMode === "a4_full" ? 44 : 30;
  const pages: PrintablePageBlock[][] = [];
  let currentPage: PrintablePageBlock[] = [];
  let usedUnits = 0;

  const pushPage = () => {
    if (currentPage.length > 0) {
      pages.push(currentPage);
      currentPage = [];
      usedUnits = 0;
    }
  };

  const renderItemRow = (productName: string, variant: string, qty: number): string =>
    `<tr><td class="chk-col"><span class="chk-box"></span></td><td class="name-col">${esc(productName)}</td><td class="var-col">${esc(variant || "—")}</td><td class="qty-col">${qty}</td></tr>`;

  const renderCatRow = (label: string): string =>
    `<tr class="cat-row"><td colspan="4">${esc(label)}</td></tr>`;

  for (const sec of sourceSections) {
    if (sec.rows.length === 0) continue;
    const headerUnits = sec.subTitle ? 3.0 : 2.3;
    const minNeededForSection = headerUnits + 2.5;
    if (currentPage.length > 0 && usedUnits + minNeededForSection > MAX_UNITS_PER_A5_PAGE) {
      pushPage();
    }

    let activeBlock: PrintablePageBlock = {
      title: sec.title,
      ...(sec.subTitle ? { subTitle: sec.subTitle } : {}),
      totalQty: sec.totalQty,
      isContinuation: false,
      rowsHtml: [],
    };
    currentPage.push(activeBlock);
    usedUnits += headerUnits + (currentPage.length > 1 ? 0.9 : 0);

    for (let i = 0; i < sec.rows.length; i++) {
      const row = sec.rows[i];
      if (!row) continue;

      if (row.kind === "cat") {
        // Avoid orphaned category header at the bottom of an A5 page
        const nextRow = sec.rows[i + 1];
        const nextItemUnits =
          nextRow && nextRow.kind === "item" && nextRow.productName.length > 42 ? 1.65 : 1.0;
        if (usedUnits + 1.3 + nextItemUnits > MAX_UNITS_PER_A5_PAGE && activeBlock.rowsHtml.length > 0) {
          pushPage();
          activeBlock = {
            title: sec.title,
            ...(sec.subTitle ? { subTitle: sec.subTitle } : {}),
            totalQty: sec.totalQty,
            isContinuation: true,
            rowsHtml: [],
          };
          currentPage.push(activeBlock);
          usedUnits += headerUnits;
        }
        activeBlock.rowsHtml.push(renderCatRow(row.label));
        usedUnits += 1.3;
      } else {
        const itemUnits = row.productName.length > 42 ? 1.65 : 1.0;
        if (usedUnits + itemUnits > MAX_UNITS_PER_A5_PAGE && activeBlock.rowsHtml.length > 0) {
          pushPage();
          activeBlock = {
            title: sec.title,
            ...(sec.subTitle ? { subTitle: sec.subTitle } : {}),
            totalQty: sec.totalQty,
            isContinuation: true,
            rowsHtml: [],
          };
          currentPage.push(activeBlock);
          usedUnits += headerUnits;
          if (row.categoryLabel) {
            activeBlock.rowsHtml.push(renderCatRow(row.categoryLabel));
            usedUnits += 1.3;
          }
        }
        activeBlock.rowsHtml.push(renderItemRow(row.productName, row.variant, row.qty));
        usedUnits += itemUnits;
      }
    }
  }
  pushPage();

  const totalPages = pages.length;
  const pagesHtml = pages
    .map((blocks, pageIdx) => {
      const pageBadge = totalPages > 1 ? ` · Sayfa ${pageIdx + 1}/${totalPages}` : "";
      const innerHtml = blocks
        .map(
          (blk) => `
          <section class="sheet">
            <header class="sheet-head">
              <div>
                <h1>${esc(blk.title)}${blk.isContinuation ? " (Devam)" : ""}</h1>
                ${blk.subTitle ? `<div class="sheet-sub">${esc(blk.subTitle)}</div>` : ""}
              </div>
              <div class="sheet-meta">
                <span>${esc(picklist.generatedAt)}${esc(pageBadge)}</span>
                <strong>Toplam: ${blk.totalQty} adet</strong>
              </div>
            </header>
            <table class="pick-table">
              <tbody>${blk.rowsHtml.join("")}</tbody>
            </table>
          </section>`,
        )
        .join("");
      return `<div class="a5-page">${innerHtml}</div>`;
    })
    .join("");

  const pageRule = paperMode === "a5_direct" ? "A5 portrait" : "A4 portrait";
  const bodyWidth = paperMode === "a5_direct" ? "148mm" : "210mm";
  const frameWidth = paperMode === "a4_full" ? "210mm" : "148mm";
  const framePadding = paperMode === "a4_full" ? "10mm 12mm 8mm 12mm" : "7mm 8mm 6mm 8mm";

  return `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8" />
<title>${isBayi ? "Bayi Sipariş Toplama Listesi (A5)" : "Sipariş Toplama Listesi (A5)"}</title>
<style>
  @page { size: ${pageRule}; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: ${bodyWidth}; background: #fff; font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 9pt; line-height: 1.3; }
  .a5-page { width: ${frameWidth}; margin: 0 auto; padding: ${framePadding}; }
  .a5-page + .a5-page { page-break-before: always; break-before: page; }
  .sheet { width: 100%; margin-bottom: 12px; }
  .sheet:last-child { margin-bottom: 0; }
  .sheet-head { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #000; padding-bottom: 4px; margin-bottom: 5px; gap: 8px; }
  .sheet-head h1 { margin: 0; font-size: 12.5pt; font-weight: 900; letter-spacing: 0.3px; }
  .sheet-sub { font-size: 7.5pt; color: #444; margin-top: 2px; }
  .sheet-meta { display: flex; gap: 8px; font-size: 7.8pt; align-items: baseline; white-space: nowrap; }
  .sheet-meta strong { font-size: 9pt; }
  .pick-table { width: 100%; border-collapse: collapse; font-size: 8.5pt; }
  .pick-table td { border-bottom: 1px solid #bbb; padding: 3.5px 4px; text-align: left; vertical-align: middle; }
  .pick-table tr { page-break-inside: avoid; break-inside: avoid; }
  .cat-row td { background: #eaeaea; font-weight: 800; font-size: 7.8pt; letter-spacing: 0.4px; padding: 3px 5px; border-top: 1.5px solid #333; border-bottom: 1px solid #666; }
  .chk-col { width: 20px; text-align: center !important; }
  .chk-box { display: inline-block; width: 11px; height: 11px; border: 1.5px solid #000; border-radius: 1.5px; vertical-align: middle; }
  .name-col { font-weight: 600; }
  .var-col { white-space: nowrap; color: #222; }
  .qty-col { width: 30px; text-align: right !important; font-weight: 900; font-size: 9.8pt; font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
  ${pagesHtml || '<div class="a5-page"><p>Yazdırılacak sipariş bulunamadı.</p></div>'}
</body>
</html>`;
}

export async function printPicklistA5(
  picklist: PicklistResponse,
): Promise<{
  readonly ok: boolean;
  readonly cancelled?: boolean;
  readonly silent?: boolean;
  readonly printer?: string;
  readonly error?: string;
}> {
  const prefs = loadPrinterPreferences();
  const html = buildPicklistA5Html(picklist, prefs.picklistPaperMode);
  if (window.desktopBridge?.printA5Html) {
    return await window.desktopBridge.printA5Html(html, {
      ...(prefs.picklistPrinter ? { deviceName: prefs.picklistPrinter } : {}),
      paperMode: prefs.picklistPaperMode,
    });
  }
  openPrintWindow(
    html,
    picklist.scope === "bayi" ? "Bayi Sipariş Toplama Listesi (A5)" : "Sipariş Toplama Listesi (A5)",
  );
  return { ok: true, silent: false };
}
