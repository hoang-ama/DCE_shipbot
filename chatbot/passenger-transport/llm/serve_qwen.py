from __future__ import annotations
import json
import hmac
import os
import select
import socket
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Lock, Thread

MODEL_ID = os.environ.get("QWEN_MODEL_ID", "Qwen/Qwen3-0.6B")
HOST = os.environ.get("QWEN_HOST", "127.0.0.1")
PORT = int(os.environ.get("QWEN_PORT", "8765"))
MAX_INPUT_TOKENS = int(os.environ.get("QWEN_MAX_INPUT_TOKENS", "4096"))
_generation_lock = Lock()
_tokenizer = None
_model = None
_torch = None
_warmup_status = "pending"
_warmup_error = None
_job_lock = Lock()
_jobs = {}
_job_keys = {}
_job_ttl_seconds = 600

def _authorized(handler) -> bool:
    expected = os.environ.get("QWEN_API_TOKEN", "")
    if not expected:
        return True
    supplied = handler.headers.get("Authorization", "")
    return supplied.startswith("Bearer ") and hmac.compare_digest(supplied[7:], expected)

def _prune_jobs():
    cutoff = time.time() - _job_ttl_seconds
    with _job_lock:
        expired = [job_id for job_id, job in _jobs.items() if job.get("created_at", 0) < cutoff and job.get("status") != "running"]
        for job_id in expired:
            job = _jobs.pop(job_id, {})
            if job.get("job_key"):
                _job_keys.pop(job["job_key"], None)

def _run_job(job_id, payload):
    try:
        answer, elapsed_ms = generate(
            str(payload.get("system", "")),
            payload.get("input", {}),
            int(payload.get("max_new_tokens", 512)),
        )
        with _job_lock:
            job = _jobs.get(job_id)
            if job:
                job.update(status="done", text=answer, elapsed_ms=elapsed_ms, model=MODEL_ID)
        print(f"[Qwen worker] Job {job_id} inference finished in {elapsed_ms} ms.")
    except Exception as exc:
        with _job_lock:
            job = _jobs.get(job_id)
            if job:
                job.update(status="error", error=f"{type(exc).__name__}: {exc}")
        print(f"[Qwen worker] Job {job_id} failed: {type(exc).__name__}: {exc}")

def load_model():
    global _tokenizer, _model, _torch
    if _model is not None:
        return
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    _torch = torch
    _tokenizer = AutoTokenizer.from_pretrained(MODEL_ID)
    _model = AutoModelForCausalLM.from_pretrained(
        MODEL_ID,
        torch_dtype="auto",
        device_map="auto",
        low_cpu_mem_usage=True,
    )
    _model.eval()

def _chat_prompt(system: str, user_input: object) -> str:
    text = json.dumps(user_input, ensure_ascii=False)
    messages = [{"role": "system", "content": system}, {"role": "user", "content": text}]
    try:
        return _tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True, enable_thinking=False)
    except TypeError:
        return _tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)

def _fit_conversation_prompt(system: str, user_input: object) -> str:
    history = user_input.get("conversationHistory") if isinstance(user_input, dict) else None
    if not isinstance(history, list):
        return _chat_prompt(system, user_input)

    def prompt_from(start: int) -> str:
        candidate = dict(user_input)
        candidate["conversationHistory"] = history[start:]
        return _chat_prompt(system, candidate)

    def token_count(prompt: str) -> int:
        return len(_tokenizer(prompt, truncation=False)["input_ids"])

    start = 0
    prompt = prompt_from(start)
    count = token_count(prompt)
    if count > MAX_INPUT_TOKENS:
        low, high = 0, len(history)
        # First verify that the fixed prompt and newest message fit without old history.
        if token_count(prompt_from(high)) > MAX_INPUT_TOKENS:
            raise ValueError(f"QWEN_INPUT_EXCEEDS_CONTEXT: fixed prompt exceeds {MAX_INPUT_TOKENS} tokens")
        while low < high:
            middle = (low + high) // 2
            if token_count(prompt_from(middle)) <= MAX_INPUT_TOKENS:
                high = middle
            else:
                low = middle + 1
        start = low
        prompt = prompt_from(start)
        count = token_count(prompt)

    print(f"[Qwen worker] Prompt tokens: {count}/{MAX_INPUT_TOKENS}; conversation history: kept {len(history) - start}/{len(history)} messages.")
    return prompt

def generate(system: str, user_input: object, max_new_tokens: int, should_stop=None) -> tuple[str, int]:
    if should_stop is None:
        _generation_lock.acquire()
    else:
        while not _generation_lock.acquire(timeout=0.25):
            if should_stop():
                print("[Qwen worker] Client disconnected while waiting for the generation lock.")
                return "", 0
        if should_stop():
            _generation_lock.release()
            print("[Qwen worker] Client disconnected before inference started.")
            return "", 0

    try:
        load_model()
        prompt = _fit_conversation_prompt(system, user_input)
        has_budgeted_history = isinstance(user_input, dict) and isinstance(user_input.get("conversationHistory"), list)
        encoded = _tokenizer(
            prompt,
            return_tensors="pt",
            truncation=not has_budgeted_history,
            **({} if has_budgeted_history else {"max_length": MAX_INPUT_TOKENS}),
        )
        input_device = _model.get_input_embeddings().weight.device
        encoded = {key: value.to(input_device) for key, value in encoded.items()}
        stopping_criteria = None
        if should_stop is not None:
            from transformers import StoppingCriteria, StoppingCriteriaList

            class StopOnDisconnect(StoppingCriteria):
                reported = False

                def __call__(self, input_ids, scores, **kwargs):
                    disconnected = should_stop()
                    if disconnected and not self.reported:
                        print("[Qwen worker] Client disconnected during generation; stopping inference.")
                        self.reported = True
                    return disconnected

            stopping_criteria = StoppingCriteriaList([StopOnDisconnect()])
        with _torch.inference_mode():
            started = time.perf_counter()
            output = _model.generate(
                **encoded,
                max_new_tokens=max(32, min(max_new_tokens, 1200)),
                do_sample=False,
                use_cache=True,
                stopping_criteria=stopping_criteria,
            )
            elapsed_ms = int((time.perf_counter() - started) * 1000)
        answer = _tokenizer.decode(output[0][encoded["input_ids"].shape[-1]:], skip_special_tokens=True).strip()
        return answer, elapsed_ms
    finally:
        _generation_lock.release()

def warmup_model():
    global _warmup_status, _warmup_error
    _warmup_status = "warming"
    print(f"[Qwen worker] Startup warm-up started for {MODEL_ID}.")
    try:
        answer, elapsed_ms = generate(
            "You are an internal startup check. Reply with exactly: OK",
            {"message": "Start-up check. Reply with OK."},
            32,
        )
        if not answer:
            raise RuntimeError("QWEN_WARMUP_EMPTY_RESPONSE")
        _warmup_status = "ready"
        print(f"[Qwen worker] Startup warm-up completed in {elapsed_ms} ms.")
    except Exception as exc:
        _warmup_error = f"{type(exc).__name__}: {exc}"
        _warmup_status = "error"
        print(f"[Qwen worker] Startup warm-up failed: {_warmup_error}")

class Handler(BaseHTTPRequestHandler):
    def _client_disconnected(self) -> bool:
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            if not readable:
                return False
            return self.connection.recv(1, socket.MSG_PEEK | socket.MSG_DONTWAIT) == b""
        except (BlockingIOError, InterruptedError):
            return False
        except OSError:
            return True

    def _send(self, status: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode()
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            print("[Qwen worker] Client disconnected before the response was sent.")
            return False
        return True
    def _read_json(self):
        return json.loads(self.rfile.read(int(self.headers.get("Content-Length", "0"))))
    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {
                "ok": True,
                "ready": _warmup_status == "ready",
                "warmup_status": _warmup_status,
                "warmup_error": _warmup_error,
                "model": MODEL_ID,
                "loaded": _model is not None,
            })
        if not _authorized(self):
            return self._send(401, {"error": "unauthorized"})
        if self.path.startswith("/jobs/"):
            job_id = self.path.removeprefix("/jobs/").split("?", 1)[0]
            with _job_lock:
                job = _jobs.get(job_id)
                if not job:
                    return self._send(404, {"error": "job_not_found"})
                result = {key: value for key, value in job.items() if key not in ("created_at", "job_key")}
            return self._send(200, result)
        return self._send(404, {"error": "not_found"})
    def do_POST(self):
        if self.path not in ("/generate", "/jobs"):
            return self._send(404, {"error": "not_found"})
        if not _authorized(self):
            return self._send(401, {"error": "unauthorized"})
        try:
            payload = self._read_json()
            if self.path == "/jobs":
                _prune_jobs()
                job_key = self.headers.get("X-Qwen-Job-Key", "").strip()
                with _job_lock:
                    existing_id = _job_keys.get(job_key) if job_key else None
                    if existing_id and existing_id in _jobs:
                        return self._send(202, {"job_id": existing_id, "status": _jobs[existing_id]["status"]})
                    job_id = str(uuid.uuid4())
                    _jobs[job_id] = {"job_id": job_id, "job_key": job_key or None, "status": "running", "created_at": time.time()}
                    if job_key:
                        _job_keys[job_key] = job_id
                Thread(target=_run_job, args=(job_id, payload), name=f"qwen-job-{job_id[:8]}", daemon=True).start()
                return self._send(202, {"job_id": job_id, "status": "running"})
            answer, elapsed_ms = generate(
                str(payload.get("system", "")),
                payload.get("input", {}),
                int(payload.get("max_new_tokens", 512)),
                should_stop=self._client_disconnected,
            )
            print(f"[Qwen worker] Inference finished in {elapsed_ms} ms.")
        except Exception as exc:
            print(f"[Qwen worker] Generation failed: {type(exc).__name__}: {exc}")
            return self._send(500, {"error": f"{type(exc).__name__}: {exc}"})
        return self._send(200, {"text": answer, "elapsed_ms": elapsed_ms, "model": MODEL_ID})
    def log_message(self, fmt, *args):
        print("[Qwen worker] " + fmt % args)

if __name__ == "__main__":
    print(f"Starting {MODEL_ID} worker with startup warm-up; listening at http://{HOST}:{PORT}")
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    Thread(target=warmup_model, name="qwen-startup-warmup", daemon=True).start()
    server.serve_forever()
