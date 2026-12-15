import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { AmiFramer } from './protocol.js';

/**
 * AMI client for observing calls. Only Login and Ping are sent; no PBX call
 * control commands. A live TCP socket alone is NOT proof that AMI still works:
 * the ActionID-matched Ping/Pong watchdog verifies that Asterisk answers.
 */
export class AmiClient {
  constructor({ config, onEvent, emit = () => {}, onDisconnect = () => {},
    connectImpl = net.createConnection }) {
    Object.assign(this, { config, onEvent, emit, onDisconnect, connectImpl });
    this.socket = null;
    this.timer = null; // reconnect timer
    this.connectTimer = null;
    this.authTimer = null;
    this.pingInterval = null;
    this.pingTimer = null;
    this.pendingPing = null;
    this.started = false;
    this.closed = true;
    this.authenticated = false;
    this.failureStreak = 0;
    this.instanceId = randomUUID();
    this.attempt = 0;
    this.status = {
      connected: false, authenticated: false, reconnects: 0,
      lastError: null, lastConnectedAt: null, lastDisconnectedAt: null,
      lastEventAt: null, lastPacketAt: null, lastPingAt: null,
      lastPongAt: null, lastPingRttMs: null, pingTimeouts: 0,
      connectAttempts: 0, lastDisconnectReason: null,
    };
  }

  get connectTimeoutMs() { return this.config.amiConnectTimeoutMs ?? 10_000; }
  get authTimeoutMs() { return this.config.amiAuthTimeoutMs ?? 10_000; }
  get pingIntervalMs() { return this.config.amiPingIntervalMs ?? 15_000; }
  get pingTimeoutMs() { return this.config.amiPingTimeoutMs ?? 10_000; }

  start() {
    if (this.started) return;
    if (!this.config.amiEnabled) {
      this.emit('system', 'AMI_ENABLED=false: không theo dõi cuộc gọi.');
      return;
    }
    if (!this.config.amiUser || !this.config.amiSecret) {
      this.status.lastError = 'Thiếu AMI_USER hoặc AMI_SECRET trong .env';
      this.emit('error', this.status.lastError);
      return;
    }
    this.started = true;
    this.closed = false;
    this.connect();
  }

  clearSessionTimers() {
    clearTimeout(this.connectTimer);
    clearTimeout(this.authTimer);
    clearTimeout(this.pingTimer);
    clearInterval(this.pingInterval);
    this.connectTimer = null;
    this.authTimer = null;
    this.pingTimer = null;
    this.pingInterval = null;
    this.pendingPing = null;
  }

  failSocket(socket, reason) {
    if (this.socket !== socket || socket.destroyed) return;
    this.status.lastError = reason;
    this.status.lastDisconnectReason = reason;
    this.emit('warning', `AMI: ${reason}; ngắt socket để reconnect.`);
    socket.destroy();
  }

  scheduleReconnect() {
    if (this.closed || !this.started || this.timer) return;
    this.failureStreak++;
    this.status.reconnects++;
    const base = this.config.amiReconnectMs ?? 3_000;
    const delay = Math.min(30_000, base * (2 ** Math.min(this.failureStreak - 1, 5)));
    this.emit('system', `AMI sẽ reconnect sau ${delay}ms (lần ${this.status.reconnects}).`);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
    this.timer.unref?.();
  }

  sendAction(socket, action, fields = {}) {
    if (this.socket !== socket || socket.destroyed) return false;
    const lines = [`Action: ${action}`];
    for (const [key, value] of Object.entries(fields)) {
      // Keys and values are generated internally (except Login credentials,
      // which are never logged). Reject CR/LF header injection.
      const v = String(value);
      if (/[\r\n]/.test(key) || /[\r\n]/.test(v)) throw new Error('AMI header không hợp lệ');
      lines.push(`${key}: ${v}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`, 'utf8');
    return true;
  }

  connect() {
    if (this.closed || this.socket || this.timer) return;
    const { amiHost: host, amiPort: port, amiUser, amiSecret } = this.config;
    this.emit('system', `Đang kết nối AMI ${host}:${port}...`);
    this.status.connectAttempts++;
    let socket;
    try {
      socket = this.connectImpl({ host, port });
    } catch (error) {
      this.status.lastError = `SOCKET: ${error.message}`;
      this.emit('error', `Không mở được socket AMI: ${error.message}`);
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    this.authenticated = false;
    this.status.connected = false;
    this.status.authenticated = false;
    const loginId = `${this.instanceId}:login:${++this.attempt}`;
    const framer = new AmiFramer(message => {
      if (this.socket !== socket) return;
      this.status.lastPacketAt = new Date().toISOString();

      if (message.Response) {
        const actionId = message.ActionID || message.ActionId || '';
        const response = String(message.Response).toLowerCase();
        const loginResponse = actionId === loginId ||
          (!actionId && !this.authenticated && /authentication (accepted|failed)/i.test(message.Message || ''));
        if (loginResponse) {
          if (response === 'success' && /authentication accepted/i.test(message.Message || '')) {
            clearTimeout(this.authTimer);
            this.authTimer = null;
            this.authenticated = true;
            this.status.connected = true;
            this.status.authenticated = true;
            this.status.lastConnectedAt = new Date().toISOString();
            this.status.lastError = null;
            this.status.lastDisconnectReason = null;
            this.failureStreak = 0;
            this.emit('system', 'AMI authenticated; đang theo dõi cuộc gọi.');
            this.startHeartbeat(socket);
          } else {
            this.failSocket(socket, `Đăng nhập AMI thất bại: ${message.Message || response}`);
          }
          return;
        }
        if (this.pendingPing && actionId === this.pendingPing.actionId) {
          const pending = this.pendingPing;
          if (response === 'success' && String(message.Ping || '').toLowerCase() === 'pong') {
            clearTimeout(this.pingTimer);
            this.pingTimer = null;
            this.pendingPing = null;
            this.status.lastPongAt = new Date().toISOString();
            this.status.lastPingRttMs = Date.now() - pending.sentAt;
          } else {
            this.failSocket(socket, `AMI Ping bị từ chối: ${message.Message || response}`);
          }
          return;
        }
        if (response === 'error') this.emit('warning', `AMI response lỗi: ${message.Message || 'unknown'}`);
        return;
      }

      if (this.authenticated && message.Event) {
        this.status.lastEventAt = new Date().toISOString();
        try { this.onEvent(message); }
        catch (error) { this.emit('error', `Xử lý AMI event ${message.Event} lỗi: ${error.message}`); }
      }
    });

    socket.setKeepAlive?.(true, 30_000);
    socket.setNoDelay?.(true);
    this.connectTimer = setTimeout(() => this.failSocket(socket, 'TCP connect timeout'), this.connectTimeoutMs);
    this.connectTimer.unref?.();

    socket.on('connect', () => {
      if (this.socket !== socket) return;
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.authTimer = setTimeout(() => this.failSocket(socket, 'AMI authentication timeout'), this.authTimeoutMs);
      this.authTimer.unref?.();
      try {
        this.sendAction(socket, 'Login', {
          ActionID: loginId, Username: amiUser, Secret: amiSecret, Events: 'on',
        });
      } catch (error) { this.failSocket(socket, `AMI Login: ${error.message}`); }
    });
    socket.on('data', chunk => {
      if (this.socket !== socket) return;
      try { framer.push(chunk); }
      catch (error) { this.failSocket(socket, `AMI protocol: ${error.message}`); }
    });
    socket.on('error', error => {
      if (this.socket !== socket) return;
      this.status.lastError = `${error.code || 'SOCKET'}: ${error.message}`;
      this.status.lastDisconnectReason = this.status.lastError;
      this.emit('error', `Kết nối AMI lỗi: ${this.status.lastError}`);
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.clearSessionTimers();
      this.socket = null;
      const wasAuthenticated = this.authenticated;
      this.authenticated = false;
      this.status.authenticated = false;
      this.status.connected = false;
      this.status.lastDisconnectedAt = new Date().toISOString();
      this.status.lastDisconnectReason ||= 'TCP closed';
      if (wasAuthenticated) this.emit('warning', 'AMI mất kết nối; cuộc gọi chưa hoàn tất sẽ là UNKNOWN.');
      try { this.onDisconnect(); }
      catch (error) { this.emit('error', `AMI onDisconnect lỗi: ${error.message}`); }
      this.scheduleReconnect();
    });
  }

  startHeartbeat(socket) {
    const ping = () => {
      if (this.socket !== socket || !this.authenticated || this.pendingPing) return;
      const actionId = `${this.instanceId}:ping:${++this.attempt}`;
      this.pendingPing = { actionId, sentAt: Date.now() };
      this.status.lastPingAt = new Date().toISOString();
      this.pingTimer = setTimeout(() => {
        if (this.socket === socket && this.pendingPing?.actionId === actionId) {
          this.status.pingTimeouts++;
          this.failSocket(socket, `AMI Ping timeout (${this.pingTimeoutMs}ms)`);
        }
      }, this.pingTimeoutMs);
      this.pingTimer.unref?.();
      try { this.sendAction(socket, 'Ping', { ActionID: actionId }); }
      catch (error) { this.failSocket(socket, `AMI Ping: ${error.message}`); }
    };
    // First probe immediately so a connection can be verified without calls.
    ping();
    this.pingInterval = setInterval(ping, this.pingIntervalMs);
    this.pingInterval.unref?.();
  }

  stop() {
    this.closed = true;
    this.started = false;
    clearTimeout(this.timer);
    this.timer = null;
    this.clearSessionTimers();
    this.socket?.destroy();
  }
}
