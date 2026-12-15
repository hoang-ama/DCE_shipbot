# Architecture Migration Report — DCE Shipbot

Ngày rà soát: 2026-12-15  
Repository nguồn chuẩn: `test_bot` (chỉ đọc; không sửa)  
Repository đích: `DCE_shipbot_old`  
Nhánh làm việc: `feature/sync-test-bot-architecture`

## Tóm tắt

Đã đồng bộ Shipbot sang kiến trúc Express Basic, Conversation, Zalo Messaging/Webhook, Form, Ops/Supplier và Call Monitoring của Test Bot. Giữ các khác biệt production có chủ đích: container và image Shipbot, cổng 2700, PostgreSQL/volume Shipbot, direct Zalo webhook, Admin Passcode, relay opt-in và token-owner mặc định tắt. Qwen cùng các thành phần playground cũ không còn trong luồng chạy.

Không push, deploy, restart container, truy cập PostgreSQL production hoặc gọi Zalo/Gemini thật trong lượt này. Test Bot không bị chỉnh sửa. Thay đổi đang ở working tree của nhánh migration, chưa commit.

## Kiến trúc trước và sau

- Trước: server monolith và pipeline hội thoại legacy, Qwen routing, các module Conversation/Handover/Coordinator cũ và frontend playground cũ.
- Sau: server đăng ký router theo kiến trúc Test Bot; Conversation controller/state/locks/orchestrator mới điều phối Zalo thường, Zalo Test và web experiment; Express Basic quản lý state machine, extraction/validation/pricing/form; Zalo webhook xác thực chữ ký trước dispatch; messaging và shared token manager tập trung; Call Monitoring được nhúng vào HTTP server hiện tại.
- Không có tham chiếu Qwen trong runtime source, Dockerfile/Compose, package scripts hoặc workflow sau đồng bộ.

## Khác biệt production có chủ đích

- Giữ `dce-shipbot-app`, `dce-shipbot-db`, image `ghcr.io/hoang-ama/dce_shipbot`, cổng host 2700, PostgreSQL port 2732 và volume `pg_data`.
- Dùng riêng `shipbot_token_data`; không dùng volume Test Bot và không gán alias `dce-test-bot-relay`.
- Shipbot nhận webhook trực tiếp (`ZALO_WEBHOOK_RELAY_ONLY=false`). Forward sang Test Bot mặc định tắt (`ZALO_WEBHOOK_FORWARD_ENABLED=false`).
- `ZALO_TOKEN_OWNER=false` mặc định. Token refresh và thay đổi token chỉ được bật nếu xác nhận Shipbot là owner duy nhất.
- AMI, ZBS sending, auto lead, DCHub snapshot và token-admin Call Monitoring đều tắt mặc định.
- `ADMIN_PASSCODE` bắt buộc trong Compose. Nếu thiếu khi chạy production, tiến trình cảnh báo và API quản trị trả `503 ADMIN_AUTH_NOT_CONFIGURED`; API không bị mở công khai.
- CI chạy kiểm tra và build trên push; deploy chỉ chạy khi `workflow_dispatch` qua GitHub Environment `production`. Việc environment có reviewer bắt buộc phải được xác minh trong GitHub Settings.

## Bảo toàn thay đổi người dùng

Trước khi đồng bộ, các thay đổi chưa commit được cất tại:

`stash@{0}: Preserve Shipbot user changes before architecture sync`

Các chỉnh sửa chức năng liên quan như xác thực webhook trước khi relay, kiểm tra App ID, Admin Passcode và test chữ ký đã được giữ/tích hợp vào kiến trúc mới. Không đọc nội dung `.express_agent_sessions.json`. File cache này được Git theo dõi từ trước; bản thay đổi người dùng vẫn còn trong stash. `.dockerignore` loại file này khỏi Docker build context, nhưng trạng thái tracked trong Git cần xử lý riêng có kiểm soát, không tự xóa trong nhiệm vụ này.

## Cơ sở dữ liệu và phiên

- Không chạy bootstrap/migration hoặc truy cập DB. Migration source chỉ được kiểm tra tĩnh; không thấy `DROP`, `TRUNCATE` hay tạo lại database. Bổ sung bảng Ops/Supplier theo `CREATE TABLE IF NOT EXISTS`, cùng các migration additive; đây chưa phải xác nhận an toàn trên DB production đang chạy.
- Trước deploy bắt buộc kiểm tra volume thực tế bằng `docker inspect dce-shipbot-db --format '{json .Mounts}'` và xác nhận Compose project đang dùng đúng volume `pg_data`.
- Express Basic session lưu trong `Map` bộ nhớ tiến trình, không bền qua restart. Session đang hoạt động sẽ mất state khi restart; dữ liệu legacy trong `zalo_sessions` không được tự suy diễn thành Express Basic draft/quote. Đây là blocker cần chấp thuận/giải quyết trước khi chuyển production nếu phải giữ đơn đang xử lý.
- Bootstrap có backfill `human_pause_until` cho bản ghi đang `human_takeover=true`; đây là cập nhật dữ liệu có điều kiện khi ứng dụng khởi động, nhưng chưa chạy trong lượt này. Cần đánh giá DB trước khi rollout.

## Webhook, token và Call Monitoring — điều kiện trước production

1. Xác nhận tại Zalo Developers secret nào thực sự ký callback (`ZALO_OA_SECRET_KEY`, `ZALO_APP_SECRET` hoặc `ZALO_WEBHOOK_SIGNATURE_SECRET`). Unit fixture xác nhận cơ chế HMAC, nhưng không thể xác nhận cấu hình thật của OA từ source.
2. Chỉ một instance được phép refresh hoặc mutate cặp token. Kiểm tra tiến trình/token owner hiện tại; giữ `ZALO_TOKEN_OWNER=false` cho đến khi xác minh.
3. Không bật relay khi Test Bot còn nhận cùng event hoặc có thể gửi cùng khách/ghi cùng DB. Mặc định relay tắt.
4. Không bật Call Monitoring tác động thật cho tới khi xác nhận chỉ có một AMI/ZBS/DCHub owner, credentials và quyền thư mục bind-mount trên VPS.
5. Kiểm tra VPS còn dung lượng, Compose project name, DB mount, secrets `.env`, signature của OA và GitHub Environment protection. `.env` VPS không bị đọc hoặc thay đổi.
6. `.express_agent_sessions.json` đang tracked trước migration. Không đưa nó vào image nhờ `.dockerignore`; cần một thay đổi Git riêng để bỏ tracking mà vẫn giữ bản sao dữ liệu theo quy trình của chủ hệ thống.

## Cấu hình cần có trên VPS

Giá trị thật không được đưa vào `.env.example` hoặc báo cáo. Đối chiếu và cấu hình trong `.env` Shipbot hiện hữu:

- `APP_URL`, `ADMIN_PASSCODE`.
- `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT` — giữ nguyên thông tin DB production.
- `GEMINI_API_KEY`.
- `ZALO_APP_ID`, `ZALO_APP_SECRET` và secret ký webhook đã xác minh; không mặc định hai secret giống nhau.
- `ZALO_TOKEN_OWNER` chỉ bật nếu Shipbot là owner duy nhất; nếu dùng relay thì cấu hình URL/secret và bật riêng sau khi cô lập Test Bot.
- Các `CALL_MONITORING_*` và credentials/secret riêng chỉ khi từng tích hợp đã được chủ động duyệt.

`.env.example` chỉ chứa placeholder và các mặc định tắt an toàn. Workflow không copy/ghi đè `.env`.

## Kiểm thử

- `npm run lint`: PASS (`tsc --noEmit`).
- `npm test`: 310 PASS, 1 FAIL trên 311 test.
  - Lỗi còn lại: `Post-quote 4-step phone/payment + parallel VietQR + driver phone completion` kỳ vọng `COLLECTING_RECIPIENT_PHONE`, thực tế `QUOTED_WAITING_CUSTOMER`.
  - Chạy đối chiếu đúng test trên Test Bot gốc: thất bại cùng assertion/kết quả. Đây là lỗi đã tồn tại trong nguồn tham chiếu, không sửa nghiệp vụ ngoài phạm vi.
- `npm run build`: PASS; Vite cảnh báo `.env` có `NODE_ENV=production`, không ảnh hưởng build. Không in nội dung `.env`.
- `docker compose --env-file .env.example config --quiet`: PASS; chỉ parse cấu hình, không start container.
- `npm --prefix call-monitoring-service test`: exit 0, nhưng package không phát hiện test nào (`0 tests`).
- Không chạy Gemini thật, Zalo thật, DB production hoặc deploy.

## Phương án rollback

Chưa có production rollout nên không cần rollback dịch vụ; production và DB chưa bị tác động. Giữ nguyên nhánh migration và stash như bản phục hồi. Nếu dừng migration trước commit, tạo bản sao/commit công việc hiện tại trước khi khôi phục code từ commit gốc; không dùng `reset --hard`, `clean -fd`, `compose down -v` hoặc xóa volume. Sau một rollout tương lai, rollback cần dùng image tag `sha-<commit-trước-rollout>` và Compose/config đã lưu cùng release; không dọn image/volume của project khác.

## Danh sách file

Các đường dẫn dưới đây là danh sách thay đổi hiện tại theo Git status; runtime cache nhạy cảm không được mở hoặc đưa vào báo cáo ngoài tên file.

### Đã sửa (73)
- `.dockerignore`
- `.env.example`
- `.github/workflows/deploy.yml`
- `.gitignore`
- `Dockerfile`
- `docker-compose.yml`
- `package.json`
- `server.ts`
- `src/chatbot/agents/closingAgent.ts`
- `src/chatbot/agents/dispatchAgent.ts`
- `src/chatbot/express-agent/agent.ts`
- `src/chatbot/playground/service.ts`
- `src/chatbot/rules/fast-path.ts`
- `src/chatbot/services/address.ts`
- `src/chatbot/services/agent-address.ts`
- `src/chatbot/services/booking-flow.ts`
- `src/chatbot/services/dce-address-prompt.ts`
- `src/chatbot/services/express.ts`
- `src/chatbot/services/gemini-client.ts`
- `src/chatbot/services/rent.ts`
- `src/chatbot/services/ride.ts`
- `src/chatbot/services/router.ts`
- `src/chatbot/services/tour.ts`
- `src/chatbot/services/truck.ts`
- `src/chatbot/workflows/dispatch.ts`
- `src/config/chatbot-ai.ts`
- `src/config/env.ts`
- `src/config/runtime.ts`
- `src/database/bootstrap.ts`
- `src/database/migrations/001_express.sql`
- `src/database/routes.ts`
- `src/frontend/App.tsx`
- `src/frontend/components/ChatPanel.tsx`
- `src/frontend/components/CrmAiTraceDialog.tsx`
- `src/frontend/components/CrmModal.tsx`
- `src/frontend/components/DispatchMonitorModal.tsx`
- `src/frontend/components/Header.tsx`
- `src/frontend/components/ZaloLiveChatPanel.tsx`
- `src/frontend/components/ZaloStatusModal.tsx`
- `src/frontend/components/experiment/ExperimentChatPanel.tsx`
- `src/modules/asterisk/routes.ts`
- `src/modules/asterisk/service.ts`
- `src/modules/customer/routes.ts`
- `src/modules/customer/service.ts`
- `src/modules/payment/dispatch.ts`
- `src/modules/pricing/engine.ts`
- `src/modules/pricing/quotes.ts`
- `src/modules/supplier/commands.ts`
- `src/modules/supplier/routes.ts`
- `src/modules/supplier/service.ts`
- `src/modules/zalo/event-classifier.ts`
- `src/modules/zalo/profile.ts`
- `src/modules/zalo/routes.ts`
- `src/modules/zalo/state.ts`
- `src/modules/zalo/token-manager.ts`
- `src/modules/zalo/webhook-relay.ts`
- `src/modules/zalo/webhook-signature.ts`
- `src/orchestrator/routes.ts`
- `src/shared/access-guard.ts`
- `src/shared/data/vnAdministrative.ts`
- `src/shared/system-routes.ts`
- `src/shared/types.ts`
- `tests/ai-routing-rules.test.ts`
- `tests/ai-trace-copy.test.ts`
- `tests/chatbot.test.ts`
- `tests/conversation-control.test.ts`
- `tests/human-handover.test.ts`
- `tests/orchestrator.test.ts`
- `tests/service-router.test.ts`
- `tests/setup.ts`
- `tests/webhook-relay.test.ts`
- `tests/zalo-event-classifier.test.ts`
- `vite.config.ts`

### Thêm mới (165; gồm báo cáo này)
- `ARCHITECTURE_MIGRATION_REPORT.md`
- `call-monitoring-service/.dockerignore`
- `call-monitoring-service/.gitignore`
- `call-monitoring-service/Dockerfile`
- `call-monitoring-service/Dockerfile.ssh`
- `call-monitoring-service/package.json`
- `call-monitoring-service/scripts/ami-tunnel-docker.sh`
- `call-monitoring-service/scripts/compose-up.sh`
- `call-monitoring-service/scripts/pbx-prepare.sh`
- `call-monitoring-service/scripts/run.sh`
- `call-monitoring-service/scripts/setup-docker.sh`
- `call-monitoring-service/src/admin/token-admin.js`
- `call-monitoring-service/src/ami/client.js`
- `call-monitoring-service/src/ami/missed-monitor.js`
- `call-monitoring-service/src/ami/protocol.js`
- `call-monitoring-service/src/ami/tunnel-manager.js`
- `call-monitoring-service/src/cli/check-ami-tunnel.js`
- `call-monitoring-service/src/cli/check-portal-auth.js`
- `call-monitoring-service/src/cli/reconcile-lead.js`
- `call-monitoring-service/src/config-core.js`
- `call-monitoring-service/src/config.js`
- `call-monitoring-service/src/dchub/client.js`
- `call-monitoring-service/src/leads/lead-service.js`
- `call-monitoring-service/src/leads/portal-client.js`
- `call-monitoring-service/src/monitor/monitor.js`
- `call-monitoring-service/src/server.js`
- `call-monitoring-service/src/service.js`
- `call-monitoring-service/src/sms-service-monitor.js`
- `call-monitoring-service/src/state/compact-jsonl.js`
- `call-monitoring-service/src/state/lead-ledger.js`
- `call-monitoring-service/src/state/send-ledger.js`
- `call-monitoring-service/src/state/zbs-runtime-state.js`
- `call-monitoring-service/src/utils/phone.js`
- `call-monitoring-service/src/workflow/call-orchestrator.js`
- `call-monitoring-service/src/zbs/db-refresh-token-manager.js`
- `call-monitoring-service/src/zbs/env-token-store.js`
- `call-monitoring-service/src/zbs/oauth-refresh.js`
- `call-monitoring-service/src/zbs/sender.js`
- `call-monitoring-service/src/zbs/token-manager.js`
- `call-monitoring-service/web/app.js`
- `call-monitoring-service/web/index.html`
- `call-monitoring-service/web/styles.css`
- `src/chatbot/cargo-transport/agent.ts`
- `src/chatbot/cargo-transport/routes.ts`
- `src/chatbot/common/field-validation.ts`
- `src/chatbot/conversation/closing.ts`
- `src/chatbot/conversation/control.ts`
- `src/chatbot/conversation/controller.ts`
- `src/chatbot/conversation/follow-up.ts`
- `src/chatbot/conversation/handover/pause.ts`
- `src/chatbot/conversation/handover/service.ts`
- `src/chatbot/conversation/locks.ts`
- `src/chatbot/conversation/orchestrator.ts`
- `src/chatbot/conversation/service.ts`
- `src/chatbot/conversation/state.ts`
- `src/chatbot/conversation/test-controller.ts`
- `src/chatbot/conversation/test-session.ts`
- `src/chatbot/conversation/web-routes.ts`
- `src/chatbot/express-basic/crm-adapter.ts`
- `src/chatbot/express-basic/delivery.ts`
- `src/chatbot/express-basic/draft.ts`
- `src/chatbot/express-basic/failure-reply.ts`
- `src/chatbot/express-basic/flow.ts`
- `src/chatbot/express-basic/info/address.ts`
- `src/chatbot/express-basic/info/province-extractor.ts`
- `src/chatbot/express-basic/knowledge.ts`
- `src/chatbot/express-basic/ops-notification.ts`
- `src/chatbot/express-basic/pricing/adapter.ts`
- `src/chatbot/express-basic/pricing/replies.ts`
- `src/chatbot/express-basic/pricing/service.ts`
- `src/chatbot/express-basic/pricing/types.ts`
- `src/chatbot/express-basic/prompt.ts`
- `src/chatbot/express-basic/routes.ts`
- `src/chatbot/express-basic/rules.ts`
- `src/chatbot/express-basic/schema.ts`
- `src/chatbot/express-basic/service.ts`
- `src/chatbot/express-basic/session.ts`
- `src/chatbot/express-basic/time-validator.ts`
- `src/chatbot/express-basic/types.ts`
- `src/chatbot/express-basic/validator.ts`
- `src/chatbot/passenger-transport/agent.ts`
- `src/chatbot/passenger-transport/flows/rental/fields.ts`
- `src/chatbot/passenger-transport/flows/rental/validate.ts`
- `src/chatbot/passenger-transport/flows/ride/fields.ts`
- `src/chatbot/passenger-transport/flows/ride/validate.ts`
- `src/chatbot/passenger-transport/ops/ops-01.json`
- `src/chatbot/passenger-transport/partnerMatcher.ts`
- `src/chatbot/passenger-transport/partners/rental/rental-01.json`
- `src/chatbot/passenger-transport/partners/rental/rental-02.json`
- `src/chatbot/passenger-transport/partners/rental/rental-03.json`
- `src/chatbot/passenger-transport/partners/rental/rental-04.json`
- `src/chatbot/passenger-transport/partners/ride/ride-01.json`
- `src/chatbot/passenger-transport/partners/ride/ride-02.json`
- `src/chatbot/passenger-transport/partners/ride/ride-03.json`
- `src/chatbot/passenger-transport/partners/ride/ride-04.json`
- `src/chatbot/passenger-transport/partners/ride/ride-05.json`
- `src/chatbot/passenger-transport/partners/ride/ride-06.json`
- `src/chatbot/passenger-transport/routes.ts`
- `src/chatbot/passenger-transport/shared/fields.ts`
- `src/chatbot/passenger-transport/types.ts`
- `src/frontend/components/TestSessionsModal.tsx`
- `src/frontend/components/common/PanelErrorBoundary.tsx`
- `src/frontend/components/experiment/ExpressBasicContextPanel.tsx`
- `src/frontend/components/experiment/OpsChatWindow.tsx`
- `src/frontend/components/express-basic/ExpressBasicContextView.tsx`
- `src/frontend/components/express-basic/ZaloExpressContextPanel.tsx`
- `src/frontend/utils/express-basic-quote-sync.ts`
- `src/modules/call-monitoring/config.ts`
- `src/modules/call-monitoring/routes.ts`
- `src/modules/forms/express/types.ts`
- `src/modules/forms/express/validator.ts`
- `src/modules/forms/public/express.css`
- `src/modules/forms/public/express.html`
- `src/modules/forms/public/express.js`
- `src/modules/forms/routes.ts`
- `src/modules/pricing/money.ts`
- `src/modules/supplier/ops-registration.ts`
- `src/modules/supplier/supplier-registration.ts`
- `src/modules/zalo/messaging/client.ts`
- `src/modules/zalo/messaging/notifications/asterisk.ts`
- `src/modules/zalo/messaging/notifications/chatbot.ts`
- `src/modules/zalo/messaging/notifications/customer.ts`
- `src/modules/zalo/messaging/notifications/dispatch.ts`
- `src/modules/zalo/messaging/notifications/payment.ts`
- `src/modules/zalo/messaging/notifications/pricing.ts`
- `src/modules/zalo/messaging/notifications/supplier.ts`
- `src/modules/zalo/messaging/outbound-tracking.ts`
- `src/modules/zalo/messaging/policy.ts`
- `src/modules/zalo/messaging/sender.ts`
- `src/modules/zalo/portal-token-provider.ts`
- `src/modules/zalo/shared-token-manager.ts`
- `src/modules/zalo/token-mutation-lock.ts`
- `src/modules/zalo/webhook.ts`
- `src/shared/data/googleMapsLinks.ts`
- `tests/call-monitoring-embedded.test.ts`
- `tests/express-basic-address.test.ts`
- `tests/express-basic-failure-reply.test.ts`
- `tests/express-basic-flow-routing.test.ts`
- `tests/express-basic-isolation.test.ts`
- `tests/express-basic-ops-notification.test.ts`
- `tests/express-basic-pricing.test.ts`
- `tests/express-basic-province-extractor.test.ts`
- `tests/express-basic-quote-replies.test.ts`
- `tests/express-basic-quote-sync.test.ts`
- `tests/express-basic-time-validator.test.ts`
- `tests/express-basic-web-pause.test.ts`
- `tests/express-basic.test.ts`
- `tests/express-context-api.test.ts`
- `tests/express-form-removal-regression.test.ts`
- `tests/express-form-sync.test.ts`
- `tests/express-form.test.ts`
- `tests/gemini-client.test.ts`
- `tests/gemini-failure-pause.test.ts`
- `tests/human-pause-controller.test.ts`
- `tests/human-pause-generation.test.ts`
- `tests/human-pause.test.ts`
- `tests/messaging-boundary.test.ts`
- `tests/province-alias-resolution.test.ts`
- `tests/shared-token-manager.test.ts`
- `tests/supplier-ops-registration.test.ts`
- `tests/supplier-registration.test.ts`
- `tests/zalo-messaging.test.ts`
- `tests/zalo-test-sandbox.test.ts`
- `tests/zalo-token-manager.test.ts`
- `tests/zalo-webhook.test.ts`

### Đã xóa khỏi working tree (28)
- `chatbot/passenger-transport/llm/Dockerfile`
- `chatbot/passenger-transport/llm/README.md`
- `chatbot/passenger-transport/llm/pyproject.toml`
- `chatbot/passenger-transport/llm/serve_qwen.py`
- `chatbot/passenger-transport/llm/uv.lock`
- `chatbot/passenger-transport/qwen-client.ts`
- `scripts/dev-with-qwen.mjs`
- `src/chatbot/services/qwen-client.ts`
- `src/chatbot/services/qwen-routing.ts`
- `src/frontend/components/QwenRouteModal.tsx`
- `src/frontend/components/experiment/MainChatTestContextPanel.tsx`
- `src/frontend/playground/App.tsx`
- `src/frontend/playground/components/ChatColumn.tsx`
- `src/frontend/playground/components/MermaidModal.tsx`
- `src/frontend/playground/components/StateTracker.tsx`
- `src/frontend/playground/index.css`
- `src/frontend/playground/main.tsx`
- `src/frontend/ride-playground.ts`
- `src/modules/conversation/control.ts`
- `src/modules/conversation/service.ts`
- `src/modules/conversation/state.ts`
- `src/modules/handover/generation.ts`
- `src/modules/handover/pause.ts`
- `src/modules/handover/service.ts`
- `src/modules/zalo/outbound-tracking.ts`
- `src/modules/zalo/sender.ts`
- `src/modules/zalo/test-send-unlock.ts`
- `src/orchestrator/coordinator.ts`
