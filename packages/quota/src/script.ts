// The admission script (ADR 0018). One EVAL decides a request: it removes expired in-flight
// entries, refills the tenant's two token buckets, checks both buckets, the tenant's in-flight
// cap and the site's load band, then either charges both buckets and records the request in both
// in-flight sets, or changes nothing.
//
// KEYS: 1 q:<tenant>:rpm  2 q:<tenant>:tpm  3 q:<tenant>:inflight  4 site:<site>:inflight
// ARGV: 1 requests/min  2 tokens/min  3 tenant in-flight cap  4 site in-flight capacity
//       5 lane rank (0 reserved .. 4 batch)  6 token cost  7 hold ms  8 slot id
// Returns { code, retry_after_s, site_in_flight }: code 1 admitted, 2 RATE_LIMITED, 3 LOAD_SHED.
//
// Buckets hold BUCKET_SECONDS of their rate, at least 1 unit, and refill continuously. Time is
// Redis's own clock (TIME) in production; tests supply it, which is the only difference between
// the two script texts. Lua numbers returned to Redis become integers, so only integers are
// returned.

export const BUCKET_SECONDS = 10;
export const ADMITTED = 1;
export const RATE_LIMITED = 2;
export const LOAD_SHED = 3;

// The site's load bands (plan D5): below 70% every lane, up to 90% Reserved, Priority and
// Standard (rank 2 or lower), above 90% Reserved and Priority (rank 1 or lower).
export const BAND_ALL_BELOW = 0.7;
export const BAND_STANDARD_UP_TO = 0.9;

// The largest charge a bucket can take, so a cost above it can still be admitted once full.
export function bucketCapacity(perMinute: number): number {
  return Math.max(1, (perMinute * BUCKET_SECONDS) / 60);
}

const ADMIT_LOGIC = `
local function bucket(key, per_minute, cost, now)
  local cap = math.max(1, per_minute * ${String(BUCKET_SECONDS)} / 60)
  local rate = per_minute / 60000
  local stored = redis.call('HMGET', key, 'tokens', 'updated_at')
  local tokens = tonumber(stored[1])
  local updated = tonumber(stored[2])
  if tokens == nil or updated == nil then
    tokens = cap
  elseif now > updated then
    tokens = math.min(cap, tokens + (now - updated) * rate)
  end
  cost = math.min(cost, cap)
  local wait = 0
  if tokens < cost then wait = (cost - tokens) / rate end
  return { key = key, cap = cap, rate = rate, tokens = tokens, cost = cost, wait = wait }
end

local function charge(b, now)
  local left = b.tokens - b.cost
  redis.call('HSET', b.key, 'tokens', tostring(left), 'updated_at', tostring(now))
  redis.call('PEXPIRE', b.key, math.ceil((b.cap - left) / b.rate) + 1000)
end

local function hold(key, slot, expires, ttl)
  redis.call('ZADD', key, expires, slot)
  if redis.call('PTTL', key) < ttl then redis.call('PEXPIRE', key, ttl) end
end

local function admit(now)
  local rpm, tpm = tonumber(ARGV[1]), tonumber(ARGV[2])
  local tenant_cap, site_cap = tonumber(ARGV[3]), tonumber(ARGV[4])
  local rank, cost, hold_ms = tonumber(ARGV[5]), tonumber(ARGV[6]), tonumber(ARGV[7])
  redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', now)
  redis.call('ZREMRANGEBYSCORE', KEYS[4], '-inf', now)
  local site_count = redis.call('ZCARD', KEYS[4])
  local requests = bucket(KEYS[1], rpm, 1, now)
  local tokens = bucket(KEYS[2], tpm, cost, now)
  local wait = math.max(requests.wait, tokens.wait)
  if wait > 0 then
    return { ${String(RATE_LIMITED)}, math.max(1, math.ceil(wait / 1000)), site_count }
  end
  if redis.call('ZCARD', KEYS[3]) >= tenant_cap then
    return { ${String(RATE_LIMITED)}, 1, site_count }
  end
  local load = site_count / site_cap
  local allowed = load < ${String(BAND_ALL_BELOW)} or (load <= ${String(BAND_STANDARD_UP_TO)} and rank <= 2) or rank <= 1
  if not allowed then
    return { ${String(LOAD_SHED)}, 5, site_count }
  end
  charge(requests, now)
  charge(tokens, now)
  hold(KEYS[3], ARGV[8], now + hold_ms, hold_ms + 1000)
  hold(KEYS[4], ARGV[8], now + hold_ms, hold_ms + 1000)
  return { ${String(ADMITTED)}, 0, site_count + 1 }
end
`;

// Production: Redis's clock.
export const ADMIT_SCRIPT = `${ADMIT_LOGIC}
local t = redis.call('TIME')
return admit(tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000))
`;

// Tests only: the same logic at a supplied time, ARGV[9] in ms.
export const ADMIT_SCRIPT_AT = `${ADMIT_LOGIC}
return admit(tonumber(ARGV[9]))
`;

// KEYS: 1 q:<tenant>:inflight  2 site:<site>:inflight  3 q:<tenant>:tpm.
// ARGV: 1 slot id  2 tokens to refund  3 tokens/min.
// Removes the slot and gives back tokens admission charged but the request did not use (M4 plan
// D11). The refund is added to the tokens bucket as it stands, never above its capacity; a bucket
// that has expired is already full. Uses only commands the admission script uses (one ACL).
export const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
local refund = tonumber(ARGV[2])
if refund > 0 then
  local tokens = tonumber(redis.call('HMGET', KEYS[3], 'tokens')[1])
  if tokens ~= nil then
    local cap = math.max(1, tonumber(ARGV[3]) * ${String(BUCKET_SECONDS)} / 60)
    redis.call('HSET', KEYS[3], 'tokens', tostring(math.min(cap, tokens + refund)))
  end
end
return 1
`;

export function admitKeys(tenant: string, site: string): [string, string, string, string] {
  return [`q:${tenant}:rpm`, `q:${tenant}:tpm`, `q:${tenant}:inflight`, `site:${site}:inflight`];
}

export function releaseKeys(tenant: string, site: string): [string, string, string] {
  return [`q:${tenant}:inflight`, `site:${site}:inflight`, `q:${tenant}:tpm`];
}
