import { z } from "zod";

// The hosted CSP forbids eval. Zod otherwise tests `new Function` when it
// creates an object schema, and the browser reports that test as a CSP
// violation. Schemas are created when their modules load, so main.tsx imports
// this module first.
z.config({ jitless: true });
