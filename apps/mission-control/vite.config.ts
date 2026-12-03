/// <reference types="vitest/config" />
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// Tauri loads the built files from disk, so assets use relative paths.
// To try the page against a running runtime, start the dev server with
// MISSION_RUNTIME=http://127.0.0.1:8765 so /api/... is forwarded to it.
export default defineConfig(({ mode }) => {
  const runtime = loadEnv(mode, ".", "MISSION_").MISSION_RUNTIME;
  return {
    base: "./",
    plugins: [react()],
    server: {
      port: 5173,
      strictPort: true,
      proxy: runtime ? { "/api": { target: runtime, changeOrigin: false } } : undefined,
    },
    test: {
      environment: "jsdom",
      setupFiles: ["./src/test-setup.ts"],
      globals: false,
    },
  };
});
