import { frontend } from "../../../frontend/vite.ts";
import { defineConfig } from "vite";
export default defineConfig(({ mode }) => ({
  ...frontend(import.meta.dirname),
  define: {
    "process.env": JSON.stringify({
      NODE_ENV: mode === "production" ? "production" : "development",
    }),
  },
}));
