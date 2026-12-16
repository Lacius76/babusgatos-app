const UNIX_SECONDS_MIN = 1e9;
const UNIX_SECONDS_LIMIT = 1e12;
const NOTIFY_MAX_AGE_SEC = 15 * 60;
const NOTIFY_FUTURE_SKEW_SEC = 120;

function normalizeUnixSeconds(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  const seconds = n >= UNIX_SECONDS_LIMIT ? Math.floor(n / 1000) : Math.floor(n);
  if (seconds < UNIX_SECONDS_MIN || seconds >= UNIX_SECONDS_LIMIT) return null;
  return seconds;
}

function serverUnixSeconds(nowMs = Date.now()) {
  return Math.floor(nowMs / 1000);
}

function isFreshUnixSeconds(tst, nowMs = Date.now()) {
  const seconds = normalizeUnixSeconds(tst);
  if (seconds == null) return false;
  const ageSec = nowMs / 1000 - seconds;
  return ageSec >= -NOTIFY_FUTURE_SKEW_SEC && ageSec <= NOTIFY_MAX_AGE_SEC;
}

function storedUnixSeconds(originalTst, nowMs = Date.now()) {
  return normalizeUnixSeconds(originalTst) ?? serverUnixSeconds(nowMs);
}

module.exports = {
  UNIX_SECONDS_MIN,
  UNIX_SECONDS_LIMIT,
  NOTIFY_MAX_AGE_SEC,
  NOTIFY_FUTURE_SKEW_SEC,
  normalizeUnixSeconds,
  serverUnixSeconds,
  isFreshUnixSeconds,
  storedUnixSeconds,
};
