'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const mysql = require('mysql2/promise');

/* ═══════════════════════════════════════════════════════════
   DATABASE CONFIG
   Edit host / user / password / database to match your MySQL setup.
═══════════════════════════════════════════════════════════ */
const DB_CONFIG = {
  host:     'localhost',
  port:     3306,
  user:     'root',
  password: '1234',          // ← set your MySQL password here
  database: 'aki_gym',
  waitForConnections: true,
  connectionLimit:    10,
  queueLimit:         0,
};

let pool = null;

async function getPool() {
  if (!pool) {
    pool = mysql.createPool(DB_CONFIG);
    await initSchema();
  }
  return pool;
}

/* ═══════════════════════════════════════════════════════════
   SCHEMA BOOTSTRAP
   Creates tables if they don't already exist.
═══════════════════════════════════════════════════════════ */
async function initSchema() {
  const db = pool;
  await db.execute(`
    CREATE TABLE IF NOT EXISTS members (
      id          VARCHAR(20)  PRIMARY KEY,
      fname       VARCHAR(100) NOT NULL,
      lname       VARCHAR(100) NOT NULL,
      phone       VARCHAR(50),
      serviceId   VARCHAR(20),
      status      VARCHAR(20)  NOT NULL DEFAULT 'on-hold',
      joined      DATE,
      expiry      DATE,
      created_at  TIMESTAMP    DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS logsheet (
      id            VARCHAR(20)   PRIMARY KEY,
      memberId      VARCHAR(20),
      member        VARCHAR(200),
      serviceId     VARCHAR(20),
      productId     VARCHAR(20),
      productName   VARCHAR(200),
      isProductSale TINYINT(1)    DEFAULT 0,
      amount        DECIMAL(10,2) NOT NULL DEFAULT 0,
      downPayment   DECIMAL(10,2),
      balance       DECIMAL(10,2) DEFAULT 0,
      status        VARCHAR(20)   NOT NULL DEFAULT 'pending',
      due           DATE,
      paidDate      DATE,
      svcExpiry     DATE,
      saleId        VARCHAR(20),
      created_at    TIMESTAMP     DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS products (
      id         VARCHAR(20)   PRIMARY KEY,
      name       VARCHAR(200)  NOT NULL,
      type       VARCHAR(20)   NOT NULL DEFAULT 'merch',
      price      DECIMAL(10,2) NOT NULL,
      stock      INT,
      created_at TIMESTAMP     DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS sales (
      id            VARCHAR(20)   PRIMARY KEY,
      productId     VARCHAR(20),
      productName   VARCHAR(200),
      type          VARCHAR(20),
      price         DECIMAL(10,2),
      qty           INT,
      total         DECIMAL(10,2),
      client        VARCHAR(200),
      memberId      VARCHAR(20),
      paymentStatus VARCHAR(20),
      downPayment   DECIMAL(10,2),
      balance       DECIMAL(10,2),
      date          DATE,
      created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS counters (
      name  VARCHAR(50) PRIMARY KEY,
      value INT         NOT NULL DEFAULT 1
    )
  `);

  await db.execute(`
    INSERT IGNORE INTO counters (name, value) VALUES ('member', 1), ('invoice', 1), ('sale', 1)
  `);
}

/* ═══════════════════════════════════════════════════════════
   COUNTER HELPERS
═══════════════════════════════════════════════════════════ */
async function nextId(conn, name, prefix, padLen = 3) {
  const [[row]] = await conn.execute(
    'SELECT value FROM counters WHERE name = ? FOR UPDATE', [name]
  );
  const val = row ? row.value : 1;
  await conn.execute('UPDATE counters SET value = value + 1 WHERE name = ?', [name]);
  return prefix + String(val).padStart(padLen, '0');
}

/* ═══════════════════════════════════════════════════════════
   IPC HANDLERS — MEMBERS
═══════════════════════════════════════════════════════════ */
ipcMain.handle('db:getMembers', async () => {
  const db = await getPool();
  await db.execute(`
    UPDATE members
    SET status = 'inactive'
    WHERE status = 'active' AND expiry IS NOT NULL AND expiry < CURDATE()
  `);
  const [rows] = await db.execute('SELECT * FROM members ORDER BY created_at DESC');
  return rows.map(normalizeRow);
});

ipcMain.handle('db:addMember', async (_e, data) => {
  const db = await getPool();
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const id = await nextId(conn, 'member', 'M');
    await conn.execute(
      `INSERT INTO members (id, fname, lname, phone, serviceId, status, joined, expiry)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, data.fname, data.lname, data.phone || null, data.serviceId || null,
       data.status || 'on-hold', data.joined || null, data.expiry || null]
    );
    await conn.commit();
    const [[member]] = await conn.execute('SELECT * FROM members WHERE id = ?', [id]);
    return normalizeRow(member);
  } catch (err) {
    await conn.rollback(); throw err;
  } finally {
    conn.release();
  }
});

ipcMain.handle('db:updateMember', async (_e, id, data) => {
  const db = await getPool();
  await db.execute(
    `UPDATE members SET fname=?, lname=?, phone=?, serviceId=?, status=?, joined=?, expiry=?
     WHERE id=?`,
    [data.fname, data.lname, data.phone || null, data.serviceId || null,
     data.status, data.joined || null, data.expiry || null, id]
  );
  const [[member]] = await db.execute('SELECT * FROM members WHERE id = ?', [id]);
  return normalizeRow(member);
});

ipcMain.handle('db:deleteMember', async (_e, id) => {
  const db = await getPool();
  await db.execute('DELETE FROM members WHERE id = ?', [id]);
  return true;
});

/* ═══════════════════════════════════════════════════════════
   IPC HANDLERS — LOGSHEET
═══════════════════════════════════════════════════════════ */
ipcMain.handle('db:getInvoices', async () => {
  const db = await getPool();
  // Latest entry first
  const [rows] = await db.execute('SELECT * FROM logsheet ORDER BY created_at DESC');
  return rows.map(normalizeRow);
});

ipcMain.handle('db:addInvoice', async (_e, data) => {
  const db = await getPool();
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const id = await nextId(conn, 'invoice', 'LOG-');

    let status = 'pending', balance = 0;
    if (data.downPayment != null && data.downPayment < data.amount) {
      status  = 'installment';
      balance = data.amount - data.downPayment;
    }

    await conn.execute(
      `INSERT INTO logsheet
         (id, memberId, member, serviceId, productId, productName, isProductSale,
          amount, downPayment, balance, status, due, paidDate, svcExpiry, saleId)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        id,
        data.memberId    || null,
        data.member      || null,
        data.serviceId   || null,
        data.productId   || null,
        data.productName || null,
        data.isProductSale ? 1 : 0,
        data.amount,
        data.downPayment != null ? data.downPayment : null,
        balance,
        status,
        data.due      || null,
        data.paidDate || null,
        data.svcExpiry || null,
        data.saleId   || null,
      ]
    );
    await conn.commit();
    const [[inv]] = await conn.execute('SELECT * FROM logsheet WHERE id = ?', [id]);
    return normalizeRow(inv);
  } catch (err) {
    await conn.rollback(); throw err;
  } finally {
    conn.release();
  }
});

ipcMain.handle('db:markPaid', async (_e, id) => {
  const db = await getPool();
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[inv]] = await conn.execute('SELECT * FROM logsheet WHERE id = ?', [id]);
    if (!inv) { await conn.rollback(); return false; }

    const paidDate  = new Date().toISOString().split('T')[0];
    const svcExpiry = computeServiceExpiry(paidDate, inv.serviceId);

    await conn.execute(
      `UPDATE logsheet SET status='paid', balance=0, paidDate=?, svcExpiry=? WHERE id=?`,
      [paidDate, svcExpiry || null, id]
    );

    if (inv.isProductSale && inv.saleId) {
      await conn.execute(
        `UPDATE sales SET paymentStatus='paid', balance=0 WHERE id=?`,
        [inv.saleId]
      );
    }

    if (inv.memberId) {
      const membershipPlans = ['MEM-6M', 'MEM-1Y'];
      if (membershipPlans.includes(inv.serviceId)) {
        const expiry = computeExpiry(paidDate, inv.serviceId);
        await conn.execute(
          `UPDATE members SET status='active', joined=?, expiry=? WHERE id=?`,
          [paidDate, expiry || null, inv.memberId]
        );
      } else {
        await conn.execute(
          `UPDATE members SET status='active' WHERE id=? AND status='on-hold'`,
          [inv.memberId]
        );
      }
    }

    await conn.commit();
    return true;
  } catch (err) {
    await conn.rollback(); throw err;
  } finally {
    conn.release();
  }
});

ipcMain.handle('db:deleteInvoice', async (_e, id) => {
  const db = await getPool();
  await db.execute('DELETE FROM logsheet WHERE id = ?', [id]);
  return true;
});

/* ═══════════════════════════════════════════════════════════
   IPC HANDLERS — PRODUCTS
═══════════════════════════════════════════════════════════ */
ipcMain.handle('db:getProducts', async () => {
  const db = await getPool();
  const [rows] = await db.execute('SELECT * FROM products ORDER BY created_at DESC');
  return rows.map(normalizeRow);
});

ipcMain.handle('db:addProduct', async (_e, data) => {
  const db = await getPool();
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const id = 'PRD-' + Date.now().toString().slice(-6);
    await conn.execute(
      `INSERT INTO products (id, name, type, price, stock) VALUES (?,?,?,?,?)`,
      [id, data.name, data.type || 'merch', data.price, data.stock ?? null]
    );
    await conn.commit();
    const [[product]] = await conn.execute('SELECT * FROM products WHERE id = ?', [id]);
    return normalizeRow(product);
  } catch (err) {
    await conn.rollback(); throw err;
  } finally {
    conn.release();
  }
});

ipcMain.handle('db:updateProduct', async (_e, id, data) => {
  const db = await getPool();
  await db.execute(
    `UPDATE products SET name=?, type=?, price=?, stock=? WHERE id=?`,
    [data.name, data.type, data.price, data.stock ?? null, id]
  );
  const [[product]] = await db.execute('SELECT * FROM products WHERE id = ?', [id]);
  return normalizeRow(product);
});

ipcMain.handle('db:deleteProduct', async (_e, id) => {
  const db = await getPool();
  await db.execute('DELETE FROM products WHERE id = ?', [id]);
  return true;
});

/* ═══════════════════════════════════════════════════════════
   IPC HANDLERS — SALES
═══════════════════════════════════════════════════════════ */
ipcMain.handle('db:getSales', async () => {
  const db = await getPool();
  const [rows] = await db.execute('SELECT * FROM sales ORDER BY created_at DESC');
  return rows.map(normalizeRow);
});

ipcMain.handle('db:addSale', async (_e, data) => {
  const db = await getPool();
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const saleId = await nextId(conn, 'sale', 'SALE-');
    const logId  = await nextId(conn, 'invoice', 'LOG-');
    const today  = new Date().toISOString().split('T')[0];

    await conn.execute(
      `INSERT INTO sales
         (id, productId, productName, type, price, qty, total, client, memberId,
          paymentStatus, downPayment, balance, date)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        saleId, data.productId, data.productName, data.type,
        data.price, data.qty, data.total, data.client || 'Walk-in',
        data.memberId || null, data.paymentStatus || 'paid',
        data.downPayment, data.balance || 0, today,
      ]
    );

    const logStatus   = data.paymentStatus === 'installment' ? 'installment' : 'paid';
    const logPaidDate = data.paymentStatus !== 'installment' ? today : null;

    await conn.execute(
      `INSERT INTO logsheet
         (id, memberId, member, serviceId, productId, productName, isProductSale,
          amount, downPayment, balance, status, due, paidDate, svcExpiry, saleId)
       VALUES (?,?,?,NULL,?,?,1,?,?,?,?,?,?,NULL,?)`,
      [
        logId, data.memberId || null, data.client || 'Walk-in',
        data.productId, data.productName,
        data.total, data.downPayment, data.balance || 0,
        logStatus, today, logPaidDate, saleId,
      ]
    );

    if (data.type === 'merch') {
      await conn.execute(
        `UPDATE products SET stock = GREATEST(0, stock - ?) WHERE id = ? AND stock IS NOT NULL`,
        [data.qty, data.productId]
      );
    }

    await conn.commit();
    const [[sale]] = await conn.execute('SELECT * FROM sales WHERE id = ?', [saleId]);
    return normalizeRow(sale);
  } catch (err) {
    await conn.rollback(); throw err;
  } finally {
    conn.release();
  }
});

/* ═══════════════════════════════════════════════════════════
   IPC HANDLERS — STATS / REPORTS
═══════════════════════════════════════════════════════════ */
ipcMain.handle('db:getStats', async () => {
  const db = await getPool();
  const [[{ total }]]    = await db.execute('SELECT COUNT(*) as total FROM members');
  const [[{ active }]]   = await db.execute(`SELECT COUNT(*) as active FROM members WHERE status='active'`);
  const [[{ inactive }]] = await db.execute(`SELECT COUNT(*) as inactive FROM members WHERE status='inactive'`);
  return { total, active, inactive };
});

ipcMain.handle('db:getRevenueData', async () => {
  const db = await getPool();
  const [rows] = await db.execute(`
    SELECT DATE_FORMAT(due, '%b') as month, SUM(amount) as revenue
    FROM logsheet
    WHERE status = 'paid'
    GROUP BY MONTH(due), DATE_FORMAT(due, '%b')
    ORDER BY MONTH(due)
  `);
  return rows;
});

/* ═══════════════════════════════════════════════════════════
   DATE / EXPIRY HELPERS
═══════════════════════════════════════════════════════════ */
const MEMBERSHIP_PLANS = {
  'MEM-6M': { durationDays: 180 },
  'MEM-1Y': { durationDays: 365 },
};

const SERVICE_DURATIONS = {
  'GU-01': 1,  'GU-02': 30,
  'SC-01': 1,  'SC-02': 30,
  'BX-01': 1,  'BX-02': 30, 'BX-03': 30, 'BX-04': 30, 'BX-05': 30,
  'MT-01': 1,  'MT-02': 30, 'MT-03': 30, 'MT-04': 30, 'MT-05': 30,
  'BT-01': 30,
};

function addDays(dateStr, days) {
  if (!dateStr || days <= 1) return dateStr;
  const d = new Date(dateStr);
  d.setDate(d.getDate() + days);
  return d.toISOString().split('T')[0];
}

function computeExpiry(joinedStr, planId) {
  const plan = MEMBERSHIP_PLANS[planId];
  return plan ? addDays(joinedStr, plan.durationDays) : null;
}

function computeServiceExpiry(paidDate, serviceId) {
  if (!serviceId) return null;
  if (MEMBERSHIP_PLANS[serviceId]) return computeExpiry(paidDate, serviceId);
  const days = SERVICE_DURATIONS[serviceId];
  return days ? addDays(paidDate, days) : null;
}

/* ═══════════════════════════════════════════════════════════
   ROW NORMALISER — MySQL Date objects → ISO strings
═══════════════════════════════════════════════════════════ */
function normalizeRow(row) {
  if (!row) return row;
  const out = { ...row };
  for (const k of ['joined', 'expiry', 'due', 'paidDate', 'svcExpiry', 'date']) {
    if (out[k] instanceof Date) out[k] = out[k].toISOString().split('T')[0];
    else if (typeof out[k] === 'string' && out[k].length > 10) out[k] = out[k].slice(0, 10);
  }
  if ('isProductSale' in out) out.isProductSale = Boolean(out.isProductSale);
  for (const k of ['amount', 'downPayment', 'balance', 'price', 'total', 'qty', 'stock']) {
    if (out[k] != null) out[k] = Number(out[k]);
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════
   WINDOW
═══════════════════════════════════════════════════════════ */
function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    frame: false,
    backgroundColor: '#0d0f14',
    webPreferences: {
      preload: path.join(app.getAppPath(), 'src', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  win.loadFile(path.join(app.getAppPath(), 'src', 'renderer', 'index.html'));

  ipcMain.on('window-minimize', () => win.minimize());
  ipcMain.on('window-maximize', () => {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on('window-close', () => win.close());
}

app.whenReady().then(async () => {
  try {
    await getPool();
    console.log('✅  MySQL connected — aki_gym database ready.');
  } catch (err) {
    console.error('❌  MySQL connection failed:', err.message);
    console.error('    Check DB_CONFIG in src/main/main.js (host, user, password, database).');
  }
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
