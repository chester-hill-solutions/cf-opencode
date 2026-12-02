/** Reading at most a fixed amount from a byte stream. */

export interface CappedText {
  text: string;
  truncated: boolean;
}

export async function readCappedText(
  stream: ReadableStream<Uint8Array> | undefined,
  limit: number,
): Promise<CappedText> {
  if (!stream) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  // for-await expresses the required input order and cancels the stream on break.
  for await (const chunk of stream) {
    if (total + chunk.byteLength > limit) {
      chunks.push(chunk.subarray(0, limit - total));
      truncated = true;
      break;
    }
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const size = chunks.reduce((length, chunk) => length + chunk.byteLength, 0);
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(joined), truncated };
}
