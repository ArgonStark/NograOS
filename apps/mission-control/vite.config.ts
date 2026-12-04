/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { publicContractDevServer } from "./scripts/public-contract-dev.mjs";

// Tauri loads the built files from disk, so assets use relative paths.
export default defineConfig({
  base: "./",
  plugins: [react(), publicContractDevServer()],
  server: { port: 5173, strictPort: true },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    globals: false,
  },
});
