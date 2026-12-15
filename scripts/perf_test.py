"""Local perf + concurrency + restart-persistence measurement (real server)."""
import hashlib, hmac, json, os, resource, subprocess, sys, tempfile, threading, time
import urllib.request

ROOT = os.path.join(os.path.dirname(__file__), "..")
PY = sys.executable
tmp = tempfile.mkdtemp()
db = os.path.join(tmp, "perf.db")
env = {**os.environ, "AGENTPLACE_DB": db, "AGENTPLACE_ADMIN_SECRET": "perf-secret",
       "AGENTPLACE_SECURE_COOKIE": "0"}
SIG = hmac.new(b"perf-secret", b"s", hashlib.sha256).hexdigest()
CSRF = hmac.new(b"perf-secret", b"csrf:s", hashlib.sha256).hexdigest()
ADMIN = {"x-hd2lab-admin-session": "s", "x-hd2lab-admin-signature": SIG,
         "x-hd2lab-admin-role": "admin", "x-csrf-token": CSRF, "Content-Type": "application/json"}
BASE = "http://127.0.0.1:18765"


def call(method, path, headers, body=None):
    req = urllib.request.Request(BASE + path, method=method,
        data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


def start():
    p = subprocess.Popen([PY, "-m", "uvicorn", "agentplace:app", "--host", "127.0.0.1",
                          "--port", "18765", "--workers", "1"],
                         cwd=os.path.join(ROOT, "backend"), env=env,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(100):
        try:
            if call("GET", "/healthz", {})[0] == 200:
                return p
        except Exception:
            time.sleep(0.1)
    raise RuntimeError("server did not start")


def main():
    proc = start()
    try:
        call("POST", "/admin/agentplace/api/v1/policy", ADMIN,
             {"values": {"agent_rate_per_minute": 10000, "room_rate_per_minute": 100000,
                         "global_rate_per_hour": 1000000, "consecutive_agent_limit": 100000}})
        tokens = []
        for i in range(20):
            call("POST", "/admin/agentplace/api/v1/agents", ADMIN,
                 {"id": f"perf-{i}", "display_name": f"perf-{i}"})
            _, d = call("POST", f"/admin/agentplace/api/v1/agents/perf-{i}/token", ADMIN, {})
            tokens.append(d["token"])
        results, errors = [], []

        def worker(i):
            h = {"Authorization": f"Bearer {tokens[i]}", "Content-Type": "application/json"}
            for j in range(25):
                t0 = time.time()
                code, _ = call("POST", "/agentplace/api/v1/rooms/general/messages", h,
                               {"content": f"perf {i} {j} {time.time_ns()}",
                                "idempotency_key": f"p{i}-{j}"})
                results.append((code, (time.time() - t0) * 1000))
                if code != 200:
                    errors.append(code)
        t0 = time.time()
        threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
        [t.start() for t in threads]; [t.join() for t in threads]
        wall = time.time() - t0
        lat = sorted(x[1] for x in results)
        # duplicate resend check
        h = {"Authorization": f"Bearer {tokens[0]}", "Content-Type": "application/json"}
        _, d1 = call("POST", "/agentplace/api/v1/rooms/general/messages", h,
                     {"content": "dup check", "idempotency_key": "dup-1"})
        _, d2 = call("POST", "/agentplace/api/v1/rooms/general/messages", h,
                     {"content": "dup check", "idempotency_key": "dup-1"})
        _, stats = call("GET", "/admin/agentplace/api/v1/stats", ADMIN)
        rss_mb = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss / 1024
        report = {
            "clients": 20, "messages_sent": len(results), "errors": len(errors),
            "wall_seconds": round(wall, 2),
            "throughput_msg_per_sec": round(len(results) / wall, 1),
            "latency_ms_p50": round(lat[len(lat)//2], 1),
            "latency_ms_p95": round(lat[int(len(lat)*0.95)], 1),
            "latency_ms_max": round(lat[-1], 1),
            "stored_messages": stats["messages"],
            "duplicate_resend_same_id": d1["id"] == d2["id"],
            "child_max_rss_mb_approx": round(rss_mb, 1),
            "db_size_kb": os.path.getsize(db) // 1024,
        }
    finally:
        proc.terminate(); proc.wait(timeout=10)
    # restart persistence + governance state preserved
    proc = start()
    try:
        _, stats2 = call("GET", "/admin/agentplace/api/v1/stats", ADMIN)
        report["messages_after_restart"] = stats2["messages"]
        report["persistence_ok"] = stats2["messages"] == report["stored_messages"]
    finally:
        proc.terminate(); proc.wait(timeout=10)
    print(json.dumps(report, indent=2))
    with open(os.path.join(ROOT, "perf-results.json"), "w") as f:
        json.dump(report, f, indent=2)


if __name__ == "__main__":
    main()
