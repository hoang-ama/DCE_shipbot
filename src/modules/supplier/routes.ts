import express, { Request, Response } from 'express';
import { Router } from 'express';
import { notifyDceOps } from './service';
import { generateTrackingCode } from '../../chatbot/extraction/express';
import { supplierState } from './state';
import { databaseState } from '../../database/connection';
import { listOpsAccounts, registerOpsAccount, removeOpsAccount } from './ops-registration';
import { listSupplierAccounts, registerSupplierAccount, removeSupplierAccount } from './supplier-registration';
import { enrichAccountsWithZaloInteraction } from './zalo-interaction';

export const router = Router();

router.post('/api/ops/register', async (req: Request, res: Response) => {
  try {
    const result = await registerOpsAccount(req.body || {}, { database: databaseState, supplier: supplierState });
    return res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('[API /api/ops/register] DB save error:', err?.message || err);
    return res.status(500).json({ error: 'Không lưu được tài khoản Ops vào PostgreSQL.' });
  }
});

router.get('/api/ops/list', async (req: Request, res: Response) => {
  try {
    const forceRefresh = req.query.force === '1';
    const opsAccounts = await enrichAccountsWithZaloInteraction(await listOpsAccounts(databaseState), { forceRefresh });
    return res.json({ opsAccounts });
  } catch (err: any) {
    console.error('[API /api/ops/list] DB read error:', err?.message || err);
    return res.status(databaseState.dbPool ? 500 : 503).json({
      error: 'Không tải được danh sách DCE Ops từ PostgreSQL.',
    });
  }
});

router.post('/api/supplier/register', async (req: Request, res: Response) => {
  try {
    const result = await registerSupplierAccount(req.body || {}, { database: databaseState, supplier: supplierState });
    return res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('[API /api/supplier/register] DB save error:', err?.message || err);
    return res.status(500).json({ error: 'Không lưu được tài khoản Supplier vào PostgreSQL.' });
  }
});

router.get('/api/supplier/list', async (req: Request, res: Response) => {
  try {
    const forceRefresh = req.query.force === '1';
    const supplierAccounts = await enrichAccountsWithZaloInteraction(await listSupplierAccounts(databaseState), { forceRefresh });
    return res.json({ supplierAccounts });
  } catch (err: any) {
    console.error('[API /api/supplier/list] DB read error:', err?.message || err);
    return res.status(databaseState.dbPool ? 500 : 503).json({
      error: 'Không tải được danh sách Supplier từ PostgreSQL.',
    });
  }
});

router.post('/api/orders/notify-ops', async (req: Request, res: Response) => {
  try {
    const { id, trackingCode, status, customerName, customerPhone, source, shippingInfo } = req.body || {};
    if (!shippingInfo) {
      return res.status(400).json({ error: 'shippingInfo is required' });
    }
    const result = await notifyDceOps({
      id,
      trackingCode: trackingCode || shippingInfo?.trackingCode || generateTrackingCode(),
      status: status || 'created',
      customerName: customerName || shippingInfo?.sender?.name,
      customerPhone: customerPhone || shippingInfo?.sender?.phone,
      source: source || 'web',
      shippingInfo,
    });
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ error: err?.message });
  }
});

router.get('/api/ops/status', async (_req: Request, res: Response) => {
  return res.json({
    opsPhone: supplierState.dceOpsPhone,
    opsUserId: supplierState.dceOpsUserId || null,
    isLinked: Boolean(supplierState.dceOpsUserId),
    supplierName: supplierState.defaultSupplierName,
    supplierPhone: supplierState.defaultSupplierPhone,
    supplierUserId: supplierState.defaultSupplierUserId || null,
    isSupplierLinked: Boolean(supplierState.defaultSupplierUserId),
  });
});

router.get('/api/config/routing', async (_req: Request, res: Response) => {
  return res.json({
    opsPhone: supplierState.dceOpsPhone,
    opsUserId: supplierState.dceOpsUserId || null,
    isOpsLinked: Boolean(supplierState.dceOpsUserId),
    supplierName: supplierState.defaultSupplierName,
    supplierPhone: supplierState.defaultSupplierPhone,
    supplierUserId: supplierState.defaultSupplierUserId || null,
    isSupplierLinked: Boolean(supplierState.defaultSupplierUserId),
  });
});

router.post('/api/config/routing', async (req: Request, res: Response) => {
  const { opsPhone, supplierName, supplierPhone } = req.body || {};

  if (typeof opsPhone === 'string') {
    const nextPhone = opsPhone.trim();
    if (nextPhone && !/^(?:0\d{9}|\+?84\d{9,10})$/.test(nextPhone.replace(/[\s.-]/g, ''))) {
      return res.status(400).json({ error: 'Số Ops không đúng định dạng. Hãy nhập số điện thoại Việt Nam.' });
    }
    // The legacy phone is display/routing metadata; changing it must not remove
    // the PostgreSQL-backed Ops UID or change the compatibility recipient.
    supplierState.dceOpsPhone = nextPhone;
  }
  if (typeof supplierName === 'string') {
    supplierState.defaultSupplierName = supplierName.trim();
  }
  if (typeof supplierPhone === 'string') {
    const nextPhone = supplierPhone.trim();
    if (nextPhone && !/^(?:0\d{9}|\+?84\d{9,10})$/.test(nextPhone.replace(/[\s.-]/g, ''))) {
      return res.status(400).json({ error: 'Số Supplier không đúng định dạng. Hãy nhập số điện thoại Việt Nam.' });
    }
    supplierState.defaultSupplierPhone = nextPhone;
  }

  if (databaseState.dbPool) {
    try {
      const pairs: Array<[string, string]> = [
        ['dce_ops_phone', supplierState.dceOpsPhone],
        ['default_supplier_name', supplierState.defaultSupplierName],
        ['default_supplier_phone', supplierState.defaultSupplierPhone],
      ];
      for (const [key, value] of pairs) {
        await databaseState.dbPool.query(
          `INSERT INTO bot_settings (key, value, updated_at) VALUES ($1, $2, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW();`,
          [key, value],
        );
      }
    } catch (error: any) {
      console.error('[API /api/config/routing] DB save error:', error?.message);
    }
  }

  return res.json({
    success: true,
    opsPhone: supplierState.dceOpsPhone,
    opsUserId: supplierState.dceOpsUserId || null,
    isOpsLinked: Boolean(supplierState.dceOpsUserId),
    supplierName: supplierState.defaultSupplierName,
    supplierPhone: supplierState.defaultSupplierPhone,
    supplierUserId: supplierState.defaultSupplierUserId || null,
    isSupplierLinked: Boolean(supplierState.defaultSupplierUserId),
    message: 'Đã lưu cấu hình Điều phối Ops & Nhà cung cấp mặc định thành công!',
  });
});

router.post('/api/config/routing/remove-role', async (req: Request, res: Response) => {
  const role = req.body?.role;
  if (role !== 'ops' && role !== 'supplier') {
    return res.status(400).json({ error: 'Vai trò cần xóa không hợp lệ.' });
  }

  if (role === 'ops') {
    try {
      const result = await removeOpsAccount(req.body?.userId, {
        database: databaseState,
        supplier: supplierState,
      });
      return res.status(result.status).json(result.body);
    } catch (err: any) {
      console.error('[API /api/config/routing/remove-role] Ops DB delete error:', err?.message || err);
      return res.status(500).json({ error: 'Không xóa được UID Ops khỏi PostgreSQL.' });
    }
  }

  try {
    const result = await removeSupplierAccount(req.body?.userId, {
      database: databaseState,
      supplier: supplierState,
    });
    return res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('[API /api/config/routing/remove-role] Supplier DB delete error:', err?.message || err);
    return res.status(500).json({ error: 'Không xóa được UID Supplier khỏi PostgreSQL.' });
  }
});

router.post('/api/ops/bind', async (req: Request, res: Response) => {
  try {
    const result = await registerOpsAccount(req.body || {}, {
      database: databaseState,
      supplier: supplierState,
    });
    return res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('[API /api/ops/bind] DB save error:', err?.message || err);
    return res.status(500).json({ error: 'Không đăng ký được UID Ops vào PostgreSQL.' });
  }
});
