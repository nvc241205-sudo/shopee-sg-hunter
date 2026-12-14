import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function toPgSql(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

function buildSchemaStatements(isPg) {
  const autoId = isPg ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  return [
    `CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      region TEXT NOT NULL,
      has_storefront INTEGER NOT NULL DEFAULT 1,
      has_affiliate INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'online',
      status_note TEXT NOT NULL DEFAULT '',
      cooldown_until BIGINT NOT NULL DEFAULT 0,
      requests_total BIGINT NOT NULL DEFAULT 0,
      items_total BIGINT NOT NULL DEFAULT 0,
      last_heartbeat BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS campaigns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      region TEXT NOT NULL,
      mode TEXT NOT NULL,
      targets_json TEXT NOT NULL,
      auto_commission INTEGER NOT NULL DEFAULT 1,
      repeat_hours DOUBLE PRECISION NOT NULL DEFAULT 0,
      webhook_rule_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      last_run_at BIGINT NOT NULL DEFAULT 0,
      next_run_at BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL DEFAULT '',
      region TEXT NOT NULL,
      job_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      assigned_worker_id TEXT NOT NULL DEFAULT '',
      leased_at BIGINT NOT NULL DEFAULT 0,
      finished_at BIGINT NOT NULL DEFAULT 0,
      retries INTEGER NOT NULL DEFAULT 0,
      max_retries INTEGER NOT NULL DEFAULT 3,
      error_text TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs (region, status, job_type, created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_jobs_campaign ON jobs (campaign_id, status)`,
    `CREATE TABLE IF NOT EXISTS products (
      region TEXT NOT NULL,
      item_id TEXT NOT NULL,
      shop_id TEXT NOT NULL DEFAULT '',
      shop_name TEXT NOT NULL DEFAULT '',
      category_id BIGINT NOT NULL DEFAULT 0,
      name TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      currency TEXT NOT NULL DEFAULT '',
      price DOUBLE PRECISION NOT NULL DEFAULT 0,
      commission_rate DOUBLE PRECISION,
      seller_commission_rate DOUBLE PRECISION,
      shopee_commission_rate DOUBLE PRECISION,
      commission_money DOUBLE PRECISION,
      commission_status TEXT NOT NULL DEFAULT 'unknown',
      commission_updated_at BIGINT NOT NULL DEFAULT 0,
      offer_link TEXT NOT NULL DEFAULT '',
      ai_caption TEXT NOT NULL DEFAULT '',
      images_count INTEGER,
      product_description TEXT NOT NULL DEFAULT '',
      images_checked_at BIGINT NOT NULL DEFAULT 0,
      in_warehouse INTEGER NOT NULL DEFAULT 0,
      warehouse_pushed_at BIGINT NOT NULL DEFAULT 0,
      exported_at BIGINT NOT NULL DEFAULT 0,
      export_count INTEGER NOT NULL DEFAULT 0,
      ai_hook TEXT NOT NULL DEFAULT '',
      sold_30d BIGINT NOT NULL DEFAULT 0,
      historical_sold BIGINT NOT NULL DEFAULT 0,
      rating_star DOUBLE PRECISION NOT NULL DEFAULT 0,
      rating_count BIGINT NOT NULL DEFAULT 0,
      liked_count BIGINT NOT NULL DEFAULT 0,
      item_ctime BIGINT NOT NULL DEFAULT 0,
      velocity_daily DOUBLE PRECISION NOT NULL DEFAULT 0,
      acceleration DOUBLE PRECISION NOT NULL DEFAULT 0,
      momentum_ratio DOUBLE PRECISION NOT NULL DEFAULT 0,
      review_density DOUBLE PRECISION NOT NULL DEFAULT 0,
      saturation_score DOUBLE PRECISION NOT NULL DEFAULT 0,
      opportunity_score DOUBLE PRECISION NOT NULL DEFAULT 0,
      commission_ev_30d DOUBLE PRECISION NOT NULL DEFAULT 0,
      snapshot_count INTEGER NOT NULL DEFAULT 0,
      source_campaign_id TEXT NOT NULL DEFAULT '',
      source_target TEXT NOT NULL DEFAULT '',
      last_worker_id TEXT NOT NULL DEFAULT '',
      first_seen_at BIGINT NOT NULL,
      last_seen_at BIGINT NOT NULL,
      PRIMARY KEY (region, item_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_products_region_score ON products (region, opportunity_score DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_products_region_cat ON products (region, category_id)`,
    `CREATE INDEX IF NOT EXISTS idx_products_comm_status ON products (region, commission_status)`,
    `CREATE INDEX IF NOT EXISTS idx_products_shop ON products (region, shop_id)`,
    `CREATE INDEX IF NOT EXISTS idx_products_comm_money ON products (region, commission_money DESC, sold_30d DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_products_sold30d ON products (region, sold_30d DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_products_recent ON products (region, last_seen_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_products_campaign ON products (region, source_campaign_id, commission_money DESC)`,
    `CREATE TABLE IF NOT EXISTS product_snapshots (
      id ${autoId},
      region TEXT NOT NULL,
      item_id TEXT NOT NULL,
      captured_at BIGINT NOT NULL,
      price DOUBLE PRECISION NOT NULL DEFAULT 0,
      sold_30d BIGINT NOT NULL DEFAULT 0,
      historical_sold BIGINT NOT NULL DEFAULT 0,
      rating_star DOUBLE PRECISION NOT NULL DEFAULT 0,
      rating_count BIGINT NOT NULL DEFAULT 0,
      liked_count BIGINT NOT NULL DEFAULT 0,
      commission_rate DOUBLE PRECISION
    )`,
    `CREATE INDEX IF NOT EXISTS idx_snapshots_item_time ON product_snapshots (region, item_id, captured_at DESC)`,
    `CREATE TABLE IF NOT EXISTS webhook_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      region TEXT NOT NULL DEFAULT 'all',
      webhook_url TEXT NOT NULL,
      secret_header TEXT NOT NULL DEFAULT '',
      min_commission_money DOUBLE PRECISION NOT NULL DEFAULT 0,
      min_commission_rate DOUBLE PRECISION NOT NULL DEFAULT 0,
      min_sold_30d BIGINT NOT NULL DEFAULT 0,
      min_velocity_daily DOUBLE PRECISION NOT NULL DEFAULT 0,
      min_opportunity_score DOUBLE PRECISION NOT NULL DEFAULT 0,
      max_saturation_score DOUBLE PRECISION NOT NULL DEFAULT 100,
      min_rating_star DOUBLE PRECISION NOT NULL DEFAULT 0,
      max_rating_count BIGINT NOT NULL DEFAULT 0,
      require_commission_ok INTEGER NOT NULL DEFAULT 1,
      dedup_hours DOUBLE PRECISION NOT NULL DEFAULT 168,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      region TEXT NOT NULL,
      item_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      http_status INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at BIGINT NOT NULL DEFAULT 0,
      response_snippet TEXT NOT NULL DEFAULT '',
      sent_at BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_deliveries_dedup ON webhook_deliveries (rule_id, region, item_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON webhook_deliveries (status, next_retry_at)`,
    `CREATE TABLE IF NOT EXISTS muse_tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      niche_brief TEXT NOT NULL,
      target_link_count INTEGER NOT NULL DEFAULT 100,
      min_price_sgd DOUBLE PRECISION NOT NULL DEFAULT 0,
      max_price_sgd DOUBLE PRECISION NOT NULL DEFAULT 0,
      min_sold_30d BIGINT NOT NULL DEFAULT 0,
      min_rating_star DOUBLE PRECISION NOT NULL DEFAULT 0,
      require_commission INTEGER NOT NULL DEFAULT 0,
      preferred_worker_id TEXT NOT NULL DEFAULT '',
      auto_webhook INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      priority INTEGER NOT NULL DEFAULT 10,
      keywords_explored_json TEXT NOT NULL DEFAULT '[]',
      shops_explored_json TEXT NOT NULL DEFAULT '[]',
      links_collected_count INTEGER NOT NULL DEFAULT 0,
      ai_summary TEXT NOT NULL DEFAULT '',
      activity_log_json TEXT NOT NULL DEFAULT '[]',
      started_at BIGINT NOT NULL DEFAULT 0,
      completed_at BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_muse_tasks_status ON muse_tasks (status, priority DESC, created_at ASC)`,
    `CREATE TABLE IF NOT EXISTS muse_task_links (
      task_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      url TEXT NOT NULL,
      discovered_via TEXT NOT NULL DEFAULT '',
      ai_kept INTEGER NOT NULL DEFAULT 1,
      ai_note TEXT NOT NULL DEFAULT '',
      captured_at BIGINT NOT NULL,
      PRIMARY KEY (task_id, item_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_muse_task_links_kept ON muse_task_links (task_id, ai_kept, captured_at DESC)`,
    `CREATE TABLE IF NOT EXISTS chrome_instances (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      proxy_server TEXT NOT NULL DEFAULT '',
      headless INTEGER NOT NULL DEFAULT 1,
      auto_start INTEGER NOT NULL DEFAULT 0,
      allow_storefront INTEGER NOT NULL DEFAULT 1,
      allow_affiliate INTEGER NOT NULL DEFAULT 1,
      start_url TEXT NOT NULL DEFAULT 'https://shopee.sg',
      notes TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS muse_accounts (
      id TEXT PRIMARY KEY,
      pool TEXT NOT NULL DEFAULT 'chatbot',
      name TEXT NOT NULL,
      muse_url TEXT NOT NULL DEFAULT 'https://www.meta.ai',
      chrome_instance_id TEXT NOT NULL,
      cookie_count INTEGER NOT NULL DEFAULT 0,
      cookies_json TEXT NOT NULL DEFAULT '[]',
      proxy_server TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ready',
      status_note TEXT NOT NULL DEFAULT '',
      last_login_at BIGINT NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at BIGINT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS image_check_results (
      idx INTEGER NOT NULL DEFAULT 0,
      url TEXT PRIMARY KEY,
      country TEXT NOT NULL DEFAULT '',
      item_id TEXT NOT NULL DEFAULT '',
      shop_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      image1 TEXT NOT NULL DEFAULT '',
      images_json TEXT NOT NULL DEFAULT '[]',
      images_count INTEGER NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT '',
      success INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      retryable INTEGER NOT NULL DEFAULT 0,
      checked_at BIGINT NOT NULL DEFAULT 0
    )`
  ];
}

class SqliteAdapter {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.db = null;
    this.kind = 'sqlite';
    this.stmtCache = new Map();
    this.txDepth = 0;
  }

  async init() {
    const { DatabaseSync } = await import('node:sqlite');
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA cache_size = -64000;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this.db.exec('PRAGMA mmap_size = 268435456;');
    for (const stmt of buildSchemaStatements(false)) {
      this.db.exec(stmt);
    }
    // Safe column migrations for existing local SQLite DBs
    const alterCols = [
      `ALTER TABLE products ADD COLUMN seller_commission_rate DOUBLE PRECISION`,
      `ALTER TABLE products ADD COLUMN shopee_commission_rate DOUBLE PRECISION`,
      `ALTER TABLE products ADD COLUMN offer_link TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE products ADD COLUMN ai_caption TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE products ADD COLUMN images_count INTEGER`,
      `ALTER TABLE products ADD COLUMN product_description TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE products ADD COLUMN images_checked_at BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE products ADD COLUMN warehouse_pushed_at BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE products ADD COLUMN exported_at BIGINT NOT NULL DEFAULT 0`,
      `ALTER TABLE products ADD COLUMN export_count INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE products ADD COLUMN ai_hook TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE muse_accounts ADD COLUMN pool TEXT NOT NULL DEFAULT 'chatbot'`,
    ];
    for (const sql of alterCols) {
      try { this.db.exec(sql); } catch (_) {}
    }
    // One-time migration: add `in_warehouse` column and mark existing historical saved items as already in warehouse (1),
    // so every newly crawled product going forward starts cleanly at `in_warehouse = 0` ("SP Đã Cào - Chưa vào kho")!
    try {
      this.db.exec(`ALTER TABLE products ADD COLUMN in_warehouse INTEGER NOT NULL DEFAULT 0`);
      this.db.exec(`UPDATE products SET in_warehouse = 1, warehouse_pushed_at = last_seen_at WHERE in_warehouse = 0`);
    } catch (_) {}
    try {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_products_warehouse ON products (region, in_warehouse, commission_money DESC)`);
    } catch (_) {}
  }

  _prepareCached(sql) {
    // Do not cache dynamic huge IN (...) queries
    if (sql.length > 1200) return this.db.prepare(sql);
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      if (this.stmtCache.size >= 160) {
        const oldestKey = this.stmtCache.keys().next().value;
        this.stmtCache.delete(oldestKey);
      }
      stmt = this.db.prepare(sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  async run(sql, params = []) {
    const stmt = this._prepareCached(sql);
    return stmt.run(...params);
  }

  async get(sql, params = []) {
    const stmt = this._prepareCached(sql);
    const row = stmt.get(...params);
    return row ? { ...row } : null;
  }

  async all(sql, params = []) {
    const stmt = this._prepareCached(sql);
    return stmt.all(...params).map((r) => ({ ...r }));
  }

  async transaction(fn) {
    const depth = this.txDepth++;
    const spName = `sp_${depth}`;
    this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${spName}`);
    try {
      const res = await fn(this);
      this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE SAVEPOINT ${spName}`);
      return res;
    } catch (err) {
      try {
        this.db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${spName}`);
      } catch (_) {}
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  async close() {
    this.stmtCache.clear();
    if (this.db) this.db.close();
  }
}

class PostgresAdapter {
  constructor(connectionString) {
    this.connectionString = connectionString;
    this.pool = null;
    this.kind = 'postgres';
  }

  async init() {
    const pgMod = await import('pg');
    const Pool = pgMod.default ? pgMod.default.Pool : pgMod.Pool;
    this.pool = new Pool({ connectionString: this.connectionString, max: 15 });
    for (const stmt of buildSchemaStatements(true)) {
      await this.pool.query(stmt);
    }
  }

  async run(sql, params = []) {
    const res = await this.pool.query(toPgSql(sql), params);
    return { changes: res.rowCount };
  }

  async get(sql, params = []) {
    const res = await this.pool.query(toPgSql(sql), params);
    return res.rows[0] || null;
  }

  async all(sql, params = []) {
    const res = await this.pool.query(toPgSql(sql), params);
    return res.rows;
  }

  async transaction(fn) {
    const client = await this.pool.connect();
    const txWrapper = {
      kind: 'postgres',
      run: async (sql, params = []) => {
        const r = await client.query(toPgSql(sql), params);
        return { changes: r.rowCount };
      },
      get: async (sql, params = []) => {
        const r = await client.query(toPgSql(sql), params);
        return r.rows[0] || null;
      },
      all: async (sql, params = []) => {
        const r = await client.query(toPgSql(sql), params);
        return r.rows;
      },
    };
    try {
      await client.query('BEGIN');
      const out = await fn(txWrapper);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  }

  async close() {
    if (this.pool) await this.pool.end();
  }
}

export async function createDatabase(opts = {}) {
  const dbUrl = opts.databaseUrl || process.env.DATABASE_URL || '';
  if (/^postgres(ql)?:\/\//i.test(dbUrl)) {
    const pg = new PostgresAdapter(dbUrl);
    await pg.init();
    return pg;
  }
  const dataDir = opts.dataDir || process.env.DATA_DIR || path.resolve(__dirname, '../../data');
  const dbFile = opts.dbFile || path.join(dataDir, 'shopee_intel.db');
  const sqlite = new SqliteAdapter(dbFile);
  await sqlite.init();
  return sqlite;
}
