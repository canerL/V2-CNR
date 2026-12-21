import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  plugins: [react()],
  base: "./",
  resolve: {
    alias: {
      "@omni-commerce/shared-contracts": path.resolve(
        __dirname,
        "../../packages/shared-contracts/src/index.ts",
      ),
      "@omni-commerce/core-security": path.resolve(
        __dirname,
        "../../packages/core-security/src/index.ts",
      ),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
