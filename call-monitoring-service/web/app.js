function apiFetch(url, options = {}) {
  const destination = new URL(url, window.location.origin);
  if (destination.origin !== window.location.origin) throw new Error('Invalid API origin');
  return fetch(destination, { ...options, credentials: 'same-origin' });
}
const $ = id => document.getElementById(id);
let tokenUpdating = false;
let zbsUpdating = false;
let zbsCheckRunning = false;
let zbsEnabled = null;
let zbsStateGeneration = 0;
let zbsHealthGeneration = 0;
let amiProcessingEnabled = null;
let amiProcessingUpdating = false;
let amiProcessingGeneration = 0;
const zbsHealthLabels = {
  ONLINE: 'Sẵn sàng',
  UNVERIFIED: 'Chưa xác minh',
  ERROR: 'Có lỗi',
  CHECKING: 'Đang kiểm tra',
};
function renderAmiStatus(authenticated, serverOffline = false) {
  const state = serverOffline ? 'error' : authenticated === true ? 'online' : authenticated === false ? 'error' : 'unverified';
  $('ami').textContent = serverOffline ? 'Mất kết nối server' : authenticated === true ? 'Online' : authenticated === false ? 'Offline' : 'Chưa xác minh';
  $('amiStatusDot').className = `status-indicator ${state}`;
}
function renderAmiProcessing(enabled) {
  amiProcessingEnabled = typeof enabled === 'boolean' ? enabled : null;
  $('amiProcessingToggle').classList.toggle('enabled', enabled === true);
  $('amiProcessingToggle').closest('.ami-status-card')?.classList.toggle('processing-enabled', enabled === true);
  $('amiProcessingState').textContent = enabled === true ? 'Đang xử lý' : enabled === false ? 'Tạm dừng' : 'Chưa xác minh';
  const button = $('amiProcessingToggle');
  button.classList.toggle('enabled', enabled === true);
  button.setAttribute('aria-checked', String(enabled === true));
  button.disabled = amiProcessingUpdating || typeof enabled !== 'boolean';
}
function renderZbsHealth(health = {}) {
  const state = Object.hasOwn(zbsHealthLabels, health.state) ? health.state : 'UNVERIFIED';
  $('zbsHealthState').textContent = zbsHealthLabels[state];
  $('zbsHealthDot').className = `status-indicator ${state.toLowerCase()}`;
  $('zbsCheckedAt').textContent = fmt(health.lastCheckedAt);
  $('zbsNextCheckAt').textContent = fmt(health.nextCheckAt);
  $('zbsLastSuccessAt').textContent = fmt(health.lastSuccessfulDeliveryAt);
  $('zbsQuota').textContent = health.remainingQuota != null && health.dailyQuota != null
    ? `${health.remainingQuota}/${health.dailyQuota}` : '—';
  $('zbsTemplateStatus').textContent = health.templateStatus || '—';
  $('zbsGatewayCheck').textContent = health.gatewayCheck?.state === 'PASS' ? 'Kết nối thành công'
    : health.gatewayCheck?.state === 'FAIL' ? 'Có lỗi' : 'Chưa xác minh';
  const deliveryErrorIsNew = health.lastSystemErrorAt &&
    Date.parse(health.lastSystemErrorAt) >= Date.parse(health.checkStartedAt || '');
  $('zbsHealthReason').textContent = state === 'ERROR' && deliveryErrorIsNew
    ? health.lastSystemError || health.lastResult || '—' : health.lastResult || '—';
  $('zbsCheckNow').disabled = zbsCheckRunning || state === 'CHECKING';
}
function renderZbsState(enabled) {
  zbsEnabled = typeof enabled === 'boolean' ? enabled : null;
  $('mode').textContent = enabled === true ? 'LIVE' : enabled === false ? 'DRY RUN' : '—';
  const button = $('zbsToggle');
  button.classList.toggle('enabled', Boolean(enabled));
  button.setAttribute('aria-checked', String(Boolean(enabled)));
  button.disabled = zbsUpdating || typeof enabled !== 'boolean';
}
function fmt(value) {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString('vi-VN');
}
function renderPhones(rows) {
  const body = $('phones'); body.replaceChildren();
  if (!rows?.length) {
    const tr = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = 4;
    td.textContent = 'Chưa có dữ liệu snapshot.'; tr.append(td); body.append(tr); return;
  }
  rows.forEach((row, i) => {
    const tr = document.createElement('tr');
    [String(i + 1), row.phone, fmt(row.calldate), row.callId || '—'].forEach(value => {
      const td = document.createElement('td'); td.textContent = value; tr.append(td);
    });
    body.append(tr);
  });
}
async function refresh() {
  const zbsGeneration = zbsStateGeneration;
  const healthGeneration = zbsHealthGeneration;
  const amiGeneration = amiProcessingGeneration;
  try {
    const [sr, er] = await Promise.all([
      apiFetch('/call-monitoring/api/status', { cache: 'no-store' }),
      apiFetch('/call-monitoring/api/events', { cache: 'no-store' }),
    ]);
    if (!sr.ok || !er.ok) throw new Error('Không truy vấn được server local');
    const s = await sr.json();
    const evts = (await er.json()).events || [];
    renderAmiStatus(s.ami?.authenticated);
    if (amiGeneration === amiProcessingGeneration && !amiProcessingUpdating) renderAmiProcessing(s.ami?.processingEnabled);
    if (zbsGeneration === zbsStateGeneration && !zbsUpdating) renderZbsState(s.zbs?.enabled);
    $('leadMode').textContent = s.lead?.enabled ? 'LIVE' : 'DRY RUN';
    $('leadCreated').textContent = String(s.lead?.created ?? 0);
    $('leadReused').textContent = String(s.lead?.reused ?? 0);
    $('leadBlocked').textContent = String((s.lead?.blocked ?? 0) + (s.lead?.uncertain ?? 0));
    $('lastlead').textContent = s.lead?.lastResult || 'Chưa có';
    $('hotline').textContent = s.hotline;
    $('incoming').textContent = String(s.calls.totalIncoming);
    $('answered').textContent = String(s.calls.answered);
    $('missed').textContent = String(s.calls.missed);
    $('sent').textContent = String(s.zbs.sent);
    $('failed').textContent = String(s.zbs.failed);
    $('dry').textContent = `${s.zbs.dryRuns} / ${s.zbs.skippedDuplicate}`;
    $('decision').textContent = s.calls.lastDecision || 'Chưa có';
    $('lastzbs').textContent = s.zbs.lastResult || 'Chưa có';
    $('amierror').textContent = s.ami.lastError || 'Không';
    $('active').textContent = String(s.calls.currentlyActive);
    const sp = s.snapshot || {};
    $('dchubStatus').textContent = s.dchubEnabled ? (sp.lastAction || 'Đang đọc') : 'Đã tắt (DCHUB_SNAPSHOT_ENABLED=false)';
    $('dchubRecords').textContent = `${sp.fetchedRecords ?? 0}`;
    renderPhones(sp.latestPhones || []);
    const adm = s.tokenAdmin || {};
    $('adminStatus').textContent = !adm.enabled ? 'Đã tắt (TOKEN_ADMIN_ENABLED=false)' :
      adm.configured ? 'Sẵn sàng cập nhật qua SMS Service' : 'Thiếu khóa SMS Service';
    $('tokenSubmit').disabled = tokenUpdating || !adm.configured;
    $('oaId').value ||= adm.oaId || '';
    $('adminLastUpdate').textContent = adm.lastUpdatedAt ? fmt(adm.lastUpdatedAt) : 'Chưa cập nhật qua giao diện';
    const sms = s.smsGateway || {};
    $('gatewayStatus').textContent = `${sms.lastResult || 'Chưa kiểm tra'}; lần kiểm tra: ${fmt(sms.lastCheckedAt)}`;
    if (healthGeneration === zbsHealthGeneration && !zbsCheckRunning) renderZbsHealth(sms);
    const list = $('events'); list.replaceChildren();
    $('eventCount').textContent = String(evts.length);
    const visibleEvents = evts.slice(-100).reverse();
    if (!visibleEvents.length) {
      const row = document.createElement('tr');
      const cell = document.createElement('td'); cell.colSpan = 3; cell.className = 'empty-row';
      cell.textContent = 'Chưa có sự kiện trong phiên này.';
      row.append(cell); list.append(row);
    }
    for (const evt of visibleEvents) {
      const row = document.createElement('tr');
      const when = document.createElement('td'); when.textContent = fmt(evt.at);
      const typeCell = document.createElement('td');
      const type = document.createElement('span');
      const eventType = String(evt.type || 'info').toLowerCase();
      type.className = 'event-type' + (eventType === 'error' ? ' error' : /call|ami/.test(eventType) ? ' call' : /sent|success|lead/.test(eventType) ? ' success' : '');
      type.textContent = eventType.toUpperCase();
      typeCell.append(type);
      const message = document.createElement('td'); message.textContent = evt.message || '—';
      row.append(when, typeCell, message); list.append(row);
    }
  } catch (error) {
    renderAmiStatus(null, true);
    if (healthGeneration === zbsHealthGeneration && !zbsCheckRunning) {
      renderZbsHealth({ state: 'UNVERIFIED', lastResult: 'Không kết nối được Backend.' });
    }
    $('amierror').textContent = error.message;
    if (zbsGeneration === zbsStateGeneration && !zbsUpdating) renderZbsState(null);
    if (amiGeneration === amiProcessingGeneration && !amiProcessingUpdating) renderAmiProcessing(null);
  }
}
setInterval(refresh, 1500);
void refresh();

$('amiProcessingToggle').addEventListener('click', async () => {
  if (amiProcessingUpdating || typeof amiProcessingEnabled !== 'boolean') return;
  const requestedEnabled = !amiProcessingEnabled;
  amiProcessingUpdating = true;
  amiProcessingGeneration++;
  $('amiProcessingToggle').disabled = true;
  $('amiProcessingFeedback').textContent = 'Đang cập nhật…';
  try {
    const response = await apiFetch('/call-monitoring/api/ami/processing', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: requestedEnabled }),
      cache: 'no-store',
    });
    const result = await response.json();
    if (typeof result.enabled === 'boolean') renderAmiProcessing(result.enabled);
    if (!response.ok || !result.success || typeof result.enabled !== 'boolean') {
      throw new Error(result.error || `HTTP ${response.status}`);
    }
    $('amiProcessingFeedback').textContent = result.enabled
      ? 'Đã bật xử lý cuộc gọi mới.'
      : 'Đã tạm dừng xử lý. Kết nối AMI vẫn hoạt động.';
  } catch (error) {
    $('amiProcessingFeedback').textContent = `Không cập nhật được: ${error.message}`;
  } finally {
    amiProcessingUpdating = false;
    amiProcessingGeneration++;
    $('amiProcessingToggle').disabled = typeof amiProcessingEnabled !== 'boolean';
    await refresh();
  }
});

$('zbsToggle').addEventListener('click', async () => {
  if (zbsUpdating || typeof zbsEnabled !== 'boolean') return;
  const nextEnabled = !zbsEnabled;
  if (nextEnabled && !window.confirm('Bật gửi ZBS thật? Thao tác có thể phát sinh chi phí.')) return;

  zbsUpdating = true;
  zbsStateGeneration++;
  $('zbsToggle').disabled = true;
  $('zbsToggleFeedback').textContent = 'Đang cập nhật…';
  try {
    const response = await apiFetch('/call-monitoring/api/zbs/enabled', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: nextEnabled }),
      cache: 'no-store',
    });
    const result = await response.json();
    if (!response.ok) {
      const message = result.error === 'ZBS_CONFIGURATION_INVALID'
        ? 'Chưa thể bật: cấu hình gửi thật chưa hợp lệ.'
        : result.error || `HTTP ${response.status}`;
      throw new Error(message);
    }
    if (typeof result.enabled !== 'boolean') throw new Error('Phản hồi trạng thái ZBS không hợp lệ.');
    renderZbsState(result.enabled);
    $('zbsToggleFeedback').textContent = result.enabled
      ? 'Đã bật gửi ZBS thật.'
      : 'Đã tắt gửi ZBS thật.';
  } catch (error) {
    zbsEnabled = null;
    $('zbsToggleFeedback').textContent = error.message;
  } finally {
    zbsUpdating = false;
    zbsStateGeneration++;
    $('zbsToggle').disabled = true;
    await refresh();
  }
});

$('zbsCheckNow').addEventListener('click', async () => {
  if (zbsCheckRunning) return;
  const healthGeneration = ++zbsHealthGeneration;
  zbsCheckRunning = true;
  renderZbsHealth({ state: 'CHECKING', lastCheckedAt: $('zbsCheckedAt').textContent, nextCheckAt: $('zbsNextCheckAt').textContent });
  try {
    const response = await apiFetch('/call-monitoring/api/zbs/status/check', {
      method: 'POST', cache: 'no-store',
    });
    const result = await response.json();
    if (!response.ok || !result.success || !result.status) {
      throw new Error(result.error || `HTTP ${response.status}`);
    }
    if (healthGeneration === zbsHealthGeneration) renderZbsHealth(result.status);
  } catch (error) {
    if (healthGeneration === zbsHealthGeneration) {
      $('zbsHealthState').textContent = 'Không kiểm tra được';
      $('zbsHealthDot').className = 'status-indicator error';
      $('zbsHealthReason').textContent = error.message;
    }
  } finally {
    zbsCheckRunning = false;
    zbsHealthGeneration++;
    $('zbsCheckNow').disabled = false;
    await refresh();
  }
});

// Browser never persists OAuth secrets; clear the fields after every attempt.
$('tokenForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (tokenUpdating) return;
  tokenUpdating = true;
  const btn = $('tokenSubmit');
  const feedback = $('tokenFeedback');
  btn.disabled = true;
  feedback.textContent = 'Đang lưu token cho Test Bot và đồng bộ sang Portal…';
  const payload = {
    oa_id: $('oaId').value.trim(),
    oa_name: $('oaName').value.trim(),
    access_token: $('accessToken').value.trim(),
    refresh_token: $('refreshToken').value.trim(),
    confirmReplace: $('tokenConfirm').checked,
  };
  try {
    const response = await apiFetch('/call-monitoring/api/admin/zalo/token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), cache: 'no-store', credentials: 'same-origin',
    });
    const result = await response.json();
    feedback.textContent = response.ok && result.ok
      ? 'Đã lưu token cho Test Bot và đồng bộ sang Portal.'
      : result.message || result.error || 'Token chưa được đồng bộ hoàn toàn; hãy kiểm tra trạng thái trước khi thao tác lại.';
  } catch {
    feedback.textContent = 'Không xác nhận được kết quả cập nhật. Kiểm tra phía SMS Service trước khi thử lại.';
  } finally {
    $('accessToken').value = '';
    $('refreshToken').value = '';
    $('tokenConfirm').checked = false;
    tokenUpdating = false;
    btn.disabled = false;
  }
});

const pageDetails = {
  overview: ['Tổng quan', 'Theo dõi Asterisk AMI, lead và trạng thái gửi ZBS.'],
  logs: ['Nhật ký cuộc gọi', 'Theo dõi các sự kiện mới nhất trong phiên hiện tại.'],
  tokens: ['Quản trị Zalo OA', 'Cập nhật một lần cho Test Bot và Portal.'],
  snapshot: ['DC Hub snapshot', 'Xem dữ liệu snapshot tùy chọn, độc lập với luồng gửi ZBS.'],
};
function selectView(target) {
  if (!pageDetails[target]) target = 'overview';
  document.querySelectorAll('[data-view-target]').forEach(item => {
    const selected = item.dataset.viewTarget === target;
    item.classList.toggle('active', selected);
    if (selected) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  document.querySelectorAll('[data-view-page]').forEach(page => {
    const selected = page.dataset.viewPage === target;
    page.classList.toggle('active', selected);
    page.hidden = !selected;
  });
  const detail = pageDetails[target];
  $('pageTitle').textContent = detail[0];
  $('pageDescription').textContent = detail[1];
}

document.querySelectorAll('[data-view-target]').forEach(button => {
  button.addEventListener('click', () => {
    window.location.hash = button.dataset.viewTarget;
  });
});
function selectViewFromHash() {
  selectView(window.location.hash.slice(1) || 'overview');
}
window.addEventListener('hashchange', selectViewFromHash);
selectViewFromHash();
