import sqlite3 from 'sqlite3';
import { Database } from 'sqlite3';
import { getSlotTime, ReportSlot } from '../services/schedule';

export interface Product {
  id: string;
  shopify_id: string;
  title: string;
  handle: string;
  price: number;
  is_available: boolean;
  inventory_quantity: number;
  image_url: string | null;
  last_checked: string;
  was_available: boolean;
  restocked_at: string | null;
  variants_json: string;
}

export interface RestockEvent {
  id: string;
  product_id: string;
  product_title: string;
  occurred_at: string;
  notified: boolean;
}

export interface StockSnapshotItem {
  shopify_id: string;
  title: string;
  handle: string;
  inventory_quantity: number;
}

export class DatabaseManager {
  private db: Database;

  constructor(dbPath: string = './data/pokemon_monitor.db') {
    this.db = new sqlite3.Database(dbPath);
    this.db.configure('busyTimeout', 10000);
  }

  // Promise wrappers around the sqlite3 callback API

  private run(sql: string, params: unknown[] = []): Promise<void> {
    return new Promise((resolve, reject) => {
      this.db.run(sql, params, (err: Error | null) => (err ? reject(err) : resolve()));
    });
  }

  private get<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    return new Promise((resolve, reject) => {
      this.db.get(sql, params, (err: Error | null, row: T) => (err ? reject(err) : resolve(row ?? null)));
    });
  }

  private all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err: Error | null, rows: T[]) => (err ? reject(err) : resolve(rows ?? [])));
    });
  }

  /** Adds a column for databases created before it existed; no-op if it's already there. */
  private async addColumnIfMissing(table: string, columnDef: string): Promise<void> {
    try {
      await this.run(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
    } catch (err) {
      if (!/duplicate column name/i.test((err as Error).message)) throw err;
    }
  }

  async initialize(): Promise<void> {
    await this.run(
      `CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        shopify_id TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        handle TEXT NOT NULL,
        price REAL,
        is_available BOOLEAN DEFAULT 1,
        inventory_quantity INTEGER DEFAULT 0,
        image_url TEXT,
        last_checked TEXT NOT NULL,
        was_available BOOLEAN DEFAULT 1,
        restocked_at TEXT,
        variants_json TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`
    );
    await this.addColumnIfMissing('products', 'inventory_quantity INTEGER DEFAULT 0');
    await this.addColumnIfMissing('products', 'image_url TEXT');

    await this.run(
      `CREATE TABLE IF NOT EXISTS restock_events (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        product_title TEXT NOT NULL,
        occurred_at TEXT DEFAULT CURRENT_TIMESTAMP,
        notified BOOLEAN DEFAULT 0,
        FOREIGN KEY (product_id) REFERENCES products(id)
      )`
    );

    await this.run(
      `CREATE TABLE IF NOT EXISTS monitoring_logs (
        id TEXT PRIMARY KEY,
        check_time TEXT DEFAULT CURRENT_TIMESTAMP,
        products_checked INTEGER,
        restocks_detected INTEGER,
        errors_count INTEGER,
        error_messages TEXT
      )`
    );

    // Stock snapshots, one row per product per report slot
    await this.run(
      `CREATE TABLE IF NOT EXISTS stock_snapshots (
        id TEXT PRIMARY KEY,
        snapshot_date TEXT NOT NULL,
        shopify_id TEXT NOT NULL,
        title TEXT NOT NULL,
        handle TEXT NOT NULL,
        inventory_quantity INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`
    );
    await this.run(`CREATE INDEX IF NOT EXISTS idx_stock_snapshots_date ON stock_snapshots(snapshot_date)`);
    await this.addColumnIfMissing('stock_snapshots', `snapshot_slot TEXT NOT NULL DEFAULT 'midnight'`);
    await this.addColumnIfMissing('stock_snapshots', `snapshot_datetime TEXT NOT NULL DEFAULT ''`);
    await this.run(
      `CREATE INDEX IF NOT EXISTS idx_stock_snapshots_datetime ON stock_snapshots(snapshot_datetime)`
    );
  }

  // Products

  async upsertProduct(product: Omit<Product, 'created_at' | 'updated_at'>): Promise<void> {
    await this.run(
      `INSERT INTO products (id, shopify_id, title, handle, price, is_available, inventory_quantity, image_url, last_checked, was_available, restocked_at, variants_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(shopify_id) DO UPDATE SET
         title=excluded.title,
         handle=excluded.handle,
         price=excluded.price,
         is_available=excluded.is_available,
         inventory_quantity=excluded.inventory_quantity,
         image_url=excluded.image_url,
         was_available=products.is_available,
         last_checked=excluded.last_checked,
         restocked_at=excluded.restocked_at,
         variants_json=excluded.variants_json,
         updated_at=CURRENT_TIMESTAMP`,
      [
        product.id,
        product.shopify_id,
        product.title,
        product.handle,
        product.price,
        product.is_available ? 1 : 0,
        product.inventory_quantity,
        product.image_url,
        product.last_checked,
        product.was_available ? 1 : 0,
        product.restocked_at,
        product.variants_json,
      ]
    );
  }

  getProduct(shopifyId: string): Promise<Product | null> {
    return this.get<Product>('SELECT * FROM products WHERE shopify_id = ?', [shopifyId]);
  }

  getAllProducts(): Promise<Product[]> {
    return this.all<Product>('SELECT * FROM products ORDER BY updated_at DESC');
  }

  getInStockProducts(): Promise<Product[]> {
    return this.all<Product>('SELECT * FROM products WHERE is_available = 1 ORDER BY title ASC');
  }

  // Stock snapshots (for stock comparison reports)

  async saveStockSnapshot(date: string, slot: ReportSlot, products: Product[]): Promise<void> {
    const datetime = `${date} ${getSlotTime(slot)}`;
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO stock_snapshots
         (id, snapshot_date, snapshot_slot, snapshot_datetime, shopify_id, title, handle, inventory_quantity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const product of products) {
      stmt.run(
        `${date}_${slot}_${product.shopify_id}`,
        date,
        slot,
        datetime,
        product.shopify_id,
        product.title,
        product.handle,
        product.inventory_quantity
      );
    }

    await new Promise<void>((resolve, reject) =>
      stmt.finalize((err: Error | null) => (err ? reject(err) : resolve()))
    );
  }

  /** Returns the most recent snapshot taken strictly before `beforeDatetime` ('YYYY-MM-DD HH:MM'). */
  getMostRecentSnapshotBefore(
    beforeDatetime: string
  ): Promise<{ snapshot_date: string; snapshot_slot: string } | null> {
    return this.get(
      `SELECT snapshot_date, snapshot_slot FROM stock_snapshots
       WHERE snapshot_datetime != '' AND snapshot_datetime < ?
       ORDER BY snapshot_datetime DESC LIMIT 1`,
      [beforeDatetime]
    );
  }

  getSnapshotBySlot(date: string, slot: string): Promise<StockSnapshotItem[]> {
    return this.all<StockSnapshotItem>(
      `SELECT shopify_id, title, handle, inventory_quantity FROM stock_snapshots
       WHERE snapshot_date = ? AND snapshot_slot = ?`,
      [date, slot]
    );
  }

  // Restock events

  addRestockEvent(event: Omit<RestockEvent, 'occurred_at'>): Promise<void> {
    return this.run(
      'INSERT INTO restock_events (id, product_id, product_title, notified) VALUES (?, ?, ?, ?)',
      [event.id, event.product_id, event.product_title, event.notified ? 1 : 0]
    );
  }

  markEventAsNotified(eventId: string): Promise<void> {
    return this.run('UPDATE restock_events SET notified = 1 WHERE id = ?', [eventId]);
  }

  getRecentRestockEvents(limit: number = 50): Promise<RestockEvent[]> {
    return this.all<RestockEvent>('SELECT * FROM restock_events ORDER BY occurred_at DESC LIMIT ?', [limit]);
  }

  /** Number of restock events recorded in the last `hours` hours. */
  async countRestockEventsSince(hours: number): Promise<number> {
    const row = await this.get<{ count: number }>(
      `SELECT COUNT(*) AS count FROM restock_events WHERE occurred_at >= datetime('now', ?)`,
      [`-${hours} hours`]
    );
    return row?.count ?? 0;
  }

  // Monitoring logs

  addMonitoringLog(
    productsChecked: number,
    restocksDetected: number,
    errorsCount: number,
    errorMessages: string = ''
  ): Promise<void> {
    return this.run(
      'INSERT INTO monitoring_logs (id, products_checked, restocks_detected, errors_count, error_messages) VALUES (?, ?, ?, ?, ?)',
      [`log_${Date.now()}`, productsChecked, restocksDetected, errorsCount, errorMessages]
    );
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.db.close((err: Error | null) => (err ? reject(err) : resolve()));
    });
  }
}
