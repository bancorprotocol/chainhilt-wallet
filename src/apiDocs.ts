import * as z from "zod";
import { API_TIMEOUT_MS } from "./http.js";
import type { ApiClient } from "./types.js";

const METHODS = ["get", "post", "put", "patch", "delete"];

const openApiSchema = z.object({
  paths: z.record(z.string(), z.record(z.string(), z.json())),
});

const operationSchema = z.object({
  summary: z.string().optional(),
  "x-payment-info": z
    .object({ price: z.object({ amount: z.string(), currency: z.string() }) })
    .optional(),
});

// Without a path or the guide, one entry per route: the whole openapi.json
// repeats every request schema and error response, about 70k tokens.
export async function describeApi(
  api: ApiClient,
  apiBaseUrl: string,
  { path, guide }: { path?: string; guide?: boolean },
): Promise<string> {
  if (guide) return readGuide(apiBaseUrl);
  const { paths } = openApiSchema.parse(await api.get("/openapi.json"));
  if (path !== undefined) {
    if (!Object.hasOwn(paths, path)) {
      throw new Error(
        `${path} is not in the API's OpenAPI document; describe_api without arguments lists the routes that are`,
      );
    }
    return JSON.stringify({ path, ...paths[path] });
  }
  const routes = Object.entries(paths).flatMap(([route, item]) =>
    Object.entries(item)
      .filter(([method]) => METHODS.includes(method))
      .map(([method, operation]) => {
        const { summary, "x-payment-info": payment } =
          operationSchema.parse(operation);
        return {
          method: method.toUpperCase(),
          path: route,
          price: payment
            ? `${payment.price.amount} ${payment.price.currency}`
            : "free",
          summary,
        };
      }),
  );
  return JSON.stringify({ origin: new URL(apiBaseUrl).origin, routes });
}

// skills.md sits at the API's origin, outside the base URL call_api may reach.
async function readGuide(apiBaseUrl: string): Promise<string> {
  const url = new URL("/skills.md", apiBaseUrl);
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}`);
  }
  return response.text();
}
