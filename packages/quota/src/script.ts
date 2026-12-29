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
export const NO_TIER = 4; // placement only: every candidate is for a session's pin, and none is pinned

// The site's load bands (plan D5): below 70% every lane, up to 90% Reserved, Priority and
// Standard (rank 2 or lower), above 90% Reserved and Priority (rank 1 or lower).
export const BAND_ALL_BELOW = 0.7;
export const BAND_STANDARD_UP_TO = 0.9;

// The largest charge a bucket can take, so a cost above it can still be admitted once full.
export function bucketCapacity(perMinute: number): number {
  return Math.max(1, (perMinute * BUCKET_SECONDS) / 60);
}

// Records a slot in an in-flight set until it expires; a short hold never shortens the key's TTL.
const HOLD = `
local function hold(key, slot, expires, ttl)
  redis.call('ZADD', key, expires, slot)
  if redis.call('PTTL', key) < ttl then redis.call('PEXPIRE', key, ttl) end
end
`;

// Redis's own clock in ms, as every production script reads it.
export const REDIS_NOW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
`;

const ADMIT_LOGIC = `${HOLD}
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
export const ADMIT_SCRIPT = `${ADMIT_LOGIC}${REDIS_NOW}
return admit(now)
`;

// Tests only: the same logic at a supplied time, ARGV[9] in ms.
export const ADMIT_SCRIPT_AT = `${ADMIT_LOGIC}
return admit(tonumber(ARGV[9]))
`;

// KEYS: 1 q:<tenant>:inflight  2 site:<site>:inflight  3 q:<tenant>:tpm
//       4 the tier's in-flight set, only if the request holds a slot on a tier (M6 plan D4).
// ARGV: 1 slot id  2 tokens to refund  3 tokens/min.
// Removes the slot and gives back tokens admission charged but the request did not use (M4 plan
// D11). The refund is added to the tokens bucket as it stands, never above its capacity; a bucket
// that has expired is already full. Uses only commands the admission script uses (one ACL).
export const RELEASE_SCRIPT = `
redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
if KEYS[4] then redis.call('ZREM', KEYS[4], ARGV[1]) end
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

// The placement script (M6 plan D3, D4, D6; ADRs 0023 and 0024), decide's one call to the store.
// It reads the session's pin, chooses the pinned tier or the first ranked one, checks that tier's
// room for the request's lane, takes a slot there, and writes or renews the pin. A full tier
// refuses the request, unless the tenant opted in to a cheaper one.
//
// KEYS: 1..n the candidates' in-flight sets, in ranked order; n+1 the pin, only with a session.
// ARGV: 1 candidates (n)  2 tiers named (m)  3 slot id  4 hold ms  5 when full: 1 cheaper, 0 refuse
//       6 pin TTL ms  then four per candidate: the lane's limit, Flex's limit (both -1: no stated
//       capacity), the request's cost there, and how a pin on it counts: 0 the pin holds, 1 it
//       gives way to the first tier, 2 it holds and only it may choose the tier (ADR 0025; these
//       candidates come last);
//       then m names: the candidates, then the tiers decide removed.
// Returns { code, tier, pin, pinned, moved, cheaper_had_room, full }. code 1 placed, 3 LOAD_SHED, 4 no tier (tier 0);
// tier:
// the candidate placed on, or the full one; pinned: the named tier the pin held, 0 for one not
// named; full: one bit per candidate (1 for the first) that was checked and had no room, for the
// decision log. A pin is a hash, so the store's user needs no command beyond admission's.
export const PIN_NONE = 0;
export const PIN_USED = 1;
export const PIN_SET = 2;
export const PIN_KEPT = 3; // its tier was full; this request does not change it
export const PIN_BROKEN = 4;

const PLACE_LOGIC = `${HOLD}
local function place(now)
  local n, m, slot = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3]
  local hold_ms, cheaper, pin_ttl = tonumber(ARGV[4]), ARGV[5] == '1', tonumber(ARGV[6])
  local function field(i, offset) return tonumber(ARGV[6 + (i - 1) * 4 + offset]) end
  local function lane_limit(i) return field(i, 1) end
  local function flex_limit(i) return field(i, 2) end
  local function cost(i) return field(i, 3) end
  local open = 0 -- the candidates any request may use: the first ones
  while open < n and field(open + 1, 4) ~= 2 do open = open + 1 end

  local counts, no_room, full = {}, {}, 0
  local function room(i, limit)
    if limit < 0 then return true end
    if counts[i] == nil then
      redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now)
      counts[i] = redis.call('ZCARD', KEYS[i])
    end
    if counts[i] < limit then return true end
    if not no_room[i] then
      no_room[i] = true
      full = full + 2 ^ (i - 1)
    end
    return false
  end

  local pin_key = KEYS[n + 1]
  local held = pin_key and redis.call('HMGET', pin_key, 'tier')[1]
  local chosen, pin, pinned = 1, ${String(PIN_NONE)}, 0
  if held then
    for i = 1, m do
      if ARGV[6 + 4 * n + i] == held then pinned = i end
    end
    if pinned == 0 or pinned > n or field(pinned, 4) == 1 then
      pin = ${String(PIN_BROKEN)}
    else
      pin = ${String(PIN_KEPT)}
      -- A full pinned tier gives this one request to the first tier, if that costs no more.
      if open == 0 or room(pinned, lane_limit(pinned)) or cost(1) > cost(pinned) then
        chosen = pinned
      end
    end
  end

  if chosen > open and chosen ~= pinned then
    return { ${String(NO_TIER)}, 0, pin, pinned, 0, 0, full }
  end

  local placed, moved = 0, 0
  if room(chosen, lane_limit(chosen)) then
    placed = chosen
  elseif cheaper then
    for i = 1, open do
      if placed == 0 and i ~= chosen and cost(i) <= cost(chosen) and room(i, flex_limit(i)) then
        placed, moved = i, 1
      end
    end
  end
  if placed == 0 then
    local had_room = 0
    for i = 1, open do
      if i ~= chosen and cost(i) <= cost(chosen) and room(i, lane_limit(i)) then had_room = 1 end
    end
    return { ${String(LOAD_SHED)}, chosen, pin, pinned, 0, had_room, full }
  end

  if lane_limit(placed) >= 0 then hold(KEYS[placed], slot, now + hold_ms, hold_ms + 1000) end
  if pin == ${String(PIN_KEPT)} and placed == pinned then
    pin = ${String(PIN_USED)}
    redis.call('PEXPIRE', pin_key, pin_ttl)
  elseif pin_key and pin ~= ${String(PIN_KEPT)} and moved == 0 then
    if pin == ${String(PIN_NONE)} then pin = ${String(PIN_SET)} end
    redis.call('HSET', pin_key, 'tier', ARGV[6 + 4 * n + placed])
    redis.call('PEXPIRE', pin_key, pin_ttl)
  end
  return { ${String(ADMITTED)}, placed, pin, pinned, moved, 0, full }
end
`;

export const PLACE_SCRIPT = `${PLACE_LOGIC}${REDIS_NOW}
return place(now)
`;

// Tests only: the same logic at a supplied time, the last argument, in ms.
export const PLACE_SCRIPT_AT = `${PLACE_LOGIC}
return place(tonumber(ARGV[#ARGV]))
`;

// Moves a request's slot to another tier (a budget downgrade), or changes nothing if that tier has
// no room.
// KEYS: 1 the new tier's in-flight set  2 the old tier's, only if a slot is held there.
// ARGV: 1 slot id  2 the lane's limit on the new tier, -1 for no stated capacity  3 hold ms.
// Returns 1 moved, 3 no room.
export const MOVE_SCRIPT = `${HOLD}${REDIS_NOW}
local limit, hold_ms = tonumber(ARGV[2]), tonumber(ARGV[3])
if limit >= 0 then
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
  if redis.call('ZCARD', KEYS[1]) >= limit then return ${String(LOAD_SHED)} end
  hold(KEYS[1], ARGV[1], now + hold_ms, hold_ms + 1000)
end
if KEYS[2] then redis.call('ZREM', KEYS[2], ARGV[1]) end
return ${String(ADMITTED)}
`;

// One tier's in-flight set at a site (plan D4).
export function tierKey(site: string, tier: string): string {
  return `site:${site}:tier:${tier}:inflight`;
}
