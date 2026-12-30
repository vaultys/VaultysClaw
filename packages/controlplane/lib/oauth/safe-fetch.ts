/**
 * Fetch JSON from a public HTTPS address, for issuer metadata and keys.
 *
 * The URL comes from an admin, and then from a document the issuer controls, so it must not become a way
 * to reach this server's own network. `node:https` rather than `fetch`, because its `lookup` hook lets us
 * check the very address we connect to: resolving first and fetching after could get two answers.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 256 * 1024;

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, prefix, "ipv4");
}
// Only 2000::/3 is public IPv6. Inside it, these carry or tunnel to other addresses.
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
for (const [net, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
] as const) {
  blocked.addSubnet(net, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !blocked.check(address, "ipv4");
    case 6:
      return publicV6.check(address, "ipv6") && !blocked.check(address, "ipv6");
    default:
      return false;
  }
}

/** Every address must be public, not just the first: the connection may try any of them. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, found) => {
    const addresses = (found ?? []) as LookupAddress[];
    if (err) return callback(err, "", 0);
    if (
      addresses.length === 0 ||
      !addresses.every((a) => isPublicAddress(a.address))
    ) {
      return callback(new Error(`${hostname} is not a public address`), "", 0);
    }
    if (options.all) return callback(null, addresses as never, 0);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

export type JsonFetcher = (url: string) => Promise<unknown>;

export const fetchPublicJson: JsonFetcher = async (raw) => {
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error("Only https is allowed");
  if (url.username || url.password)
    throw new Error("No credentials allowed in the URL");
  // `lookup` is not called for a literal address.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublicAddress(host))
    throw new Error(`${host} is not a public address`);

  const body = await new Promise<string>((resolve, reject) => {
    const req = request(
      url,
      // A whole-request deadline, not an idle one: a slow drip must not hold us.
      {
        lookup: publicLookup,
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      (res) => {
        // Redirects are never followed: a document that moved must be registered where it is.
        if (res.statusCode !== 200) {
          res.destroy();
          return reject(new Error(`${url.host} answered ${res.statusCode}`));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            res.destroy();
            return reject(new Error(`${url.host} sent too much data`));
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
  return JSON.parse(body);
};
