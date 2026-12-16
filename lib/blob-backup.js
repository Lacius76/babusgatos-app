const { normalizeUnixSeconds } = require("./unix-time");

const LOCATION_KEY = "babusgatos:van-location";

function redactKey(key) {
  const text = String(key || "");
  if (text.startsWith("push:sub:")) return "push:sub:[redacted]";
  return text;
}

function redactMessage(message) {
  return String(message || "")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/https?:\/\/\S+/gi, "[redacted-url]")
    .replace(/token["']?\s*[:=]\s*["'][^"']+["']/gi, "token=[redacted]");
}

function findDuplicateKeys(text) {
  let i = 0;
  const duplicates = [];

  function skipWs() {
    while (i < text.length && /\s/.test(text[i])) i += 1;
  }

  function parseString() {
    if (text[i] !== '"') throw new Error("invalid_json");
    i += 1;
    let out = "";
    while (i < text.length) {
      const ch = text[i];
      i += 1;
      if (ch === '"') return out;
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const esc = text[i];
      i += 1;
      if (esc === "u") {
        const hex = text.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error("invalid_json");
        out += String.fromCharCode(parseInt(hex, 16));
        i += 4;
      } else if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "b") out += "\b";
      else if (esc === "f") out += "\f";
      else if (esc === '"' || esc === "\\" || esc === "/") out += esc;
      else throw new Error("invalid_json");
    }
    throw new Error("invalid_json");
  }

  function parseObject(recordDuplicates) {
    if (text[i] !== "{") throw new Error("invalid_json");
    i += 1;
    const seen = new Set();
    skipWs();
    if (text[i] === "}") {
      i += 1;
      return;
    }
    while (i < text.length) {
      skipWs();
      const key = parseString();
      if (seen.has(key)) duplicates.push(recordDuplicates ? redactKey(key) : "[nested]");
      seen.add(key);
      skipWs();
      if (text[i] !== ":") throw new Error("invalid_json");
      i += 1;
      parseValue();
      skipWs();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "}") {
        i += 1;
        return;
      }
      throw new Error("invalid_json");
    }
    throw new Error("invalid_json");
  }

  function parseArray() {
    if (text[i] !== "[") throw new Error("invalid_json");
    i += 1;
    skipWs();
    if (text[i] === "]") {
      i += 1;
      return;
    }
    while (i < text.length) {
      parseValue();
      skipWs();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "]") {
        i += 1;
        return;
      }
      throw new Error("invalid_json");
    }
    throw new Error("invalid_json");
  }

  function parseValue() {
    skipWs();
    const ch = text[i];
    if (ch === "{") return parseObject(false);
    if (ch === "[") return parseArray();
    if (ch === '"') {
      parseString();
      return;
    }
    if (text.startsWith("true", i)) {
      i += 4;
      return;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const start = i;
      i += 1;
      while (i < text.length && /[0-9eE+.\-]/.test(text[i])) i += 1;
      if (!Number.isFinite(Number(text.slice(start, i)))) throw new Error("invalid_json");
      return;
    }
    throw new Error("invalid_json");
  }

  function parseRoot() {
    skipWs();
    if (text[i] !== "{") throw new Error("invalid_json");
    i += 1;
    const seen = new Set();
    skipWs();
    if (text[i] === "}") {
      i += 1;
      return;
    }
    while (i < text.length) {
      skipWs();
      const key = parseString();
      if (seen.has(key)) duplicates.push(key);
      seen.add(key);
      skipWs();
      if (text[i] !== ":") throw new Error("invalid_json");
      i += 1;
      skipWs();
      if ((key === "values" || key === "sets") && text[i] === "{") {
        parseObject(true);
      } else {
        parseValue();
      }
      skipWs();
      if (text[i] === ",") {
        i += 1;
        continue;
      }
      if (text[i] === "}") {
        i += 1;
        skipWs();
        if (i !== text.length) throw new Error("invalid_json");
        return;
      }
      throw new Error("invalid_json");
    }
    throw new Error("invalid_json");
  }

  parseRoot();
  return duplicates;
}

function keyKind(section, key) {
  if (section === "values" && key === LOCATION_KEY) return "location";
  if (section === "values" && key.startsWith("push:sub:") && key.length > "push:sub:".length) return "subscription";
  if (section === "values" && key.startsWith("last_notified:") && key.length > "last_notified:".length) return "cooldown";
  if (section === "sets" && key.startsWith("subscribers:") && key.length > "subscribers:".length) return "subscribers";
  return null;
}

function isCooldownRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.prototype.hasOwnProperty.call(value, "value")) return false;
  if (!Object.prototype.hasOwnProperty.call(value, "expiresAt")) return false;
  return Number.isFinite(Number(value.value)) && Number.isFinite(Number(value.expiresAt));
}

function validateLocation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid_location";
  if (isCooldownRecord(value)) return "invalid_location";
  const lat = Number(value.lat);
  const lon = Number(value.lon);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return "invalid_location";
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) return "invalid_location";
  if (value.tst != null && normalizeUnixSeconds(value.tst) == null) return "invalid_location_tst";
  return null;
}

function validateSubscription(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid_subscription";
  if (isCooldownRecord(value)) return "invalid_subscription";
  const sub = value.subscription;
  if (!sub || typeof sub.endpoint !== "string" || !sub.endpoint.trim()) return "invalid_subscription";
  if (!sub.keys || typeof sub.keys.p256dh !== "string" || typeof sub.keys.auth !== "string") return "invalid_subscription";
  if (!Array.isArray(value.towns) || value.towns.some((town) => typeof town !== "string" || !town.trim())) {
    return "invalid_subscription";
  }
  return null;
}

function validateMembers(members) {
  if (!Array.isArray(members)) return "invalid_set";
  const seen = new Set();
  for (const member of members) {
    if (typeof member !== "string" || !member.trim()) return "invalid_set";
    if (seen.has(member)) return "duplicate_set_member";
    seen.add(member);
  }
  return null;
}

function validateBackup(doc) {
  const issues = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return [{ code: "invalid_document" }];
  }
  const top = Object.keys(doc);
  for (const key of top) {
    if (key !== "values" && key !== "sets") issues.push({ code: "unexpected_key", key });
  }
  if (!doc.values || typeof doc.values !== "object" || Array.isArray(doc.values)) {
    issues.push({ code: "invalid_values" });
  }
  if (!doc.sets || typeof doc.sets !== "object" || Array.isArray(doc.sets)) {
    issues.push({ code: "invalid_sets" });
  }
  if (issues.length) return issues;

  const valueKeys = new Set(Object.keys(doc.values));
  for (const key of Object.keys(doc.sets)) {
    if (valueKeys.has(key)) issues.push({ code: "key_in_values_and_sets", key: redactKey(key) });
  }

  for (const [key, value] of Object.entries(doc.values)) {
    const kind = keyKind("values", key);
    if (!kind) {
      issues.push({ code: "unexpected_key", key: redactKey(key) });
      continue;
    }
    if (kind === "location") {
      const code = validateLocation(value);
      if (code) issues.push({ code, key: redactKey(key) });
    } else if (kind === "subscription") {
      const code = validateSubscription(value);
      if (code) issues.push({ code, key: redactKey(key) });
    } else if (kind === "cooldown") {
      if (!isCooldownRecord(value)) issues.push({ code: "invalid_cooldown", key: redactKey(key) });
    }
  }

  for (const [key, members] of Object.entries(doc.sets)) {
    const kind = keyKind("sets", key);
    if (!kind) {
      issues.push({ code: "unexpected_key", key: redactKey(key) });
      continue;
    }
    const code = validateMembers(members);
    if (code) issues.push({ code, key: redactKey(key) });
  }

  return issues;
}

function parseBackupText(text) {
  let duplicates = [];
  try {
    duplicates = findDuplicateKeys(text);
  } catch (err) {
    return { ok: false, issues: [{ code: err.message === "invalid_json" ? "invalid_json" : "invalid_json" }] };
  }
  if (duplicates.length) {
    return { ok: false, issues: duplicates.map((key) => ({ code: "duplicate_key", key })) };
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, issues: [{ code: "invalid_json" }] };
  }
  const issues = validateBackup(doc);
  if (issues.length) return { ok: false, issues };
  return { ok: true, doc, issues: [] };
}

function membersEqual(left, right) {
  const a = [...(left || [])].map(String).sort();
  const b = [...(right || [])].map(String).sort();
  if (a.length !== b.length) return false;
  return a.every((member, index) => member === b[index]);
}

function planSetUpdate(existingMembers, backupMembers) {
  if (existingMembers == null) return "sadd";
  if (membersEqual(existingMembers, backupMembers)) return "unchanged";
  return "replace";
}

function planValueWrite(key, value, nowMs) {
  if (key.startsWith("last_notified:")) {
    const ttl = Math.floor((Number(value.expiresAt) - nowMs) / 1000);
    if (ttl < 1) return { op: "delete_expired" };
    return { op: "set", value: Number(value.value), ex: ttl };
  }
  if (key === LOCATION_KEY && value.tst != null) {
    return { op: "set", value: { ...value, tst: normalizeUnixSeconds(value.tst) } };
  }
  return { op: "set", value };
}

function jsonEqual(left, right) {
  if (left === right) return true;
  if (typeof left !== typeof right) return false;
  if (left == null || right == null) return left === right;
  if (typeof left !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => jsonEqual(item, right[index]));
  }
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && jsonEqual(left[key], right[key]));
}

function rerunInstructions(writesStarted) {
  if (!writesStarted) {
    return "Import stopped before any Redis write. No keys were changed. Fix the reported error and rerun the same command. The database is not flushed.";
  }
  return "Import failed after it may have written data. The database is not flushed. Redis MULTI/EXEC isolates a set replacement from other clients, but it does not roll back an earlier command in that transaction when a later command errors. A network failure can also leave it unknown whether the transaction ran. Read each affected set with SMEMBERS before deciding to rerun. A rerun overwrites string keys with SET and replaces each set so its members match the backup. A key that is not in the backup still stops the rerun before further writes.";
}

function transactionUncertainInstructions(key) {
  return `The MULTI/EXEC result for ${key} is uncertain. The DEL and SADD are isolated from other clients, but Redis does not roll back a command that already ran if a later command in the transaction errors. A lost response also means this process cannot tell whether EXEC ran. Read that set with SMEMBERS and compare it with the backup before deciding what to do. Rerun remains safe after that check: the same import replaces the set so its members match the backup, and the database is not flushed.`;
}

module.exports = {
  LOCATION_KEY,
  redactKey,
  redactMessage,
  findDuplicateKeys,
  validateBackup,
  parseBackupText,
  membersEqual,
  planSetUpdate,
  planValueWrite,
  jsonEqual,
  rerunInstructions,
  transactionUncertainInstructions,
};
