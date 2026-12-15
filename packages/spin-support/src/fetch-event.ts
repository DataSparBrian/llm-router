// Spin's JavaScript runtime delivers each request as a service-worker style "fetch" event.
type FetchEvent = {
  request: Request;
  respondWith(response: Promise<Response>): void;
};

export function onFetch(handler: (request: Request) => Promise<Response>): void {
  const listen = globalThis.addEventListener as unknown as (
    type: "fetch",
    listener: (event: FetchEvent) => void,
  ) => void;
  listen("fetch", (event) => {
    event.respondWith(handler(event.request));
  });
}
