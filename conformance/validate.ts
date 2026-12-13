import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";

const ajv = new Ajv({ strict: true, allErrors: true });
addFormats(ajv);
function schema(file: string) {
  const validate = ajv.compile(
    JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")),
  );
  return (data: unknown, name = file) => {
    if (!validate(data))
      throw new Error(`${name}: ${ajv.errorsText(validate.errors)}`);
  };
}

export const validateManifest = schema("manifest.schema.json");
export const validateEvidence = schema("evidence.schema.json");
