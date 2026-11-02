import { z } from "zod";

// Codex accepts a subset of JSON Schema. Zod still enforces every constraint
// after generation, including checks that cannot be expressed to the model.
export function codexJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const unsupported = [
    "minLength",
    "maxLength",
    "pattern",
    "minItems",
    "maxItems",
    "uniqueItems",
    "propertyNames",
    "format",
  ];
  const result = z.toJSONSchema(schema, {
    target: "draft-7",
    override: ({ jsonSchema }) => {
      for (const key of unsupported) delete (jsonSchema as Record<string, unknown>)[key];
    },
  });
  delete result.$schema;
  return result;
}
