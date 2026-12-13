import { defineConfig } from "vite";
import { resolve, join, dirname } from "path";
import { existsSync, mkdirSync, copyFileSync, createReadStream } from "fs";
import { createRequire } from "module";

const require = createRequire(import.meta.url);

function resolvePackageDir(pkgName) {
  const direct = resolve(import.meta.dirname, "node_modules", pkgName);
  if (existsSync(direct)) return direct;
  try {
    return dirname(require.resolve(`${pkgName}/package.json`, { paths: [import.meta.dirname] }));
  } catch {
    return null;
  }
}

function staticAssetsPlugin() {
  const ortPkg = resolvePackageDir("onnxruntime-web");
  const ortDist = ortPkg ? join(ortPkg, "dist") : null;
  const ortFiles = [
    "ort-wasm-simd-threaded.wasm",
    "ort-wasm-simd-threaded.mjs",
    "ort-wasm-simd-threaded.jsep.wasm",
    "ort-wasm-simd-threaded.jsep.mjs",
  ];

  const bpPkg = resolvePackageDir("@spotify/basic-pitch");
  const bpModelDir = bpPkg ? join(bpPkg, "model") : null;
  const bpFiles = ["model.json", "group1-shard1of1.bin"];

  function serveDir(server, prefix, dir) {
    if (!dir) return;
    server.middlewares.use(prefix, (req, res, next) => {
      const cleanUrl = (req.url || "").split("?")[0].replace(/^\/+/, "");
      if (!cleanUrl || cleanUrl.includes("..")) return next();
      const filePath = join(dir, cleanUrl);
      if (!existsSync(filePath)) return next();

      if (cleanUrl.endsWith(".wasm")) res.setHeader("Content-Type", "application/wasm");
      else if (cleanUrl.endsWith(".mjs") || cleanUrl.endsWith(".js")) res.setHeader("Content-Type", "application/javascript");
      else if (cleanUrl.endsWith(".json")) res.setHeader("Content-Type", "application/json");

      if (req.method === "HEAD") {
        res.statusCode = 200;
        res.end();
        return;
      }
      createReadStream(filePath).pipe(res);
    });
  }

  return {
    name: "ort-wasm-and-basic-pitch-model",
    configureServer(server) {
      serveDir(server, "/ort", ortDist);
      serveDir(server, "/model", bpModelDir);
    },
    writeBundle() {
      if (ortDist) {
        const outOrtDir = resolve(import.meta.dirname, "dist/ort");
        mkdirSync(outOrtDir, { recursive: true });
        for (const file of ortFiles) {
          const src = join(ortDist, file);
          if (existsSync(src)) copyFileSync(src, join(outOrtDir, file));
        }
      }
      if (bpModelDir) {
        const outModelDir = resolve(import.meta.dirname, "dist/model");
        mkdirSync(outModelDir, { recursive: true });
        for (const file of bpFiles) {
          const src = join(bpModelDir, file);
          if (existsSync(src)) copyFileSync(src, join(outModelDir, file));
        }
      }
    },
  };
}

export default defineConfig({
  base: "./",
  optimizeDeps: {
    exclude: ["onnxruntime-web", "onnxruntime-web/wasm"],
  },
  worker: {
    format: "es",
  },
  build: {
    outDir: "dist",
    chunkSizeWarningLimit: 2500,
  },
  plugins: [staticAssetsPlugin()],
});
