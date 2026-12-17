import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  base: process.env.VITE_BASE_PATH ?? "/",
  plugins: [react(), tailwindcss()],
  cacheDir: process.env.VITE_CACHE_DIR ?? path.resolve(projectRoot, ".vite"),
  resolve: {
    alias: {
      "@": path.resolve(projectRoot, "src"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: 5177,
    strictPort: true,
    proxy: {
      "/gibs-metadata": {
        target: "https://gibs.earthdata.nasa.gov",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/gibs-metadata/, "/wmts/epsg3857/best/wmts.cgi"),
      },
      "/pnoa": {
        target: "https://www.ign.es",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/pnoa/, ""),
      },
      "/qgis": {
        target: process.env.QGIS_SERVER_PROXY_TARGET ?? "http://127.0.0.1:8085",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/qgis/, ""),
      },
      "/dss-auth": {
        target: process.env.DSS_AUTH_PROXY_TARGET ?? "http://127.0.0.1:5000",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/dss-auth/, "/api/auth"),
      },
      "/api": {
        target: process.env.GIS_API_PROXY_TARGET ?? "http://127.0.0.1:7200",
        changeOrigin: true,
      },
    },
  },
});
