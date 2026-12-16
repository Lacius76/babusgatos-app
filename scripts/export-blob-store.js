#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");
const { redactMessage } = require("../lib/blob-backup");

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function main() {
  const destArg = process.argv[2];
  if (!destArg || process.argv.length !== 3) {
    fail("Usage: node scripts/export-blob-store.js <gitignored-backup-path>");
  }

  const dest = path.resolve(destArg);
  const check = spawnSync("git", ["check-ignore", "-q", "--", dest], { encoding: "utf8" });
  if (check.status !== 0) {
    fail("Refusing to write a backup Git does not ignore. Use babusgatos-store*.json, *.backup.json, *.redis-export.json, or backups/.");
  }

  const token = String(process.env.BLOB_READ_WRITE_TOKEN || "").trim();
  if (!token) fail("Set BLOB_READ_WRITE_TOKEN in the environment. The token is not printed.");

  const { get } = await import("@vercel/blob");
  const result = await get("babusgatos-store.json", { access: "private", token });
  if (!result || !result.stream || result.statusCode === 404) {
    fail("Blob object babusgatos-store.json was not found. Nothing was written.");
  }

  const text = await new Response(result.stream).text();
  const doc = JSON.parse(text);
  fs.writeFileSync(dest, text, { mode: 0o600, flag: "wx" });
  const hash = crypto.createHash("sha256").update(text).digest("hex");
  const valueCount = doc && doc.values && typeof doc.values === "object" ? Object.keys(doc.values).length : 0;
  const setCount = doc && doc.sets && typeof doc.sets === "object" ? Object.keys(doc.sets).length : 0;
  console.log(`Backup written. sha256=${hash} values=${valueCount} sets=${setCount}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(redactMessage(err && err.message));
    process.exit(1);
  });
}
