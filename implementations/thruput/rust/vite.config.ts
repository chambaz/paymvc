import { frontend } from "../../../frontend/vite.ts";
export default frontend(
  import.meta.dirname,
  Number(process.env.PAYMVC_DEV_PORT ?? 5189),
);
