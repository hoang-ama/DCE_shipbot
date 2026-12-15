import { config } from '../config.js';
import { probeAmi } from '../ami/tunnel-manager.js';

const result = await probeAmi({ host: config.amiHost, port: config.amiPort,
  timeoutMs: config.amiTunnelProbeTimeoutMs });
console.log(`AMI tại ${config.amiHost}:${config.amiPort}: ${result.state}`);
if (result.detail) console.log(`Chi tiết: ${result.detail}`);
if (result.state === 'ready') console.log('Có thể sử dụng đường kết nối AMI hiện có; không cần mở tunnel mới.');
if (result.state === 'free') console.log('Cổng trống: npm start sẽ mở SSH tunnel nếu AMI_TUNNEL_AUTO_START=true.');
if (result.state === 'occupied') console.log('Cổng bị chiếm hoặc tunnel hỏng: xem ss -ltnp; không restart Asterisk.');
if (result.state === 'unavailable') console.log('Kiểm tra mạng và địa chỉ AMI_HOST.');
if (!['ready', 'free'].includes(result.state)) process.exitCode = 2;
