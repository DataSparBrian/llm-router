// fetch for a Spin app's outbound calls. When a connection fails while the request's body is
// being sent, the runtime (StarlingMonkey in componentize-js 0.25.0) can end the whole request
// with "JS event loop terminated without completing the request": the client gets a bare 500 and
// no code of ours runs. It happened when long synchronous work came just before the call, as
// admission and screening do before the ledger's reserve. Letting the event loop turn once first
// avoided it in every run. This works around a runtime fault, so test again before removing it.
// A request without a body never showed it.
export function outboundFetch(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    if (init?.body != null) await new Promise((resolve) => setTimeout(resolve, 0));
    return send(input, init);
  };
}
