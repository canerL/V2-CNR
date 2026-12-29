/**
 * Shared test utilities for CNR PORTAL V2 automated test suites.
 * - Real SQLite D1-compatible adapter backed by actual project SQL migrations.
 * - esbuild TypeScript module bundler for executing real worker/package/desktop functions.
 * - Strict offline network guard so tests can NEVER hit live external services.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const repoRoot = process.cwd();
const require = createRequire(import.meta.url);
const esbuild = require(path.join(repoRoot, "workers/erp-connect/node_modules/esbuild"));

const createdTmpDirs = [];
process.on("exit", () => {
  for (const dir of createdTmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on exit
    }
  }
});

/**
 * Bundles one or more real TypeScript entry expressions into a runnable ESM module.
 */
export async function bundleTsModules(exportSource) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cnr-test-"));
  createdTmpDirs.push(tmpDir);
  const entryFile = path.join(tmpDir, "entry.ts");
  const outFile = path.join(tmpDir, "bundle.mjs");
  fs.writeFileSync(entryFile, exportSource, "utf8");

  await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile: outFile,
    logLevel: "silent",
    // Gateway imports SMTP at module load. Never open a real Cloudflare socket in Node tests.
    plugins: [{
      name: "offline-cloudflare-sockets",
      setup(build) {
        build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: "sockets", namespace: "offline" }));
        build.onLoad({ filter: /.*/, namespace: "offline" }, () => ({
          contents: 'export function connect() { throw new Error("BLOCKED_LIVE_SOCKET"); }',
        }));
      },
    }],
  });

  return import(pathToFileURL(outFile).href);
}

export function getMigrationFiles() {
  const migrationsDir = path.join(repoRoot, "packages/core-db/migrations");
  return fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => ({
      file,
      number: Number(file.slice(0, 4)),
      fullPath: path.join(migrationsDir, file),
    }));
}

/**
 * Creates a real in-memory SQLite database initialized with actual project migrations.
 * Supports partial migration ranges (e.g. maxMigration=4) followed by upgrade (applyMigrationsFrom(5)).
 */
export function createRealD1(options = {}) {
  const { maxMigration = Infinity } = options;
  const sqlite = new DatabaseSync(":memory:");
  const allMigrations = getMigrationFiles();
  const applied = [];

  for (const m of allMigrations) {
    if (m.number <= maxMigration) {
      sqlite.exec(fs.readFileSync(m.fullPath, "utf8"));
      applied.push(m.file);
    }
  }

  function applyMigrationsFrom(minNumber) {
    const newlyApplied = [];
    for (const m of allMigrations) {
      if (m.number >= minNumber) {
        sqlite.exec(fs.readFileSync(m.fullPath, "utf8"));
        applied.push(m.file);
        newlyApplied.push(m.file);
      }
    }
    return newlyApplied;
  }

  function makeStatement(sql, bound = []) {
    return {
      bind(...args) {
        return makeStatement(sql, args);
      },
      async first(colName) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...bound);
        if (!row) return null;
        return colName ? row[colName] : row;
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...bound);
        return { results, success: true, meta: {} };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...bound);
        return {
          success: true,
          meta: {
            changes: Number(info.changes ?? 0),
            last_row_id: Number(info.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  const d1 = {
    prepare(sql) {
      return makeStatement(sql);
    },
    async batch(statements) {
      const out = [];
      for (const s of statements) {
        out.push(await s.run());
      }
      return out;
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  };

  return { d1, sqlite, applied, migrationCount: applied.length, applyMigrationsFrom };
}

/**
 * Replaces globalThis.fetch with an offline-only mock handler.
 * If the handler returns undefined, throws immediately to prevent live network leaks.
 */
export function withOfflineFetch(handler, fn) {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const res = await handler(urlStr, init ?? {});
    if (res === undefined) {
      throw new Error(`BLOCKED_LIVE_NETWORK_CALL: Unmocked fetch attempted to ${urlStr}`);
    }
    return res;
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = prevFetch;
    });
}

export function createSuite(title) {
  let passed = 0;
  let failed = 0;
  console.log(`\n=== ${title} ===`);
  return {
    async test(name, fn) {
      try {
        await fn();
        passed += 1;
        console.log(`  [PASS] ${name}`);
      } catch (err) {
        failed += 1;
        console.error(`  [FAIL] ${name}`);
        console.error(`         ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    finish() {
      console.log(`\nSonuc (${title}): ${passed} basarili, ${failed} basarisiz.\n`);
      if (failed > 0) {
        process.exitCode = 1;
      }
      return { passed, failed };
    },
  };
}
