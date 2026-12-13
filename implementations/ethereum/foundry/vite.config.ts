import { frontend } from "../../../frontend/vite.ts";
import { networkNamed } from "./src/networks/index.ts";
const network = networkNamed(process.env.PAYMVC_NETWORK);
export default {
  ...frontend(import.meta.dirname, network.port),
  define: {
    "import.meta.env.VITE_NETWORK": JSON.stringify(
      process.env.PAYMVC_NETWORK ?? "ethereum",
    ),
  },
};
