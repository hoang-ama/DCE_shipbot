/**
 * Standalone OAuth v4 refresh request, adapted from DCE_shipbot server.ts.
 * Does not mutate a database or any shared process state.
 */
export async function requestOaTokenRefresh({
  appId, appSecret, refreshToken,
  endpoint = 'https://oauth.zaloapp.com/v4/oa/access_token',
  fetchImpl = fetch, timeoutMs = 10000,
}) {
  if (!appId || !appSecret || !refreshToken) {
    throw new Error('Thiếu ZBS_APP_ID, ZBS_APP_SECRET hoặc Refresh Token');
  }
  const body = new URLSearchParams({
    app_id: String(appId),
    refresh_token: String(refreshToken),
    grant_type: 'refresh_token',
  });
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      secret_key: appSecret,
    },
    body: body.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (!res.ok || !data?.access_token || !data?.refresh_token) {
    const code = data?.error ?? 'unknown';
    throw new Error(`Refresh bị từ chối hoặc thiếu token mới: HTTP ${res.status}; error=${code}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresIn: Number(data.expires_in) || 90000,
  };
}
