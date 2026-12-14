import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
  optimizeDeps: { entries: ["reference.html"] },
  server: {
    fs: {
      allow: [
        import.meta.dirname,
        resolve(import.meta.dirname, "../targets.ts"),
        resolve(import.meta.dirname, "../node_modules"),
      ],
    },
  },
});
