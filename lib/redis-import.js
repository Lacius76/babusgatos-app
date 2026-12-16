const {
  parseBackupText,
  planSetUpdate,
  planValueWrite,
  membersEqual,
  jsonEqual,
  redactKey,
  redactMessage,
  rerunInstructions,
  transactionUncertainInstructions,
} = require("./blob-backup");

function hostOf(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  try {
    if (text.includes("://")) return new URL(text).host.toLowerCase().replace(/\.+$/, "");
  } catch {
    return null;
  }
  if (/[\s/@:\\]/.test(text)) return null;
  return text.toLowerCase().replace(/\.+$/, "");
}

function verifyProductionDatabaseIdentity({ url, expectedHost, confirmed }) {
  if (confirmed !== true) return { ok: false, code: "confirmation_required" };
  const expected = hostOf(expectedHost);
  if (!expected) return { ok: false, code: "expected_host_missing" };
  const actual = hostOf(url);
  if (!actual) return { ok: false, code: "redis_url_invalid" };
  if (actual !== expected) return { ok: false, code: "database_identity_mismatch" };
  return { ok: true };
}

// @upstash/redis 1.38 multi() posts one /multi-exec request. Upstash runs those
// commands in Redis MULTI/EXEC, so other clients cannot observe or change the
// set between DEL and SADD. pipeline() does not give that isolation and is not
// used here.
//
// MULTI/EXEC does not roll back a command that already ran when a later command
// in the same transaction returns an error. A network failure or a lost
// response also leaves this client unsure whether EXEC ran. replaceSetExact
// reports transaction_uncertain in that case. The caller reads the set once,
// if it can, and stops so the operator can compare SMEMBERS with the backup
// before rerunning.
async function replaceSetExact(redis, key, members) {
  if (typeof redis.multi !== "function") {
    throw new Error("multi_unavailable");
  }
  const tx = redis.multi();
  tx.del(key);
  if (members.length) tx.sadd(key, ...members);
  try {
    await tx.exec();
  } catch (err) {
    const uncertain = new Error("transaction_uncertain");
    uncertain.code = "transaction_uncertain";
    uncertain.key = key;
    uncertain.cause = err;
    throw uncertain;
  }
}

async function uncertainSetResult(redis, key, members, writesStarted) {
  let readback = "unavailable";
  try {
    const observed = await redis.smembers(key);
    readback = membersEqual(observed, members) ? "matches" : "differs";
  } catch {
    readback = "unavailable";
  }
  const safeKey = redactKey(key);
  return {
    ok: false,
    writesStarted,
    code: "transaction_uncertain",
    key: safeKey,
    readback,
    rerun: transactionUncertainInstructions(safeKey),
  };
}

async function listKeys(redis) {
  const keys = [];
  let cursor = 0;
  do {
    const result = await redis.scan(cursor, { count: 200 });
    const next = Array.isArray(result) ? result[0] : result && result.cursor;
    const batch = Array.isArray(result) ? result[1] : result && result.keys;
    if (!Array.isArray(batch) || !Number.isFinite(Number(next))) {
      throw new Error("scan_failed");
    }
    keys.push(...batch);
    cursor = Number(next);
  } while (cursor !== 0);
  return keys;
}

async function importBackup(redis, text, nowMs = Date.now()) {
  const parsed = parseBackupText(text);
  if (!parsed.ok) {
    return {
      ok: false,
      writesStarted: false,
      code: "invalid_backup",
      issues: parsed.issues,
      rerun: rerunInstructions(false),
    };
  }

  const doc = parsed.doc;
  const expected = new Map();
  for (const key of Object.keys(doc.values)) expected.set(key, "string");
  for (const key of Object.keys(doc.sets)) expected.set(key, "set");

  let existing;
  try {
    existing = await listKeys(redis);
  } catch (err) {
    return {
      ok: false,
      writesStarted: false,
      code: "scan_failed",
      message: redactMessage(err.message),
      rerun: rerunInstructions(false),
    };
  }

  const unexpected = existing.filter((key) => !expected.has(key));
  if (unexpected.length) {
    return {
      ok: false,
      writesStarted: false,
      code: "unexpected_keys",
      unexpectedCount: unexpected.length,
      unexpectedKeys: unexpected.map(redactKey),
      rerun: rerunInstructions(false),
    };
  }

  try {
    for (const key of existing) {
      const type = await redis.type(key);
      const want = expected.get(key);
      if (type !== "none" && type !== want) {
        return {
          ok: false,
          writesStarted: false,
          code: "wrong_type",
          key: redactKey(key),
          type,
          rerun: rerunInstructions(false),
        };
      }
    }
  } catch (err) {
    return {
      ok: false,
      writesStarted: false,
      code: "type_check_failed",
      message: redactMessage(err.message),
      rerun: rerunInstructions(false),
    };
  }

  let writesStarted = false;
  try {
    for (const [key, value] of Object.entries(doc.values)) {
      const plan = planValueWrite(key, value, nowMs);
      if (plan.op === "delete_expired") {
        const type = await redis.type(key);
        if (type !== "none") {
          writesStarted = true;
          await redis.del(key);
        }
        continue;
      }
      writesStarted = true;
      if (plan.ex != null) await redis.set(key, plan.value, { ex: plan.ex });
      else await redis.set(key, plan.value);
      const readback = await redis.get(key);
      if (!jsonEqual(readback, plan.value)) {
        const error = new Error("value_mismatch");
        error.key = redactKey(key);
        throw error;
      }
    }

    for (const [key, members] of Object.entries(doc.sets)) {
      const type = await redis.type(key);
      const existingMembers = type === "set" ? await redis.smembers(key) : null;
      const action = planSetUpdate(existingMembers, members);
      if (action === "unchanged") continue;
      if (action !== "sadd" && action !== "replace") throw new Error("invalid_set_plan");
      if (action === "replace") {
        writesStarted = true;
        try {
          await replaceSetExact(redis, key, members);
        } catch (err) {
          if (err.code !== "transaction_uncertain") throw err;
          return uncertainSetResult(redis, key, members, writesStarted);
        }
      } else if (members.length) {
        writesStarted = true;
        await redis.sadd(key, ...members);
      }
      const after = await redis.smembers(key);
      if (!membersEqual(after, members)) {
        const error = new Error("set_mismatch");
        error.key = redactKey(key);
        throw error;
      }
    }
  } catch (err) {
    return {
      ok: false,
      writesStarted,
      code: "write_failed",
      message: redactMessage(err.message),
      key: err.key ? redactKey(err.key) : undefined,
      rerun: rerunInstructions(writesStarted),
    };
  }

  return { ok: true, writesStarted, code: "ok", rerun: null };
}

async function importProductionBackup({ redis, text, url, expectedHost, confirmed, nowMs = Date.now() }) {
  const identity = verifyProductionDatabaseIdentity({ url, expectedHost, confirmed });
  if (!identity.ok) {
    return {
      ok: false,
      writesStarted: false,
      code: identity.code,
      rerun: rerunInstructions(false),
    };
  }
  return importBackup(redis, text, nowMs);
}

module.exports = {
  importBackup,
  importProductionBackup,
  listKeys,
  verifyProductionDatabaseIdentity,
  replaceSetExact,
};
