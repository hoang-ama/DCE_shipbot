
// Internal application settings; not environment variables.
// Change these in code only when the corresponding integration is ready.
// Never commit real secrets here or share a ZIP containing them.
export type TokenMode = 'disabled' | 'access_only' | 'local_owner';

const isTokenOwner = process.env.ZALO_TOKEN_OWNER === 'true';

export const runtime = {
  host: '0.0.0.0',
  database: {
    name: 'shipbot_db',
    allowRemote: true,
  },
  zalo: {
    live: false,
    tokenMode: (isTokenOwner ? 'local_owner' : 'access_only') as TokenMode,
    refresh: isTokenOwner,
    refreshAfterHours: 18,
    refreshCheckIntervalMinutes: 30,
    // Do not refresh until the Portal/SMS Service owner has been verified.
    refreshOwnershipConfirmed: isTokenOwner,
  },
  chatbot: {
    rideModel: 'gemini-3.1-flash-lite',
    maxSessionHistory: 100,
    maxContextMessages: 30,
  },
  supplier: {
    enabled: true,
    opsPhone: '0934691766',
    opsUserId: '',
    name: 'Dichung Express',
    phone: '',
    userId: '',
  },
  asterisk: {
    znsTemplateId: '',
    webhookSecret: '',
  },
  payment: {
    bankId: 'MB',
    accountNo: '',
    accountName: '',
    webhookSecret: '',
  },
};
