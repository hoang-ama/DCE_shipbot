# Qwen worker

The `AI Router` control selects one Qwen worker for server-side inference:

- **VPS**: the existing Docker service at `http://qwen:8765` (default).
- **Local computer**: a worker reachable from the VPS over a private VPN/tunnel.

The status panel probes each worker's `/health` endpoint. Local inference gets a 90-second end-to-end deadline. Inference is submitted as an idempotent job; if polling disconnects, the app reconnects to the same job instead of launching duplicate inference. The worker keeps the job running if the HTTP connection drops.

## Private local connection

The VPS cannot reach `127.0.0.1` on your computer. Configure a private VPN/tunnel first, then set on the VPS:

```dotenv
QWEN_DESKTOP_URL=http://<private-vpn-ip>:8765
QWEN_DESKTOP_TOKEN=<long-random-token>
```

Run the worker on your computer, bound only to its private VPN interface, and use the same token:

```bash
QWEN_HOST=<private-vpn-ip> QWEN_API_TOKEN=<long-random-token> uv run --project chatbot/passenger-transport/llm python chatbot/passenger-transport/llm/serve_qwen.py
```

Restrict the VPN/firewall so only the VPS can reach port 8765. Do not port-forward the unauthenticated worker to the public Internet. The computer must remain awake, online, and running the worker while Local is selected.

The VPS worker stays configured as before. Its endpoint/token variables are `QWEN_VPS_URL` and `QWEN_VPS_TOKEN`; `QWEN_LOCAL_URL` remains supported as a legacy VPS URL alias.

## Local development

`npm run dev` still starts a local Qwen worker on `127.0.0.1:8765` for local development and experiments. To run the worker manually:

```bash
uv sync --project chatbot/passenger-transport/llm
uv run --project chatbot/passenger-transport/llm python chatbot/passenger-transport/llm/serve_qwen.py
```
