import type { CargoLabelResponse, PicklistResponse } from "@omni-commerce/shared-contracts";
import { buildCode128Svg, renderZplToDataUrlAsync } from "./zplRenderer";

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

export async function printCargoLabel100x150(
  label: CargoLabelResponse,
): Promise<{ readonly ok: boolean; readonly silent?: boolean; readonly printer?: string; readonly error?: string }> {
  const { offsetXMm, offsetYMm, scalePct } = label.margin;
  let bodyMarkup = "";

  if (label.format === "png" && label.imageDataUrl) {
    bodyMarkup = `<img src="${label.imageDataUrl}" class="label-img" alt="Kargo Barkodu" />`;
  } else if (label.format === "zpl" && label.zpl) {
    const pngUrl = await renderZplToDataUrlAsync(label.zpl, label.zplSize, label.zplRotation);
    bodyMarkup = `<img src="${pngUrl}" class="label-img" alt="Kargo Barkodu" />`;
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
  .label-img { width: 100%; height: 100%; object-fit: contain; display: block; }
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
    return await window.desktopBridge.printLabelHtml(html);
  }
  openPrintWindow(html, `Kargo Barkodu - ${label.orderCode}`);
  return { ok: true, silent: false };
}

export function printPicklistA5(picklist: PicklistResponse): void {
  const isBayi = picklist.scope === "bayi";
  let contentHtml = "";

  if (isBayi) {
    contentHtml = picklist.bayiGroups
      .map(
        (grp) => `
        <div class="group-box">
          <div class="group-head">
            <div><strong>${esc(grp.dealerName)}</strong> <span class="muted">(${esc(grp.cityDistrict)})</span></div>
            <div class="qty-pill">${grp.totalQty} Adet</div>
          </div>
          <div class="order-tags">Siparişler: ${esc(grp.orderCodes.join(", "))}</div>
          <table>
            <thead><tr><th>Ürün</th><th>Varyant</th><th>Barkod</th><th style="text-align:right">Adet</th></tr></thead>
            <tbody>
              ${grp.items
                .map(
                  (it) =>
                    `<tr><td>${esc(it.productName)}</td><td>${esc(it.variant || "-")}</td><td class="mono">${esc(it.barcode || "-")}</td><td style="text-align:right;font-weight:700">${it.qty}</td></tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>`,
      )
      .join("");
  } else {
    contentHtml = picklist.sections
      .map(
        (sec) => `
        <div class="group-box">
          <div class="group-head">
            <div><strong>${esc(sec.title)}</strong></div>
            <div class="qty-pill">${sec.totalQty} Adet</div>
          </div>
          <table>
            <thead><tr><th>Ürün</th><th>Varyant</th><th>Barkod</th><th style="text-align:right">Adet</th></tr></thead>
            <tbody>
              ${sec.items
                .map(
                  (it) =>
                    `<tr><td>${esc(it.productName)}</td><td>${esc(it.variant || "-")}</td><td class="mono">${esc(it.barcode || "-")}</td><td style="text-align:right;font-weight:700">${it.qty}</td></tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>`,
      )
      .join("");
  }

  const html = `<!doctype html>
<html lang="tr">
<head>
<meta charset="utf-8" />
<style>
  @page { size: A5 portrait; margin: 8mm; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 9pt; }
  .top { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid #111; padding-bottom: 4px; margin-bottom: 8px; }
  .top h1 { margin: 0; font-size: 13pt; }
  .meta { font-size: 8.5pt; color: #444; }
  .group-box { border: 1px solid #bbb; border-radius: 4px; margin-bottom: 8px; page-break-inside: avoid; }
  .group-head { display: flex; justify-content: space-between; align-items: center; background: #f3f4f6; padding: 5px 8px; border-bottom: 1px solid #ccc; }
  .qty-pill { font-weight: 700; font-size: 9pt; }
  .order-tags { padding: 4px 8px; font-size: 8pt; color: #444; border-bottom: 1px dashed #ddd; }
  .muted { color: #555; font-size: 8pt; }
  table { width: 100%; border-collapse: collapse; font-size: 8.5pt; }
  th, td { padding: 4px 6px; border-bottom: 1px solid #e5e7eb; text-align: left; }
  th { font-size: 7.5pt; text-transform: uppercase; color: #555; }
  .mono { font-family: monospace; font-size: 8pt; }
</style>
</head>
<body>
  <div class="top">
    <h1>${isBayi ? "Bayi Siparişleri Toplama Listesi" : "Sipariş Toplama Listesi"}</h1>
    <div class="meta">${esc(picklist.generatedAt)} · ${picklist.orderCount} Sipariş · ${picklist.totalQty} Adet</div>
  </div>
  ${contentHtml || "<p>Yazdırılacak sipariş bulunamadı.</p>"}
</body>
</html>`;

  openPrintWindow(html, isBayi ? "Bayi Siparişleri Listesi" : "Sipariş Toplama Listesi");
}
