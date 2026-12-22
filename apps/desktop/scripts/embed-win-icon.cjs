const path = require("node:path");
const fs = require("node:fs");
const rceditMod = require("rcedit");

const rcedit = typeof rceditMod === "function" ? rceditMod : rceditMod.rcedit;

/**
 * electron-builder afterPack hook:
 * Embeds resources/icon.ico and Windows version strings directly into the packaged .exe
 * via rcedit without triggering winCodeSign macOS symlink extraction errors on Windows.
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "win32") return;

  const productFilename = context.packager.appInfo.productFilename;
  const exePath = path.join(context.appOutDir, `${productFilename}.exe`);
  const iconPath = path.resolve(context.packager.projectDir, "resources", "icon.ico");

  if (!fs.existsSync(exePath)) {
    console.warn("[embed-win-icon] Executable not found:", exePath);
    return;
  }
  if (!fs.existsSync(iconPath)) {
    console.warn("[embed-win-icon] Icon file not found:", iconPath);
    return;
  }

  const version = context.packager.appInfo.version;
  const productName = context.packager.appInfo.productName;

  console.log(`[embed-win-icon] Embedding ${iconPath} into ${exePath}...`);
  await rcedit(exePath, {
    icon: iconPath,
    "file-version": version,
    "product-version": version,
    "version-string": {
      ProductName: productName,
      FileDescription: productName,
      OriginalFilename: `${productFilename}.exe`,
    },
  });
  console.log("[embed-win-icon] Windows .exe icon embedded successfully.");
};
