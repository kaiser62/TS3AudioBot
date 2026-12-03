#!/usr/bin/env python3
"""Self-check for ytchunk.py, ffmpeg-wrap.sh and autodeploy.sh, using fakes only."""
import http.server
import os
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
BODY = os.urandom(1_300_000)


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        mode = self.path[1:]
        start, end = map(int, self.headers["Range"][6:].split("-"))
        code, data = 206, BODY[start:end + 1]
        if mode == "200" or (mode == "200later" and start):
            code, data = 200, BODY
        elif mode == "403later" and start:
            code, data = 403, b""
        self.send_response(code)
        if code == 206:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, start + len(data) - 1, len(BODY)))
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except OSError:
            pass


def read(name):
    with open(os.path.join(HERE, name)) as f:
        return f.read()


def ytchunk():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = "http://127.0.0.1:%d/" % server.server_port
    script = os.path.join(HERE, "ytchunk.py")

    def run(mode):
        return subprocess.run([sys.executable, script, url + mode], capture_output=True, timeout=60)

    for mode in ("206", "200"):
        p = run(mode)
        assert p.returncode == 0 and p.stdout == BODY, (mode, p.returncode, len(p.stdout))
    p = run("200later")
    assert p.returncode == 1 and len(p.stdout) == 524288, (p.returncode, len(p.stdout))
    assert run("403later").returncode == 1
    # a reader which stops early is not a download failure
    p = subprocess.run(["bash", "-c", '"$0" "$1" "$2" | head -c 10 >/dev/null; echo ${PIPESTATUS[0]}',
                        sys.executable, script, url + "206"], capture_output=True, text=True)
    assert p.stdout.strip() == "0", (p.stdout, p.stderr)
    server.shutdown()


def ffmpeg_wrap(tmp):
    fake = os.path.join(tmp, "ffmpeg")
    with open(fake, "w") as f:
        f.write("#!/bin/sh\ncat >/dev/null\nexit ${FF:-0}\n")
    os.chmod(fake, 0o755)
    with open(os.path.join(tmp, "wrap.sh"), "w") as f:
        f.write(read("ffmpeg-wrap.sh").replace("/usr/bin/ffmpeg", fake))
    for download, ffmpeg, expected in ((0, 0, 0), (1, 0, 1), (1, 3, 3), (0, 3, 3)):
        with open(os.path.join(tmp, "ytchunk.py"), "w") as f:
            f.write("raise SystemExit(%d)\n" % download)
        code = subprocess.run(["bash", os.path.join(tmp, "wrap.sh"), "-i", "https://x.googlevideo.com/a"],
                              env={**os.environ, "FF": str(ffmpeg)}, capture_output=True).returncode
        assert code == expected, (download, ffmpeg, code)


def autodeploy():
    """An unanswered API must fail, not count as zero connected bots."""
    source = read("autodeploy.sh")
    start = source.index("connected() {")
    function = source[start:source.index("\n}\n", start) + 3]
    p = subprocess.run(["bash", "-c", "set -euo pipefail\nAPI=http://127.0.0.1:1/api\n" + function +
                        "before=$(connected) || { echo skip; exit 0; }\necho bad $before"],
                       capture_output=True, text=True)
    assert p.stdout == "skip\n", (p.stdout, p.stderr)


if __name__ == "__main__":
    ytchunk()
    with tempfile.TemporaryDirectory() as tmp:
        ffmpeg_wrap(tmp)
    autodeploy()
    print("deploy checks ok")
