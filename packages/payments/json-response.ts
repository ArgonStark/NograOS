import { parseTree } from 'jsonc-parser';
import type { Node, ParseError } from 'jsonc-parser';

export function fields(node?: Node) {
  if (node?.type !== 'object') return null;
  const result = new Map<string, Node>();
  for (const property of node.children ?? []) {
    const [name, value] = property.children ?? [];
    if (!name || !value || result.has(name.value)) return null;
    result.set(name.value, value);
  }
  return result;
}

export async function readBoundedText(body: ReadableStream<Uint8Array>, maxResponseBytes: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      json += decoder.decode(value, { stream: true });
    }
    json += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return json;
}

export async function readJsonFields(response: Response, maxResponseBytes: number) {
  if (response.status !== 200 || response.redirected || !response.body ||
      !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) return null;

  return readJsonObject(response.body, maxResponseBytes);
}

export async function readJsonObject(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const json = await readBoundedText(body, maxBytes);
  if (json === null) return null;
  const errors: ParseError[] = [];
  const root = parseTree(json, errors, { disallowComments: true });
  if (errors.length) return null;
  return fields(root);
}
