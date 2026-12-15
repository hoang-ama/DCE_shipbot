import path from 'node:path';
import { ROOT_DIR } from '../../config/paths';
import { loadDotEnv, makeConfig } from '../../../call-monitoring-service/src/config-core.js';

export function loadCallMonitoringConfig() {
  const root = path.join(ROOT_DIR, 'call-monitoring-service');
  const env: Record<string, string> = {};
  loadDotEnv(path.join(root, '.env'), env);
  loadDotEnv(path.join(root, 'runtime', 'service.env'), env);

  // Docker tunnel endpoint is an explicit Call Monitoring override, not a merge
  // of Shipbot's environment.
  if (process.env.CALL_MONITORING_AMI_HOST) env.AMI_HOST = process.env.CALL_MONITORING_AMI_HOST;
  if (process.env.CALL_MONITORING_AMI_PORT) env.AMI_PORT = process.env.CALL_MONITORING_AMI_PORT;
  if (process.env.CALL_MONITORING_AMI_TUNNEL_AUTO_START) env.AMI_TUNNEL_AUTO_START = process.env.CALL_MONITORING_AMI_TUNNEL_AUTO_START;
  const overrides: Record<string, string> = {
    CALL_MONITORING_AMI_ENABLED: 'AMI_ENABLED',
    CALL_MONITORING_ZBS_SEND_ENABLED: 'ZBS_SEND_ENABLED',
    CALL_MONITORING_AUTO_LEAD_ENABLED: 'AUTO_LEAD_ENABLED',
    CALL_MONITORING_DCHUB_SNAPSHOT_ENABLED: 'DCHUB_SNAPSHOT_ENABLED',
    CALL_MONITORING_TOKEN_ADMIN_ENABLED: 'TOKEN_ADMIN_ENABLED',
  };
  for (const [source, target] of Object.entries(overrides)) {
    if (process.env[source] !== undefined) env[target] = process.env[source]!;
  }

  env.ZBS_TOKEN_MODE = 'sms_service';
  const integrationWarnings: string[] = [];
  if (String(env.ZBS_SEND_ENABLED).toLowerCase() === 'true' && (!env.SMS_SERVICE_CLIENT_KEY || !env.SMS_SERVICE_ZALO_OA)) {
    env.ZBS_SEND_ENABLED = 'false';
    integrationWarnings.push('ZBS live sending disabled: SMS Service credentials are incomplete.');
  }
  const absolute = (value: string | undefined, fallback: string) => path.resolve(root, value || fallback);
  env.LEAD_LEDGER_FILE = absolute(env.LEAD_LEDGER_FILE, 'data/lead-ledger.jsonl');
  env.SEND_LEDGER_FILE = absolute(env.SEND_LEDGER_FILE, 'data/send-ledger.jsonl');
  env.ZBS_TOKEN_CACHE_FILE = absolute(env.ZBS_TOKEN_CACHE_FILE, 'data/zbs-tokens.json');
  env.ZBS_ENV_FILE = absolute(env.ZBS_ENV_FILE, '.env');
  if (env.AMI_TUNNEL_SSH_KEY) env.AMI_TUNNEL_SSH_KEY = absolute(env.AMI_TUNNEL_SSH_KEY, '');
  return {
    ...makeConfig(env, { validateLiveZbs: false }),
    rootDir: root,
    logsDir: path.resolve(process.env.CALL_MONITORING_LOGS_DIR || path.join(root, 'logs')),
    integrationWarnings,
    webDir: path.join(root, 'web'),
  };
}
