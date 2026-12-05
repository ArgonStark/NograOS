/// <reference types="vitest/config" />
import { defineConfig, loadEnv, searchForWorkspaceRoot } from "vite";
import react from "@vitejs/plugin-react";
import { publicContractDevServer } from "./scripts/public-contract-dev.mjs";

// Tauri loads the built files from disk, so assets use relative paths.
// To try the page against a running runtime, start the dev server with
// MISSION_RUNTIME=http://127.0.0.1:8765 so /api/... is forwarded to it.
// changeOrigin makes the proxy send the target's own Host header. The runtime
// accepts only a loopback Host on its own port and answers 403 invalid_host for
// any other, so without it every proxied request would be refused.
export default defineConfig(({ mode }) => {
  const runtime = loadEnv(mode, ".", "MISSION_").MISSION_RUNTIME;
  const wallpaper = "../../os/live/branding/nogra-orbit.jpg";
  return {
    base: "./",
    plugins: [react(), publicContractDevServer()],
    server: {
      port: 5173,
      strictPort: true,
      fs: { allow: [searchForWorkspaceRoot("."), wallpaper, `${wallpaper}?inline`] },
      proxy: runtime ? { "/api": { target: runtime, changeOrigin: true } } : undefined,
    },
    test: {
      environment: "jsdom",
      setupFiles: ["./src/test-setup.ts"],
      globals: false,
    },
  };
});
