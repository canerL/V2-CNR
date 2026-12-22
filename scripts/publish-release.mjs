#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const desktopPkgPath = resolve(rootDir, "apps", "desktop", "package.json");

function resolveGitBinary() {
  const candidates = [
    "git",
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Program Files (x86)\\Git\\cmd\\git.exe",
  ];
  for (const bin of candidates) {
    const check = spawnSync(bin, ["--version"], { stdio: "ignore" });
    if (check.status === 0) return bin;
  }
  return null;
}

function runGit(gitBin, args, options = {}) {
  return execFileSync(gitBin, args, {
    cwd: rootDir,
    stdio: options.capture ? "pipe" : "inherit",
    encoding: "utf8",
  });
}

async function main() {
  const gitBin = resolveGitBinary();
  if (!gitBin) {
    console.error("HATA: Git bulunamadi. Lutfen Git for Windows kurulumunu tamamlayin.");
    process.exit(1);
  }

  const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, "utf8"));
  const publishCfg = desktopPkg?.build?.publish?.[0];
  if (!publishCfg?.owner || !publishCfg?.repo || publishCfg.owner.startsWith("REPLACE_")) {
    console.error("HATA: apps/desktop/package.json icindeki GitHub owner/repo ayari eksik.");
    process.exit(1);
  }

  const currentVersion = desktopPkg.version;
  const remoteUrl = `https://github.com/${publishCfg.owner}/${publishCfg.repo}.git`;

  console.log("=== CONNECT Portal V2 — GitHub Releases Otomatik Guncelleme Yayini ===");
  console.log(`Hedef Repo : ${publishCfg.owner}/${publishCfg.repo}`);
  console.log(`Mevcut Surum: v${currentVersion}\n`);

  const rl = createInterface({ input, output });
  let nextVersion = currentVersion;
  try {
    const answer = (
      await rl.question(`Yayinlanacak surum numarasi (bos birakirsaniz ${currentVersion}): `)
    ).trim();
    if (answer) {
      const cleaned = answer.replace(/^v/i, "");
      if (!/^\d+\.\d+\.\d+$/.test(cleaned)) {
        console.error("HATA: Surum numarasi 0.1.0 veya 0.1.1 biciminde olmalidir.");
        process.exit(1);
      }
      nextVersion = cleaned;
    }
  } finally {
    rl.close();
  }

  if (nextVersion !== currentVersion) {
    desktopPkg.version = nextVersion;
    writeFileSync(desktopPkgPath, `${JSON.stringify(desktopPkg, null, 2)}\n`, "utf8");
    console.log(`\napps/desktop/package.json surumu ${nextVersion} olarak guncellendi.`);
  }

  console.log("\n1. Tip kontrolu (typecheck) calistiriliyor...");
  const tc = spawnSync("npm.cmd", ["run", "typecheck"], { cwd: rootDir, stdio: "inherit", shell: true });
  if (tc.status !== 0) {
    console.error("HATA: Tip kontrolu basarisiz oldugu icin yayin iptal edildi.");
    process.exit(1);
  }

  console.log("\n2. Git deposu hazirlaniyor...");
  if (!existsSync(resolve(rootDir, ".git"))) {
    runGit(gitBin, ["init", "-b", "main"]);
  }

  runGit(gitBin, ["config", "user.name", publishCfg.owner]);
  runGit(gitBin, ["config", "user.email", `${publishCfg.owner}@users.noreply.github.com`]);

  let originChanged = false;
  try {
    const currentOrigin = runGit(gitBin, ["remote", "get-url", "origin"], { capture: true }).trim();
    if (currentOrigin !== remoteUrl) {
      runGit(gitBin, ["remote", "set-url", "origin", remoteUrl]);
      originChanged = true;
    }
  } catch {
    runGit(gitBin, ["remote", "add", "origin", remoteUrl]);
  }

  runGit(gitBin, ["add", "-A"]);
  const statusOut = runGit(gitBin, ["status", "--porcelain"], { capture: true }).trim();
  if (statusOut) {
    if (originChanged) {
      runGit(gitBin, ["commit", "--amend", "--reset-author", "-m", `release: v${nextVersion}`]);
    } else {
      runGit(gitBin, ["commit", "-m", `release: v${nextVersion}`]);
    }
  } else {
    console.log("Commit edilecek yeni dosya degisikligi yok, mevcut durumla devam ediliyor.");
  }

  const tagName = `v${nextVersion}`;
  const existingTag = runGit(gitBin, ["tag", "-l", tagName], { capture: true }).trim();
  if (existingTag && originChanged) {
    runGit(gitBin, ["tag", "-d", tagName]);
    runGit(gitBin, ["tag", "-a", tagName, "-m", `Release ${tagName}`]);
  } else if (!existingTag) {
    runGit(gitBin, ["tag", "-a", tagName, "-m", `Release ${tagName}`]);
  }

  console.log("\n3. GitHub'a yukleniyor (ilk seferde tarayici ile GitHub girisi acilabilir)...");
  runGit(gitBin, ["push", "-u", "origin", "main"]);
  runGit(gitBin, ["push", "origin", tagName]);

  console.log(`\nTAMAMLANDI! ${tagName} etiketi GitHub'a gonderildi.`);
  console.log("GitHub Actions 3-5 dakika icinde Windows kurulum dosyasini ve latest.yml dosyasini otomatik yayinlayacak.");
}

main().catch((err) => {
  console.error("HATA:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
