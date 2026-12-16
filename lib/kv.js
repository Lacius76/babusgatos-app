let redisClient = null;

function trimmed(value) {
  return String(value || "").trim();
}

function selectRedisCredentials(env = process.env) {
  const upstashUrl = trimmed(env.UPSTASH_REDIS_REST_URL);
  const upstashToken = trimmed(env.UPSTASH_REDIS_REST_TOKEN);
  if (upstashUrl || upstashToken) {
    if (upstashUrl && upstashToken) {
      return { url: upstashUrl, token: upstashToken, source: "upstash" };
    }
    return null;
  }

  const kvUrl = trimmed(env.KV_REST_API_URL);
  const kvToken = trimmed(env.KV_REST_API_TOKEN);
  if (kvUrl && kvToken) {
    return { url: kvUrl, token: kvToken, source: "kv" };
  }
  return null;
}

function hasRedisEnv() {
  return Boolean(selectRedisCredentials());
}

function getRedisEnvStatus() {
  const selected = selectRedisCredentials();
  return {
    upstashUrl: Boolean(trimmed(process.env.UPSTASH_REDIS_REST_URL)),
    upstashToken: Boolean(trimmed(process.env.UPSTASH_REDIS_REST_TOKEN)),
    kvUrl: Boolean(trimmed(process.env.KV_REST_API_URL)),
    kvToken: Boolean(trimmed(process.env.KV_REST_API_TOKEN)),
    configured: Boolean(selected),
    source: selected?.source ?? null,
  };
}

async function getRedis() {
  const creds = selectRedisCredentials();
  if (!creds) return null;
  if (!redisClient) {
    const { Redis } = await import("@upstash/redis");
    redisClient = new Redis({ url: creds.url, token: creds.token });
  }
  return redisClient;
}

module.exports = { getRedis, hasRedisEnv, getRedisEnvStatus, selectRedisCredentials };
