/**
 * Regression test runner (npm.cmd run test:regression)
 * Runs existing test:labels (29 checks) + real-schema variant repair & 7-fix suite (11 checks).
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { repoRoot } from "./_helpers.mjs";

const suites = [
  { name: "Kargo / ZPL / KVKK / ERP Regresyonlari (test-cargo-labels)", script: "scripts/test-cargo-labels.mjs" },
  { name: "ZPL 2D Barkod & DHL Regresyonlari (zpl-2d-barcodes)", script: "scripts/tests/zpl-2d-barcodes.test.mjs" },
  { name: "Varyant Onarim (A1..A5) & Onceki 7 Sorun (B1..B7) Regresyonlari", script: "scripts/test-variant-repair-integration.mjs" },
];

for (const s of suites) {
  console.log(`\n>>> Calistiriliyor: ${s.name}`);
  const res = spawnSync(process.execPath, [path.join(repoRoot, s.script)], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    console.error(`\n[FAIL] Regresyon paketi basarisiz oldu: ${s.name} (exit=${res.status})`);
    process.exit(res.status ?? 1);
  }
}

console.log("\nTum kalici regresyon paketleri basariyla gecti.\n");
