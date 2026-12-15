import net from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * A non-destructive AMI port probe: opening a short TCP connection never logs in
 * and does not take over another client's AMI socket. Asterisk sends a greeting
 * immediately on a newly established AMI connection.
 *
 * ready: local port actually reaches an AMI server.
 * free:  nothing is listening on the local port.
 * occupied: something is listening but it is not a usable AMI endpoint.
 */
export function probeAmi({ host = '127.0.0.1', port = 5041, timeoutMs = 1500 } = {}) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    let done = false;
    let banner = '';
    const finish = (state, detail = null) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ state, detail });
    };
    socket.setTimeout(timeoutMs);
    socket.on('data', chunk => {
      banner += chunk.toString('utf8');
      if (banner.startsWith('Asterisk Call Manager/')) return finish('ready');
      if (banner.length > 512 || /\r?\n/.test(banner)) return finish('occupied', 'Port trả về dữ liệu không phải AMI banner');
    });
    socket.on('timeout', () => finish('occupied', 'Port mở nhưng không trả về AMI banner'));
    socket.on('end', () => finish('occupied', 'Kết nối bị đóng trước AMI banner'));
    socket.on('error', error => {
      if (error.code === 'ECONNREFUSED') finish('free');
      else finish('unavailable', `${error.code || 'TCP'}: ${error.message}`);
    });
    socket.on('close', () => { if (!done) finish('occupied', 'Kết nối đóng trước AMI banner'); });
  });
}

/**
 * Start only a LOCAL SSH port-forward. -f makes ssh stay in the background after
 * authentication. With no key, interactive mode can prompt on /dev/tty once;
 * unattended recovery deliberately uses BatchMode=yes (no stored passwords).
 */
export function launchSshTunnel(config, { interactive = false } = {}) {
  const args = [
    '-p', String(config.amiTunnelSshPort),
    '-o', 'HostKeyAlgorithms=+ssh-rsa',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
    '-o', `BatchMode=${interactive ? 'no' : 'yes'}`,
    '-f', '-N',
    '-L', `127.0.0.1:${config.amiPort}:${config.amiTunnelRemoteHost}:${config.amiTunnelRemotePort}`,
  ];
  if (config.amiTunnelSshKey) args.push('-i', config.amiTunnelSshKey);
  args.push(`${config.amiTunnelSshUser}@${config.amiTunnelSshHost}`);

  return new Promise((resolve, reject) => {
    const child = spawn('ssh', args, {
      stdio: interactive ? 'inherit' : ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    if (!interactive) child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString('utf8')).slice(-3000);
    });
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ssh exited ${code}${stderr ? ': ' + stderr.trim() : ''}`));
    });
  });
}

/**
 * Reuses a pre-existing working tunnel. Never kills an existing process, closes
 * a foreign listener, or restarts Asterisk. If a port is already bound but dead,
 * it leaves ownership alone and reports the problem for operator inspection.
 */
export class AmiTunnelManager {
  constructor({ config, emit = () => {}, probe = probeAmi, launch = launchSshTunnel }) {
    Object.assign(this, { config, emit, probe, launch });
    this.inflight = null;
    this.retryAfter = 0;
    this.lastWarningKey = '';
    this.lastWarningAt = 0;
    this.status = {
      enabled: Boolean(config.amiEnabled && config.amiTunnelAutoStart),
      state: 'unchecked',
      checks: 0,
      launches: 0,
      lastCheckAt: null,
      lastReadyAt: null,
      lastLaunchAt: null,
      lastError: null,
    };
  }

  warnOnce(key, message) {
    const now = Date.now();
    if (key !== this.lastWarningKey || now - this.lastWarningAt >= 60000) {
      this.emit('warning', message);
      this.lastWarningKey = key;
      this.lastWarningAt = now;
    }
  }

  async ensure(options = {}) {
    if (!this.status.enabled) {
      this.status.state = 'disabled';
      return { state: 'disabled' };
    }
    if (this.inflight) return this.inflight;
    this.inflight = this._ensure(options).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  async _probe() {
    this.status.checks++;
    this.status.lastCheckAt = new Date().toISOString();
    return this.probe({
      host: this.config.amiHost,
      port: this.config.amiPort,
      timeoutMs: this.config.amiTunnelProbeTimeoutMs,
    });
  }

  async _ensure({ interactive = false } = {}) {
    const result = await this._probe();
    if (result.state === 'ready') {
      this.status.state = this.status.state === 'created' ? 'created' : 'reused';
      this.status.lastReadyAt = new Date().toISOString();
      this.status.lastError = null;
      this.retryAfter = 0;
      this.lastWarningKey = '';
      return { state: 'ready', reused: this.status.state === 'reused' };
    }
    if (result.state !== 'free') {
      this.status.state = result.state;
      this.status.lastError = result.detail || 'Không truy cập được AMI trên cổng nội bộ';
      this.warnOnce(`${result.state}:${this.status.lastError}`, `SSH tunnel: cổng ${this.config.amiPort} không sử dụng được (${this.status.lastError}). Không dừng process khác hay restart Asterisk.`);
      return result;
    }

    // One attempt only for each retry window. Interactive npm start can always retry.
    if (!interactive && Date.now() < this.retryAfter) return { state: 'waiting' };
    this.status.state = 'starting';
    this.status.launches++;
    this.status.lastLaunchAt = new Date().toISOString();
    this.emit('system', `SSH tunnel ${this.config.amiPort} chưa tồn tại; tạo forward tới AMI (không restart Asterisk).`);
    try {
      await this.launch(this.config, { interactive });
      for (let i = 0; i < 20; i++) {
        const check = await this._probe();
        if (check.state === 'ready') {
          this.status.state = 'created';
          this.status.lastReadyAt = new Date().toISOString();
          this.status.lastError = null;
          this.retryAfter = 0;
          this.lastWarningKey = '';
          this.emit('system', `SSH tunnel ${this.config.amiPort} hoạt động; sẵn sàng kết nối AMI.`);
          return { state: 'ready', created: true };
        }
        // A different process could have won the race for this local port.
        if (check.state === 'occupied') break;
        await sleep(250);
      }
      throw new Error('SSH chạy nhưng chưa nhận AMI banner; kiểm tra cổng AMI ở phía Asterisk');
    } catch (error) {
      // A simultaneous compatible tunnel launch is OK, even if our ssh exited nonzero.
      const after = await this._probe();
      if (after.state === 'ready') {
        this.status.state = 'reused';
        this.status.lastReadyAt = new Date().toISOString();
        this.status.lastError = null;
        this.retryAfter = 0;
        this.lastWarningKey = '';
        return { state: 'ready', reused: true };
      }
      this.status.state = after.state === 'occupied' ? 'occupied' : 'unavailable';
      this.status.lastError = error.message;
      this.retryAfter = Date.now() + Math.max(this.config.amiTunnelRetryMs, 30_000);
      this.warnOnce(`launch:${error.message}`, `Không mở được SSH tunnel: ${error.message}. ${interactive ? 'Kiểm tra SSH và AMI từ terminal.' : 'Tự phục hồi cần SSH key/agent không yêu cầu nhập mật khẩu.'}`);
      return { state: this.status.state, detail: error.message };
    }
  }
}
