export const MAX_ITEMS_PER_ARRAY = 100;
export const MAX_BLOCK_ELEMENTS_PER_REQUEST = 1000;
export const MAX_REQUEST_BYTES = 500_000;

export function jsonByteLength(value: object): number {
  return Buffer.byteLength(JSON.stringify(value));
}
