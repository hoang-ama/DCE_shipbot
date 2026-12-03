// Model routing configuration; no additional environment variables.
export const chatbotAI = {
  enabled:true,
  fastPath:{enabled:true,maxChars:50,maxWords:8},
  // Keep the Qwen request budget identical for VPS and desktop workers.
  qwen:{timeoutMs:60_000},
  gemini:{model:'gemini-3.1-flash-lite',timeoutMs:30_000,historyMessages:7},
  conversationControl:{maxConsecutiveSpam:3,maxCustomerMessages:20},
  logRoutes:true,
};
