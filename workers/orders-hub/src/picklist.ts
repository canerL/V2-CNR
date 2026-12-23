import type {
  BayiPicklistGroup,
  PicklistItemRow,
  PicklistResponse,
  PicklistSection,
} from "@omni-commerce/shared-contracts";
import type { AdapterOrderRecord } from "./adapters.js";
import { formatIstanbulDate } from "./adapters.js";

function classifyProductGroup(productName: string): "Kadın" | "Erkek" | "Çanta & Aksesuar" | "Diğer" {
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
    return "Çanta & Aksesuar";
  }
  if (up.includes("KADIN") || up.includes("BAYAN")) return "Kadın";
  if (up.includes("ERKEK")) return "Erkek";
  return "Diğer";
}

function mergeItems(
  entries: Array<{ productName: string; variant: string; barcode: string; qty: number; orderCode: string }>,
): PicklistItemRow[] {
  const map = new Map<
    string,
    { productName: string; variant: string; barcode: string; qty: number; orderCodes: Set<string> }
  >();
  for (const e of entries) {
    const key = `${e.productName.toLowerCase()}__${e.variant.toLowerCase()}__${e.barcode.toLowerCase()}`;
    const existing = map.get(key);
    if (existing) {
      existing.qty += e.qty;
      existing.orderCodes.add(e.orderCode);
    } else {
      map.set(key, {
        productName: e.productName,
        variant: e.variant,
        barcode: e.barcode,
        qty: e.qty,
        orderCodes: new Set([e.orderCode]),
      });
    }
  }
  return Array.from(map.values())
    .sort((a, b) => a.productName.localeCompare(b.productName, "tr"))
    .map((m) => ({
      productName: m.productName,
      variant: m.variant,
      barcode: m.barcode,
      qty: m.qty,
      orderCodes: Array.from(m.orderCodes),
    }));
}

export function buildNormalPicklist(orders: readonly AdapterOrderRecord[]): PicklistResponse {
  const buckets = new Map<
    string,
    Array<{ productName: string; variant: string; barcode: string; qty: number; orderCode: string }>
  >([
    ["Kadın", []],
    ["Erkek", []],
    ["Çanta & Aksesuar", []],
    ["Diğer", []],
  ]);

  let totalQty = 0;
  for (const order of orders) {
    const lines =
      order.items.length > 0
        ? order.items
        : [{ productName: `Sipariş ${order.orderCode}`, barcode: order.orderCode, sku: "", variant: "", qty: 1 }];
    for (const item of lines) {
      const group = classifyProductGroup(item.productName);
      buckets.get(group)?.push({
        productName: item.productName,
        variant: item.variant,
        barcode: item.barcode,
        qty: item.qty,
        orderCode: order.orderCode,
      });
      totalQty += item.qty;
    }
  }

  const sections: PicklistSection[] = [];
  for (const [title, list] of buckets.entries()) {
    if (list.length === 0) continue;
    const merged = mergeItems(list);
    sections.push({
      title,
      totalQty: merged.reduce((sum, i) => sum + i.qty, 0),
      items: merged,
    });
  }

  return {
    scope: "normal",
    generatedAt: formatIstanbulDate(Date.now()),
    orderCount: orders.length,
    totalQty,
    orderCodes: orders.map((o) => o.orderCode),
    sections,
    bayiGroups: [],
  };
}

export function buildBayiPicklist(orders: readonly AdapterOrderRecord[]): PicklistResponse {
  const groups = new Map<
    string,
    {
      dealerName: string;
      cityDistrict: string;
      orderCodes: Set<string>;
      entries: Array<{ productName: string; variant: string; barcode: string; qty: number; orderCode: string }>;
    }
  >();

  let totalQty = 0;
  for (const order of orders) {
    const key = order.customerName.toLocaleUpperCase("tr-TR");
    let grp = groups.get(key);
    if (!grp) {
      grp = {
        dealerName: order.customerName,
        cityDistrict: order.cityDistrict || "-",
        orderCodes: new Set(),
        entries: [],
      };
      groups.set(key, grp);
    }
    grp.orderCodes.add(order.orderCode);
    const lines =
      order.items.length > 0
        ? order.items
        : [{ productName: `Bayi Siparişi ${order.orderCode}`, barcode: order.orderCode, sku: "", variant: "", qty: 1 }];
    for (const item of lines) {
      grp.entries.push({
        productName: item.productName,
        variant: item.variant,
        barcode: item.barcode,
        qty: item.qty,
        orderCode: order.orderCode,
      });
      totalQty += item.qty;
    }
  }

  const bayiGroups: BayiPicklistGroup[] = Array.from(groups.values())
    .sort((a, b) => a.dealerName.localeCompare(b.dealerName, "tr"))
    .map((g) => {
      const items = mergeItems(g.entries);
      return {
        dealerName: g.dealerName,
        cityDistrict: g.cityDistrict,
        orderCodes: Array.from(g.orderCodes),
        totalQty: items.reduce((s, i) => s + i.qty, 0),
        items,
      };
    });

  return {
    scope: "bayi",
    generatedAt: formatIstanbulDate(Date.now()),
    orderCount: orders.length,
    totalQty,
    orderCodes: orders.map((o) => o.orderCode),
    sections: [],
    bayiGroups,
  };
}
