export type QwenTarget = 'vps' | 'local';

export type QwenEndpoint = {
  target: QwenTarget;
  url: string;
  token: string;
};

// QWEN_LOCAL_URL is retained as the legacy VPS endpoint used by existing deployments.
const endpoints: Record<QwenTarget, QwenEndpoint> = {
  vps: {
    target: 'vps',
    url: (process.env.QWEN_VPS_URL || process.env.QWEN_LOCAL_URL || 'http://127.0.0.1:8765').replace(/\/$/u, ''),
    token: process.env.QWEN_VPS_TOKEN || process.env.QWEN_API_TOKEN || '',
  },
  local: {
    target: 'local',
    url: (process.env.QWEN_DESKTOP_URL || '').replace(/\/$/u, ''),
    token: process.env.QWEN_DESKTOP_TOKEN || '',
  },
};

let activeTarget: QwenTarget = process.env.QWEN_TARGET === 'local' ? 'local' : 'vps';
let lastStatus: Record<QwenTarget, { connected: boolean | null; checkedAt: string | null; detail: string }> = {
  vps: { connected: null, checkedAt: null, detail: 'Chưa kiểm tra' },
  local: { connected: null, checkedAt: null, detail: endpoints.local.url ? 'Chưa kiểm tra' : 'Chưa cấu hình đường kết nối riêng tới máy local' },
};

export function getQwenTarget(): QwenTarget {
  return activeTarget;
}

export function setQwenTarget(target: QwenTarget): void {
  activeTarget = target;
}

export function getQwenEndpoint(target: QwenTarget = activeTarget): QwenEndpoint {
  const endpoint = endpoints[target];
  if (!endpoint.url) throw new Error(target === 'local' ? 'QWEN_LOCAL_ENDPOINT_NOT_CONFIGURED' : 'QWEN_VPS_ENDPOINT_NOT_CONFIGURED');
  return endpoint;
}

export function getQwenTimeout(requestedMs: number): number {
  // Local inference gets the requested 90-second end-to-end window. VPS behavior stays as configured.
  return activeTarget === 'local' ? 90_000 : requestedMs;
}

export async function checkQwenEndpoint(target: QwenTarget) {
  const endpoint = endpoints[target];
  const checkedAt = new Date().toISOString();
  if (!endpoint.url) {
    lastStatus[target] = { connected: false, checkedAt, detail: 'Chưa cấu hình đường kết nối riêng tới máy local' };
    return lastStatus[target];
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4_000);
  try {
    const response = await fetch(`${endpoint.url}/health`, {
      headers: endpoint.token ? { authorization: `Bearer ${endpoint.token}` } : undefined,
      signal: controller.signal,
      cache: 'no-store',
    });
    const body = await response.json().catch(() => ({})) as { ok?: boolean; ready?: boolean; model?: string; warmup_status?: string };
    const connected = response.ok && body.ok === true;
    const detail = connected
      ? `${body.model || 'Qwen'} · ${body.warmup_status || (body.ready ? 'sẵn sàng' : 'đã kết nối')}`
      : `Health check trả HTTP ${response.status}${body.warmup_status ? ` · ${body.warmup_status}` : ''}`;
    lastStatus[target] = { connected, checkedAt, detail };
  } catch (error) {
    const detail = error instanceof Error && error.name === 'AbortError'
      ? 'Hết thời gian kiểm tra (4 giây)'
      : 'Không kết nối được endpoint';
    lastStatus[target] = { connected: false, checkedAt, detail };
  } finally {
    clearTimeout(timeout);
  }
  return lastStatus[target];
}

export async function getQwenRoutingStatus() {
  const [vps, local] = await Promise.all([checkQwenEndpoint('vps'), checkQwenEndpoint('local')]);
  return { target: activeTarget, endpoints: { vps, local } };
}

export function getCachedQwenRoutingStatus() {
  return { target: activeTarget, endpoints: lastStatus };
}
