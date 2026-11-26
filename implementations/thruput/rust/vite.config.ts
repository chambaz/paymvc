import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath, URL } from "node:url";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    port: Number(process.env.PAYMVC_DEV_PORT ?? 5189),
    strictPort: true,
    watch: { ignored: ["**/.local/**", "**/target/**"] },
    // .local holds deployment and test signing keys. Never serve it.
    fs: {
      deny: [
        ".env",
        ".env.*",
        "*.{crt,pem}",
        "**/.git/**",
        "**/.local/**",
        "**/target/**",
      ],
    },
  },
  preview: { port: 5189, strictPort: true },
});
