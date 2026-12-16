#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { importProductionBackup, verifyProductionDatabaseIdentity } = require("../lib/redis-import");
const { parseBackupText, rerunInstructions, redactMessage } = require("../lib/blob-backup");

const TARGET = "babusgatos-production";

function fail(result) {
  console.error(`Import failed: ${result.code}`);
  if (result.message) console.error(result.message);
  if (result.key) console.error(`key: ${result.key}`);
  if (result.readback) console.error(`readback: ${result.readback}`);
  if (result.type) console.error(`type: ${result.type}`);
  if (Array.isArray(result.issues)) {
    for (const issue of result.issues) {
      console.error(issue.key ? `${issue.code} ${issue.key}` : issue.code);
    }
  }
  if (result.unexpectedCount != null) {
    console.error(`unexpected_keys: ${result.unexpectedCount}`);
    for (const key of result.unexpectedKeys || []) console.error(`unexpected: ${key}`);
  }
  console.error(result.rerun || rerunInstructions(Boolean(result.writesStarted)));
  process.exit(1);
}

function parseArgs(argv) {
  let target = null;
  let file = null;
  let confirmProductionImport = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") target = argv[++i];
    else if (arg === "--file") file = argv[++i];
    else if (arg === "--confirm-production-import") confirmProductionImport = true;
    else {
      throw new Error("unknown_arg");
    }
  }
  return { target, file, confirmProductionImport };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch {
    console.error("Usage: node scripts/import-blob-to-redis.js --target babusgatos-production --confirm-production-import --file <backup.json>");
    process.exit(1);
  }

  if (args.target !== TARGET) {
    console.error(`Refusing import. --target must be ${TARGET}.`);
    console.error("Preview and Development use a separate database and are not imported by this script.");
    console.error(rerunInstructions(false));
    process.exit(1);
  }
  if (!args.confirmProductionImport) {
    console.error("Refusing import. Pass --confirm-production-import after checking the Upstash database name.");
    console.error(rerunInstructions(false));
    process.exit(1);
  }
  if (!args.file) {
    console.error("Missing --file.");
    console.error(rerunInstructions(false));
    process.exit(1);
  }

  const url = String(process.env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = String(process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  const expectedHost = process.env.BABUSGATOS_PRODUCTION_REDIS_HOST;
  if (!url || !token) {
    console.error("Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to the Babusgatos Production database.");
    console.error("KV_REST_API_URL and KV_REST_API_TOKEN are ignored.");
    console.error(rerunInstructions(false));
    process.exit(1);
  }
  const identity = verifyProductionDatabaseIdentity({
    url,
    expectedHost,
    confirmed: args.confirmProductionImport,
  });
  if (!identity.ok) {
    console.error(`Refusing import. Set BABUSGATOS_PRODUCTION_REDIS_HOST to the hostname of the Babusgatos Production database. Code: ${identity.code}`);
    console.error("An empty database is not accepted as proof of identity. No Redis command was sent.");
    console.error(rerunInstructions(false));
    process.exit(1);
  }

  const text = fs.readFileSync(path.resolve(args.file), "utf8");
  const parsed = parseBackupText(text);
  if (!parsed.ok) {
    fail({
      code: "invalid_backup",
      issues: parsed.issues,
      writesStarted: false,
      rerun: rerunInstructions(false),
    });
  }

  const { Redis } = await import("@upstash/redis");
  const redis = new Redis({ url, token });
  const result = await importProductionBackup({
    redis,
    text,
    url,
    expectedHost,
    confirmed: args.confirmProductionImport,
  });
  if (!result.ok) fail(result);
  console.log(`Import ok. target=${TARGET} writes=${result.writesStarted ? "yes" : "no"}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Import failed: ${redactMessage(err && err.message)}`);
    console.error(rerunInstructions(true));
    process.exit(1);
  });
}
