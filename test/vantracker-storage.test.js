const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { selectRedisCredentials } = require("../lib/kv");
const {
  normalizeUnixSeconds,
  storedUnixSeconds,
  isFreshUnixSeconds,
  NOTIFY_MAX_AGE_SEC,
  NOTIFY_FUTURE_SKEW_SEC,
} = require("../lib/unix-time");
const {
  parseBackupText,
  planSetUpdate,
  rerunInstructions,
} = require("../lib/blob-backup");
const { importBackup, importProductionBackup } = require("../lib/redis-import");
const { NAGYCENK_CENTER, arrivalNotifyDecision, maybeNotifyNagycenkArrival } = require("../lib/push");

const NOW_MS = 1_700_000_000_000;
const NOW_SEC = 1_700_000_000;

function backup(overrides = {}) {
  return JSON.stringify({
    values: {
      "babusgatos:van-location": {
        lat: 47.6,
        lon: 16.7,
        tst: NOW_SEC,
        tid: "vg",
        type: "location",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      "push:sub:https://push.example/device": {
        subscription: {
          endpoint: "https://push.example/device",
          keys: { p256dh: "p256", auth: "auth" },
        },
        towns: ["Nagycenk"],
        lang: "hu",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      "last_notified:Nagycenk": { value: NOW_MS, expiresAt: NOW_MS + 30_000 },
    },
    sets: {
      "subscribers:Nagycenk": ["https://push.example/device"],
    },
    ...overrides,
  });
}

function memoryRedis(initial = {}) {
  const data = new Map(Object.entries(initial).map(([key, entry]) => [key, structuredClone(entry)]));
  const calls = [];
  const redis = {
    calls,
    data,
    async scan(cursor) {
      calls.push("scan");
      if (Number(cursor) !== 0) return ["0", []];
      return ["0", [...data.keys()]];
    },
    async type(key) {
      return data.has(key) ? data.get(key).type : "none";
    },
    async get(key) {
      const entry = data.get(key);
      return entry && entry.type === "string" ? structuredClone(entry.value) : null;
    },
    async set(key, value, options) {
      calls.push({ op: "set", key, ex: options && options.ex });
      data.set(key, { type: "string", value: structuredClone(value) });
    },
    async del(key) {
      calls.push({ op: "del", key });
      data.delete(key);
    },
    async sadd(key, ...members) {
      calls.push({ op: "sadd", key, members: [...members] });
      const entry = data.get(key);
      const current = entry && entry.type === "set" ? entry.value : [];
      data.set(key, { type: "set", value: [...new Set([...current, ...members])] });
    },
    async smembers(key) {
      const entry = data.get(key);
      return entry && entry.type === "set" ? [...entry.value] : [];
    },
    async flushdb() {
      calls.push("flushdb");
      throw new Error("flushdb must not be called");
    },
    async flushall() {
      calls.push("flushall");
      throw new Error("flushall must not be called");
    },
  };
  redis.multi = () => {
    const queued = [];
    const api = {
      del(key) {
        queued.push(() => redis.del(key));
        return api;
      },
      sadd(key, ...members) {
        queued.push(() => redis.sadd(key, ...members));
        return api;
      },
      async exec() {
        calls.push({ op: "multi-exec", steps: queued.length });
        for (const step of queued) await step();
      },
    };
    return api;
  };
  return redis;
}

test("redis credentials use one complete pair", () => {
  const upstash = { UPSTASH_REDIS_REST_URL: " https://prod.example ", UPSTASH_REDIS_REST_TOKEN: " prod-token " };
  const selected = selectRedisCredentials(upstash);
  assert.equal(selected.source, "upstash");
  assert.equal(selected.url, "https://prod.example");
  assert.equal(selected.token, "prod-token");

  const mixed = selectRedisCredentials({
    UPSTASH_REDIS_REST_URL: "https://prod.example",
    KV_REST_API_TOKEN: "other-token",
    KV_REST_API_URL: "https://other.example",
  });
  assert.equal(mixed, null);

  const kv = selectRedisCredentials({
    KV_REST_API_URL: "https://kv.example",
    KV_REST_API_TOKEN: "kv-token",
  });
  assert.equal(kv.source, "kv");

  const upstashWins = selectRedisCredentials({
    ...upstash,
    KV_REST_API_URL: "https://kv.example",
    KV_REST_API_TOKEN: "kv-token",
  });
  assert.equal(upstashWins.source, "upstash");
  assert.equal(upstashWins.url, "https://prod.example");
});

test("timestamps stay in unix seconds", () => {
  assert.equal(normalizeUnixSeconds(NOW_SEC), NOW_SEC);
  assert.equal(normalizeUnixSeconds(String(NOW_SEC)), NOW_SEC);
  assert.equal(normalizeUnixSeconds(NOW_MS), NOW_SEC);
  assert.equal(normalizeUnixSeconds(undefined), null);
  assert.equal(normalizeUnixSeconds("nope"), null);
  assert.equal(normalizeUnixSeconds(100), null);
  assert.equal(storedUnixSeconds(undefined, NOW_MS), NOW_SEC);
  assert.equal(storedUnixSeconds(NOW_MS, NOW_MS), NOW_SEC);
  assert.ok(storedUnixSeconds(undefined, NOW_MS) < 1e12);
  assert.equal(isFreshUnixSeconds(NOW_SEC, NOW_MS), true);
  assert.equal(isFreshUnixSeconds(NOW_SEC - NOTIFY_MAX_AGE_SEC, NOW_MS), true);
  assert.equal(isFreshUnixSeconds(NOW_SEC - NOTIFY_MAX_AGE_SEC - 1, NOW_MS), false);
  assert.equal(isFreshUnixSeconds(NOW_SEC + NOTIFY_FUTURE_SKEW_SEC, NOW_MS), true);
  assert.equal(isFreshUnixSeconds(NOW_SEC + NOTIFY_FUTURE_SKEW_SEC + 1, NOW_MS), false);
  assert.equal(isFreshUnixSeconds(NOW_MS, NOW_MS), true);
});

test("missing or invalid tst never decides to notify", async () => {
  const savedPublic = process.env.VAPID_PUBLIC_KEY;
  const savedPrivate = process.env.VAPID_PRIVATE_KEY;
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  try {
    const center = NAGYCENK_CENTER;
    assert.equal(arrivalNotifyDecision(center.lat, center.lon, undefined, NOW_MS).reason, "invalid_tst");
    assert.equal(arrivalNotifyDecision(center.lat, center.lon, "bad", NOW_MS).reason, "invalid_tst");
    assert.equal(arrivalNotifyDecision(center.lat, center.lon, NOW_SEC - 7200, NOW_MS).reason, "stale_tst");
    assert.equal(arrivalNotifyDecision(center.lat, center.lon, NOW_MS, NOW_MS).notify, true);
    assert.equal(arrivalNotifyDecision(center.lat, center.lon, NOW_SEC, NOW_MS).notify, true);
    assert.equal(arrivalNotifyDecision(47, 19, NOW_SEC, NOW_MS).reason, "outside_radius");

    const skipped = await maybeNotifyNagycenkArrival(center.lat, center.lon, null);
    assert.deepEqual(skipped, { skipped: true, reason: "invalid_tst" });
  } finally {
    if (savedPublic == null) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = savedPublic;
    if (savedPrivate == null) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = savedPrivate;
  }
});

test("backup validation rejects duplicate, unexpected, and colliding keys", () => {
  const ok = parseBackupText(backup());
  assert.equal(ok.ok, true);

  const duplicate = '{"values":{"babusgatos:van-location":{"lat":47.6,"lon":16.7},"babusgatos:van-location":{"lat":1,"lon":2}},"sets":{}}';
  const dup = parseBackupText(duplicate);
  assert.equal(dup.ok, false);
  assert.equal(dup.issues[0].code, "duplicate_key");

  const extra = JSON.parse(backup());
  extra.values["other:key"] = { lat: 1, lon: 2 };
  const unexpected = parseBackupText(JSON.stringify(extra));
  assert.equal(unexpected.ok, false);
  assert.equal(unexpected.issues.some((issue) => issue.code === "unexpected_key"), true);

  const collision = JSON.parse(backup());
  collision.sets["babusgatos:van-location"] = ["x"];
  const collided = parseBackupText(JSON.stringify(collision));
  assert.equal(collided.ok, false);
  assert.equal(collided.issues.some((issue) => issue.code === "key_in_values_and_sets"), true);

  const badTst = JSON.parse(backup());
  badTst.values["babusgatos:van-location"].tst = 42;
  assert.equal(parseBackupText(JSON.stringify(badTst)).ok, false);
});

test("existing sets are replaced instead of appended", () => {
  assert.equal(planSetUpdate(null, ["a"]), "sadd");
  assert.equal(planSetUpdate(["a"], ["a"]), "unchanged");
  assert.equal(planSetUpdate(["a", "extra"], ["a"]), "replace");
  assert.equal(planSetUpdate([], ["a"]), "replace");
});

test("import writes an empty database and replaces a set that has extra members", async () => {
  const text = backup();
  const empty = memoryRedis();
  const created = await importBackup(empty, text, NOW_MS);
  assert.equal(created.ok, true);
  assert.equal(created.writesStarted, true);
  assert.deepEqual(empty.data.get("subscribers:Nagycenk").value, ["https://push.example/device"]);
  assert.equal(empty.data.get("babusgatos:van-location").value.tst, NOW_SEC);
  const cooldown = empty.calls.find((call) => call.op === "set" && call.key === "last_notified:Nagycenk");
  assert.equal(cooldown.ex, 30);
  assert.equal(empty.calls.includes("flushdb"), false);
  assert.equal(empty.calls.includes("flushall"), false);

  const dirty = memoryRedis({
    "subscribers:Nagycenk": { type: "set", value: ["https://push.example/device", "https://push.example/extra"] },
  });
  const replaced = await importBackup(dirty, text, NOW_MS);
  assert.equal(replaced.ok, true);
  assert.deepEqual(dirty.data.get("subscribers:Nagycenk").value, ["https://push.example/device"]);
  assert.equal(dirty.calls.some((call) => call.op === "multi-exec" && call.steps === 2), true);
  assert.equal(dirty.calls.some((call) => call.op === "del" && call.key === "subscribers:Nagycenk"), true);
  const saddAfterDel = dirty.calls.filter((call) => call.op === "sadd" || call.op === "del");
  const delAt = saddAfterDel.findIndex((call) => call.op === "del");
  const saddAt = saddAfterDel.findIndex((call) => call.op === "sadd");
  assert.ok(delAt !== -1 && saddAt > delAt);

  const same = memoryRedis();
  await importBackup(same, text, NOW_MS);
  same.calls.length = 0;
  const rerun = await importBackup(same, text, NOW_MS);
  assert.equal(rerun.ok, true);
  assert.equal(same.calls.some((call) => call.op === "sadd"), false);
  assert.equal(same.calls.some((call) => call.op === "del"), false);
});

test("import aborts before writes when Redis has an unexpected key or the wrong type", async () => {
  const text = backup();
  const foreign = memoryRedis({
    "summon:secret": { type: "string", value: "leave-me" },
  });
  const blocked = await importBackup(foreign, text, NOW_MS);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.writesStarted, false);
  assert.equal(blocked.code, "unexpected_keys");
  assert.equal(foreign.data.get("summon:secret").value, "leave-me");
  assert.equal(foreign.calls.some((call) => call.op === "set" || call.op === "del" || call.op === "sadd"), false);

  const wrong = memoryRedis({
    "subscribers:Nagycenk": { type: "string", value: "not-a-set" },
  });
  const typed = await importBackup(wrong, text, NOW_MS);
  assert.equal(typed.ok, false);
  assert.equal(typed.writesStarted, false);
  assert.equal(typed.code, "wrong_type");
  assert.equal(wrong.data.get("subscribers:Nagycenk").value, "not-a-set");
});

test("a failed import can be rerun and ends with the backup set", async () => {
  const text = backup();
  let saddAttempts = 0;
  const redis = memoryRedis();
  const originalSadd = redis.sadd.bind(redis);
  redis.sadd = async (key, ...members) => {
    saddAttempts += 1;
    if (saddAttempts === 1) throw new Error("Bearer secret-token https://bad.example/token");
    return originalSadd(key, ...members);
  };
  const failed = await importBackup(redis, text, NOW_MS);
  assert.equal(failed.ok, false);
  assert.equal(failed.writesStarted, true);
  assert.equal(failed.message.includes("secret-token"), false);
  assert.equal(failed.message.includes("bad.example"), false);
  assert.match(failed.rerun, /before deciding to rerun/);
  assert.match(rerunInstructions(false), /before any Redis write/);

  const retried = await importBackup(redis, text, NOW_MS);
  assert.equal(retried.ok, true);
  assert.deepEqual(redis.data.get("subscribers:Nagycenk").value, ["https://push.example/device"]);
});

test("millisecond location tst is stored as seconds and expired cooldowns are removed", async () => {
  const doc = JSON.parse(backup());
  doc.values["babusgatos:van-location"].tst = NOW_MS;
  doc.values["last_notified:Nagycenk"].expiresAt = NOW_MS - 1000;
  const redis = memoryRedis({
    "last_notified:Nagycenk": { type: "string", value: 1 },
  });
  const result = await importBackup(redis, JSON.stringify(doc), NOW_MS);
  assert.equal(result.ok, true);
  assert.equal(redis.data.get("babusgatos:van-location").value.tst, NOW_SEC);
  assert.equal(redis.data.has("last_notified:Nagycenk"), false);
});

test("a mismatched or missing production database identity writes nothing", async () => {
  const text = backup();
  const url = "https://babusgatos-prod.upstash.io";
  const cases = [
    { confirmed: false, expectedHost: "babusgatos-prod.upstash.io", code: "confirmation_required" },
    { confirmed: true, expectedHost: "other-project.upstash.io", code: "database_identity_mismatch" },
    { confirmed: true, expectedHost: "", code: "expected_host_missing" },
    { confirmed: true, expectedHost: "not a host", code: "expected_host_missing" },
    { confirmed: true, expectedHost: "babusgatos-prod.upstash.io", url: "https://", code: "redis_url_invalid" },
  ];
  for (const item of cases) {
    const redis = memoryRedis();
    const result = await importProductionBackup({
      redis,
      text,
      url: item.url || url,
      expectedHost: item.expectedHost,
      confirmed: item.confirmed,
      nowMs: NOW_MS,
    });
    const printed = JSON.stringify(result);
    assert.equal(result.ok, false);
    assert.equal(result.writesStarted, false);
    assert.equal(result.code, item.code);
    assert.equal(redis.calls.length, 0);
    assert.equal(printed.includes(url), false);
    assert.equal(printed.includes("other-project.upstash.io"), false);
    assert.equal(printed.includes("secret-token"), false);
  }

  const redis = memoryRedis();
  const accepted = await importProductionBackup({
    redis,
    text,
    url,
    expectedHost: "BABUSGATOS-PROD.upstash.io",
    confirmed: true,
    nowMs: NOW_MS,
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.writesStarted, true);
});

test("an uncertain MULTI/EXEC result stops for verification and can be rerun", async () => {
  const text = backup();
  const key = "subscribers:Nagycenk";
  const backupMembers = ["https://push.example/device"];
  const source = fs.readFileSync(path.join(__dirname, "..", "lib/redis-import.js"), "utf8");
  assert.equal(source.includes("neither command is applied"), false);

  const differs = memoryRedis({
    [key]: { type: "set", value: [...backupMembers, "https://push.example/extra"] },
  });
  const differsMulti = differs.multi;
  differs.multi = () => ({
    del() { return this; },
    sadd() { return this; },
    async exec() { throw new Error("socket hang up https://secret.example/token"); },
  });
  const unseen = await importBackup(differs, text, NOW_MS);
  assert.equal(unseen.ok, false);
  assert.equal(unseen.code, "transaction_uncertain");
  assert.equal(unseen.writesStarted, true);
  assert.equal(unseen.readback, "differs");
  assert.match(unseen.rerun, /SMEMBERS/);
  assert.match(unseen.rerun, /before deciding/);
  assert.equal(JSON.stringify(unseen).includes("secret.example"), false);
  assert.deepEqual(differs.data.get(key).value, [...backupMembers, "https://push.example/extra"]);

  const lostResponse = memoryRedis({
    [key]: { type: "set", value: [...backupMembers, "https://push.example/extra"] },
  });
  const realMulti = lostResponse.multi;
  lostResponse.multi = () => {
    const tx = realMulti();
    const exec = tx.exec.bind(tx);
    tx.exec = async () => {
      await exec();
      throw new Error("response lost");
    };
    return tx;
  };
  const matched = await importBackup(lostResponse, text, NOW_MS);
  assert.equal(matched.code, "transaction_uncertain");
  assert.equal(matched.readback, "matches");
  assert.deepEqual(lostResponse.data.get(key).value, backupMembers);

  const unreadable = memoryRedis({
    [key]: { type: "set", value: [...backupMembers, "https://push.example/extra"] },
  });
  unreadable.multi = () => ({
    del() { return this; },
    sadd() { return this; },
    async exec() { throw new Error("timeout"); },
  });
  const readMembers = unreadable.smembers.bind(unreadable);
  let reads = 0;
  unreadable.smembers = async (memberKey) => {
    reads += 1;
    if (reads > 1) throw new Error("read failed");
    return readMembers(memberKey);
  };
  const unavailable = await importBackup(unreadable, text, NOW_MS);
  assert.equal(unavailable.code, "transaction_uncertain");
  assert.equal(unavailable.readback, "unavailable");

  differs.multi = differsMulti;
  const retried = await importBackup(differs, text, NOW_MS);
  assert.equal(retried.ok, true);
  assert.deepEqual(differs.data.get(key).value, backupMembers);
});

test("import tooling does not call FLUSHDB or FLUSHALL", () => {
  const files = ["lib/redis-import.js", "lib/blob-backup.js", "scripts/import-blob-to-redis.js", "scripts/export-blob-store.js"];
  const source = files.map((file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8")).join("\n");
  assert.equal(/\.flush(?:db|all)\s*\(/i.test(source), false);
  assert.equal(/["']FLUSH(?:DB|ALL)["']/i.test(source), false);
});
