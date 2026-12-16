-- Crowdcheck schema (Cloudflare D1 / SQLite)
CREATE TABLE IF NOT EXISTS users (
  uid TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  helpful_points INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS apps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_uid TEXT NOT NULL REFERENCES users(uid),
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  tagline TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  test_focus TEXT NOT NULL DEFAULT '',
  featured_until INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS apps_owner ON apps(owner_uid);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id INTEGER NOT NULL REFERENCES apps(id),
  author_uid TEXT NOT NULL REFERENCES users(uid),
  kind TEXT NOT NULL CHECK (kind IN ('bug','idea','praise')),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  rating INTEGER CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
  device TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','confirmed','fixed','wontfix')),
  helpful INTEGER NOT NULL DEFAULT 0,
  dev_reply TEXT NOT NULL DEFAULT '',
  upvotes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reports_app ON reports(app_id, created_at);
CREATE INDEX IF NOT EXISTS reports_author ON reports(author_uid);

CREATE TABLE IF NOT EXISTS votes (
  report_id INTEGER NOT NULL REFERENCES reports(id),
  uid TEXT NOT NULL REFERENCES users(uid),
  PRIMARY KEY (report_id, uid)
);

CREATE TABLE IF NOT EXISTS payments (
  payment_id TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  purpose TEXT NOT NULL,
  app_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved','completed','cancelled')),
  txid TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
