// A test authority and one wildcard certificate per region, for the local stack and the tests (ADR
// 0031). They are made on every run and never committed. A real deployment gets its certificates from
// a public authority, and each region's key never leaves that region.
//   <dir>/ca.pem                         what a test client trusts
//   <dir>/<region>/tls.pem, tls.key      *.<region>.<domain>
// The authority's own key is deleted once the certificates are signed.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DAYS = "30";
const NEW_KEY = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];

function openssl(...args: string[]): void {
  execFileSync("openssl", args, { stdio: ["ignore", "ignore", "pipe"] });
}

export function writeEdgeCertificates(dir: string, regions: string[], domain: string): void {
  mkdirSync(dir, { recursive: true });
  const ca = join(dir, "ca.pem");
  const caKey = join(dir, "ca.key");
  const subject = ["-subj", "/CN=llm-router test authority"];
  openssl("req", "-x509", ...NEW_KEY, "-keyout", caKey, "-out", ca, "-days", DAYS, ...subject);
  for (const region of regions) {
    const own = join(dir, region);
    mkdirSync(own, { recursive: true });
    const key = join(own, "tls.key");
    const request = join(own, "request.pem");
    const names = join(own, "names.txt");
    openssl("req", ...NEW_KEY, "-keyout", key, "-out", request, "-subj", `/CN=${region}`);
    writeFileSync(names, `subjectAltName=DNS:*.${region}.${domain}\n`);
    openssl(
      ...["x509", "-req", "-in", request, "-CA", ca, "-CAkey", caKey, "-CAcreateserial"],
      ...["-days", DAYS, "-extfile", names, "-out", join(own, "tls.pem")],
    );
    chmodSync(key, 0o644); // the container runs as its own user
    rmSync(request);
    rmSync(names);
  }
  rmSync(caKey);
  rmSync(join(dir, "ca.srl"), { force: true }); // openssl's serial number file
}
