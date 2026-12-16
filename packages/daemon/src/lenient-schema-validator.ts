import type { jsonSchemaValidator } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";

/**
 * The SDK refuses a `tools/call` before sending it when the tool's
 * `outputSchema` does not compile (draft-04, or tuple-style `items` read as
 * 2020-12). mcx relays other people's tools, so such a schema goes unchecked
 * instead. Schemas that do compile are still enforced.
 */
export function lenientSchemaValidator(): jsonSchemaValidator {
  const strict = new AjvJsonSchemaValidator();
  return {
    getValidator<T>(schema: Parameters<jsonSchemaValidator["getValidator"]>[0]) {
      try {
        return strict.getValidator<T>(schema);
      } catch {
        return (input: unknown) => ({ valid: true as const, data: input as T, errorMessage: undefined });
      }
    },
  };
}
