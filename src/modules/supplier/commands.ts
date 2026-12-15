import { sendOpsLinkAck, sendSupplierLinkAck, sendSupplierQuoteAck, sendSupplierQuoteError } from '../zalo/messaging/notifications/supplier';
import { supplierEnabled } from '../../config/env';
import { supplierState } from './state';
import { databaseState } from '../../database/connection';
import { recordCrmInteraction } from '../customer/service';
import { logZaloEvent } from '../zalo/events';
import { applyOrderQuote, parseVietnameseMoney } from '../pricing/quotes';
import { formatVnd } from '../pricing/engine';
import { isOpsRegistrationCommand, isOpsRemovalCommand, registerOpsAccount, removeOpsAccount } from './ops-registration';
import { isSupplierRegistrationCommand, isSupplierRemovalCommand, registerSupplierAccount, removeSupplierAccount } from './supplier-registration';

export async function handleSupplierCommand(userId: string, trimmed: string): Promise<boolean> {
      const isOpsCommand = isOpsRegistrationCommand(trimmed);

      if (isOpsCommand) {
        let reply: string;
        try {
          const registration = await registerOpsAccount(
            { userId },
            { database: databaseState, supplier: supplierState },
          );
          if (registration.status !== 200) {
            throw new Error(String(registration.body.error || 'Không thể lưu UID Ops.'));
          }
          reply = `✅ ${String(registration.body.message)}\nUID Zalo: ${userId}`;
        } catch (error: any) {
          reply = '⚠️ Chưa thể đăng ký tài khoản Ops vì PostgreSQL chưa lưu được UID. Vui lòng thử lại sau.';
          console.error('[DCE Ops] Registration failed:', error?.message || error);
          await sendOpsLinkAck(userId, reply);
          return true;
        }

        await recordCrmInteraction(userId, 'bot', reply, {}, 'Xác Nhận Kích Hoạt DCE Ops').catch((error) => {
          console.warn('[DCE Ops] Could not record registration confirmation in CRM:', error?.message || error);
        });
        logZaloEvent('token_update', `Đã đăng ký Zalo UID ${userId} vào danh sách DCE Ops`);
        await sendOpsLinkAck(userId, reply);
        return true;
      }

      if (isOpsRemovalCommand(trimmed)) {
        let reply: string;
        try {
          const removal = await removeOpsAccount(userId, {
            database: databaseState,
            supplier: supplierState,
          });
          if (removal.status !== 200) {
            throw new Error(String(removal.body.error || 'Không thể gỡ UID Ops.'));
          }
          reply = removal.body.removed === true
            ? `✅ Đã gỡ vai trò DCE Ops khỏi tài khoản Zalo này. Bạn có thể nhắn #ops để đăng ký lại bất kỳ lúc nào.`
            : 'Tài khoản Zalo này chưa thuộc danh sách DCE Ops.';
          if (removal.body.removed === true) {
            logZaloEvent('token_update', `Đã gỡ Zalo UID ${userId} khỏi danh sách DCE Ops`);
          }
        } catch (error: any) {
          reply = '⚠️ Chưa thể gỡ vai trò DCE Ops vì PostgreSQL chưa xác nhận thay đổi. Vui lòng thử lại sau.';
          console.error('[DCE Ops] Removal failed:', error?.message || error);
        }

        await sendOpsLinkAck(userId, reply);
        return true;
      }

      if (isSupplierRegistrationCommand(trimmed)) {
        let reply: string;
        try {
          const registration = await registerSupplierAccount(
            { userId },
            { database: databaseState, supplier: supplierState },
          );
          if (registration.status !== 200) {
            throw new Error(String(registration.body.error || 'Không thể lưu UID Supplier.'));
          }
          reply = `✅ ${String(registration.body.message)}\nUID Zalo: ${userId}`;
          await recordCrmInteraction(
            userId,
            'bot',
            reply,
            {},
            'Xác Nhận Kích Hoạt Nhà Cung Cấp Mặc Định',
          ).catch((error) => {
            console.warn('[Supplier] Could not record registration confirmation in CRM:', error?.message || error);
          });
          logZaloEvent('token_update', `Đã đăng ký Zalo UID ${userId} vào danh sách Supplier`);
        } catch (error: any) {
          reply = '⚠️ Chưa thể đăng ký Supplier vì PostgreSQL chưa lưu được UID. Vui lòng thử lại sau.';
          console.error('[Supplier] Registration failed:', error?.message || error);
        }
        await sendSupplierLinkAck(userId, reply);
        return true;
      }

      if (isSupplierRemovalCommand(trimmed)) {
        let reply: string;
        try {
          const removal = await removeSupplierAccount(userId, {
            database: databaseState,
            supplier: supplierState,
          });
          if (removal.status !== 200) {
            throw new Error(String(removal.body.error || 'Không thể gỡ UID Supplier.'));
          }
          reply = removal.body.removed === true
            ? '✅ Đã gỡ vai trò Supplier khỏi tài khoản Zalo này. Bạn có thể nhắn #supplier để đăng ký lại.'
            : 'Tài khoản Zalo này chưa thuộc danh sách Supplier.';
          if (removal.body.removed === true) {
            logZaloEvent('token_update', `Đã gỡ Zalo UID ${userId} khỏi danh sách Supplier`);
          }
        } catch (error: any) {
          reply = '⚠️ Chưa thể gỡ Supplier vì PostgreSQL chưa xác nhận thay đổi. Vui lòng thử lại sau.';
          console.error('[Supplier] Removal failed:', error?.message || error);
        }
        await sendSupplierLinkAck(userId, reply);
        return true;
      }

      // Cú pháp phản hồi báo giá trực tiếp trên Zalo của Ops / Supplier: #baogia <MÃ_ĐƠN> <GIÁ> [ghi chú]
      const baogiaMatch = trimmed.match(/^(?:#baogia|baogia|#bg)\s+([A-Za-z0-9-]+)\s+([^\s]+)(?:\s+(.+))?$/i);
      if (baogiaMatch) {
        if (!supplierEnabled || ![supplierState.dceOpsUserId, supplierState.defaultSupplierUserId].filter(Boolean).includes(userId)) return true;
        const codePart = baogiaMatch[1];
        const pricePart = baogiaMatch[2];
        const notePart = baogiaMatch[3]?.trim();
        const parsedAmount = parseVietnameseMoney(pricePart);
        const quotedByLabel =
          userId === supplierState.defaultSupplierUserId
            ? `${supplierState.defaultSupplierName} (${supplierState.defaultSupplierPhone})`
            : userId === supplierState.dceOpsUserId
            ? `DCE Ops (${supplierState.dceOpsPhone})`
            : `Zalo (${userId.slice(-4)})`;

        const qRes = await applyOrderQuote({
          codeOrSuffix: codePart,
          inputAmountVnd: parsedAmount,
          applyMargin: true,
          quotedBy: quotedByLabel,
          quoteNote: notePart,
        });

        if (qRes.success && qRes.order) {
          const replyText = `✅ Đã ghi nhận báo giá cho đơn ${qRes.order.trackingCode}!\n- Giá gốc nhập: ${formatVnd(qRes.baseCostVnd || 0)}\n- Giá báo Khách (+30%): ${formatVnd(qRes.customerQuoteVnd || 0)}${qRes.customerNotified ? '\n📲 Đã tự động gửi báo giá tới Zalo khách hàng!' : ''}`;
          await sendSupplierQuoteAck(userId, replyText);
        } else {
          await sendSupplierQuoteError(userId, `❌ Không thể cập nhật báo giá: ${qRes.error || 'Lỗi không xác định'}\nVí dụ đúng: #baogia VN-LOG-1611-8191 450000`);
        }
        return true;
      }

  return false;
}
