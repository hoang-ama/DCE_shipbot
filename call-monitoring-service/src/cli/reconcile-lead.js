import { LeadLedger } from '../state/lead-ledger.js';
import { resolve } from 'node:path';
const ledger = new LeadLedger(resolve(process.env.LEAD_LEDGER_FILE || 'data/lead-ledger.jsonl'));
const [action, phone, value, id] = process.argv.slice(2);
if (!action || !phone) {
  console.error('Cách dùng:\n  node src/cli/reconcile-lead.js inspect <phone>\n  node src/cli/reconcile-lead.js created <phone> <CODE> [LEAD_ID]\n  node src/cli/reconcile-lead.js not-created <phone> --confirmed-on-portal');
  process.exitCode = 2;
} else if (action === 'inspect') {
  console.log(JSON.stringify(ledger.entry(phone), null, 2));
} else if (action === 'created' && value) {
  ledger.reconcileCreated(phone, value, id || '');
  console.log('Đã ghi Lead vào ledger; chỉ dùng sau khi đối soát Portal.');
} else if (action === 'not-created' && value === '--confirmed-on-portal') {
  ledger.reconcileRejected(phone);
  console.log('Đã giải tỏa số; đảm bảo đã xác minh không có Lead trên Portal.');
} else {
  console.error('Tham số không hợp lệ.'); process.exitCode = 2;
}
