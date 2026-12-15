import { config } from '../config.js';
import { PortalClient } from '../leads/portal-client.js';
try {
  const outcome = await new PortalClient({ config }).checkAuth();
  console.log(`Portal lead_bot JWT hợp lệ cho lệnh table. Số Lead Portal báo cáo: ${outcome.total ?? 'N/A'}`);
} catch (e) {
  console.error(`Kiểm tra xác thực thất bại: ${e.message}`);
  process.exitCode = 1;
}
