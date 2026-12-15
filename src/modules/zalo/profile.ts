import { liveZalo } from "../../config/env";
import { getPortalAccessToken } from './portal-token-provider';

export async function fetchZaloUserProfile(userId: string): Promise<{ display_name?: string; avatar?: string; phone?: string } | null> {
  if (!liveZalo) return null;
  let token: string;
  try { token = await getPortalAccessToken(); } catch { return null; }

  try {
    const res = await fetch(`https://openapi.zalo.me/v2.0/oa/getprofile?data=${encodeURIComponent(JSON.stringify({ user_id: userId }))}`, {
      headers: { access_token: token },
    });
    const json = await res.json();
    if (json?.error === 0 && json?.data) {
      return {
        display_name: json.data.display_name,
        avatar: json.data.avatar,
        phone: json.data.shared_info?.phone ? String(json.data.shared_info.phone) : undefined,
      };
    }
  } catch (_) { }
  return null;
}
