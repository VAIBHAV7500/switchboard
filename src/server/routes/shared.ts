export const MAX_BODY_BYTES = 4096;

/** API data is never cached and never sniffed as anything but JSON. */
export const API_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
export const json = (body: unknown, status = 200) => Response.json(body, { status, headers: API_HEADERS });
export const notFound = () => json({ error: "not found" }, 404);

export function safeDecode(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

export const methodNotAllowed = () => json({ error: "method not allowed" }, 405);

/** The body, or undefined once it passes `max` bytes: read chunk by chunk, so a chunked body without Content-Length stops at the cap too. */
export async function readCapped(req: Request, max: number): Promise<Buffer | undefined> {
  if (Number(req.headers.get("content-length") ?? 0) > max) return undefined;
  if (!req.body) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of req.body) {
    size += chunk.byteLength;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req: Request, max = MAX_BODY_BYTES): Promise<unknown> {
  const body = await readCapped(req, max);
  if (!body) return json({ error: "request too large" }, 413);
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }
}

