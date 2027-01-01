// A TCP relay that stands for the distance between two machines, for failure drills
// (scripts/ledger.sh far | frozen).
//   node scripts/distance.ts <listen port> <target port> <round trip in ms, or "frozen">
// Each direction is delayed by half the round trip. The first bytes of a new connection also wait for
// two round trips, which TCP and TLS 1.3 need to open one. frozen: accepts and never answers.
import { connect, createServer, type Socket } from "node:net";

const [listenPort, targetPort, distance] = process.argv.slice(2);
const frozen = distance === "frozen";
const roundTripMs = Number(distance);
if (!Number(listenPort) || !Number(targetPort) || (!frozen && !(roundTripMs >= 0))) {
  console.error("usage: distance.ts <listen port> <target port> <round trip ms | frozen>");
  process.exit(2);
}

// Passes bytes on in order, each chunk delayed, and none before openAtMs.
function delayed(from: Socket, to: Socket, openAtMs: number): void {
  let previous = Promise.resolve();
  const later = (action: () => void) => {
    const at = Math.max(Date.now(), openAtMs) + roundTripMs / 2;
    previous = previous
      .then(() => new Promise<void>((done) => setTimeout(done, Math.max(0, at - Date.now()))))
      .then(action);
  };
  from.on("data", (chunk) => {
    later(() => to.write(chunk));
  });
  from.on("end", () => {
    later(() => to.end());
  });
  from.on("error", () => to.destroy());
}

createServer({ allowHalfOpen: true }, (client) => {
  if (frozen) {
    client.resume();
    client.on("error", () => client.destroy());
    client.on("end", () => client.end());
    return;
  }
  const target = connect({ port: Number(targetPort), host: "127.0.0.1", allowHalfOpen: true });
  delayed(client, target, Date.now() + 2 * roundTripMs);
  delayed(target, client, 0);
}).listen(Number(listenPort), "127.0.0.1");
