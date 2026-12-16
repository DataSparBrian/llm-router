// The part of a Spin key-value store the apps use. The real store (@spinframework/spin-kv) is
// opened in each app's index.ts; tests pass an in-memory one.
export type KeyStore = {
  get(key: string): Uint8Array | null;
  set(key: string, value: string): void;
};
