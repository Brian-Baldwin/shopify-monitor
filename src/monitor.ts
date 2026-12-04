import 'dotenv/config';
import { DatabaseManager } from './database/manager';
import { ShopifyService } from './services/shopify';
import { NotificationService } from './services/notification';
import { ProductMonitor } from './services/monitor';
import { loadProxiesFromEnv } from './services/proxyManager';
import { loadTrustedCerts } from './services/trustedCerts';
import {
  getIntervalMinutes,
  getMsUntilNextReport,
  OFF_HOURS_MULTIPLIER,
  REPORT_SLOT_NAMES,
  REPORT_SLOTS,
} from './services/schedule';
import fs from 'fs';
import path from 'path';

let monitor: ProductMonitor;
let isShuttingDown = false;
const timers = new Set<NodeJS.Timeout>();

async function initializeServices() {
  console.log('🚀 Initializing Pokemon Restock Monitor...\n');

  // Initialize database
  const dbPath = process.env.DATABASE_PATH || './data/pokemon_monitor.db';
  const dbDir = path.dirname(dbPath);

  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const db = new DatabaseManager(dbPath);
  await db.initialize();
  console.log('✓ Database initialized');

  // Initialize Shopify service (uses the store's public products.json endpoints)
  const storeUrl = process.env.STORE_URL || 'https://hobbiesville.com';
  const proxies = loadProxiesFromEnv();
  const extraCaCerts = await loadTrustedCerts(storeUrl);
  const shopify = new ShopifyService(storeUrl, proxies, extraCaCerts);

  const connectionOk = await shopify.verifyConnection();
  if (!connectionOk) {
    console.warn('⚠ Warning: Could not verify connection to store');
  }
  console.log('✓ Shopify service initialized');

  // Initialize notification service
  const notification = new NotificationService(
    process.env.DISCORD_WEBHOOK_URL || '',
    storeUrl
  );

  const discordConfigured = !!process.env.DISCORD_WEBHOOK_URL;
  if (discordConfigured) {
    await notification.verifyConnection();
  } else {
    console.warn('⚠ Discord webhook not configured');
  }

  // Initialize monitor
  monitor = new ProductMonitor(db, shopify, notification);
  console.log('✓ Monitor service initialized\n');

  return { db, monitor };
}

async function runCheck() {
  if (isShuttingDown) return;

  try {
    const stats = await monitor.checkProducts();

    if (stats.errors.length > 0) {
      console.error('Errors during check:', stats.errors);
    }
  } catch (error) {
    console.error('Error during scheduled check:', error);
  }
}

/**
 * Runs `task` after `getDelayMs()` milliseconds, then reschedules itself.
 * The delay is recomputed each time, so time-dependent schedules (off-hours
 * intervals, Eastern Time report slots) stay correct across DST changes.
 * Errors are logged and never stop the loop.
 */
function scheduleRecurring(
  describe: (delayMs: number) => string,
  getDelayMs: () => number,
  task: () => Promise<void>
) {
  if (isShuttingDown) return;

  const delayMs = getDelayMs();
  console.log(describe(delayMs));

  const timer = setTimeout(async () => {
    timers.delete(timer);
    if (isShuttingDown) return;
    try {
      await task();
    } catch (error) {
      console.error('Error during scheduled task:', error);
    }
    scheduleRecurring(describe, getDelayMs, task);
  }, delayMs);
  timers.add(timer);
}

const toMinutes = (ms: number) => Math.round(ms / 60000);

/** Product checks: every base interval during business hours, less often outside them. */
function scheduleChecks(baseIntervalMinutes: number) {
  const baseMs = baseIntervalMinutes * 60 * 1000;
  scheduleRecurring(
    (ms) => `⏱️  Next check in ${toMinutes(ms)} minutes${ms !== baseMs ? ' (off-hours)' : ''}`,
    () => getIntervalMinutes(baseIntervalMinutes) * 60 * 1000,
    runCheck
  );
}

/** Stock reports, one recurring timer per slot in REPORT_SLOTS. */
function scheduleReports() {
  for (const slot of REPORT_SLOT_NAMES) {
    const { label, display, weekdaysOnly } = REPORT_SLOTS[slot];
    scheduleRecurring(
      (ms) => `📊 Next ${label} in ${toMinutes(ms)} minutes (${display} ET${weekdaysOnly ? ', weekdays' : ''})`,
      () => getMsUntilNextReport(slot),
      () => monitor.runStockReport(slot)
    );
  }
}

async function startMonitoring() {
  try {
    const { db, monitor: productMonitor } = await initializeServices();

    // Run initial check
    console.log('Running initial product check...\n');
    await runCheck();

    // Send a full stock report to Discord now that the DB reflects current availability
    await productMonitor.sendStartupStockReport();

    // Schedule monitoring
    const baseIntervalMinutes = parseInt(process.env.MONITOR_INTERVAL_MINUTES || '10');
    const offHoursIntervalMinutes = baseIntervalMinutes * OFF_HOURS_MULTIPLIER;

    console.log(`\n⏱️  Monitoring every ${baseIntervalMinutes} minutes (Mon-Fri 9am-9pm ET)`);
    console.log(`   and every ${offHoursIntervalMinutes} minutes outside that window\n`);

    scheduleChecks(baseIntervalMinutes);
    scheduleReports();

    console.log('✓ Monitor is running. Press Ctrl+C to stop.\n');

    // Show status
    const status = await productMonitor.getStatus();
    console.log(`📊 Current Status:`);
    console.log(`   Total Products Tracked: ${status.totalProducts}`);
    console.log(`   Restocks (last 24h): ${status.restocksLast24h}\n`);

    // Graceful shutdown
    process.on('SIGINT', async () => {
      console.log('\n\n🛑 Shutting down...');
      isShuttingDown = true;

      for (const timer of timers) clearTimeout(timer);
      timers.clear();

      try {
        await db.close();
        console.log('✓ Database closed');
        process.exit(0);
      } catch (error) {
        console.error('Error during shutdown:', error);
        process.exit(1);
      }
    });
  } catch (error) {
    console.error('Failed to start monitoring:', error);
    process.exit(1);
  }
}

startMonitoring();
