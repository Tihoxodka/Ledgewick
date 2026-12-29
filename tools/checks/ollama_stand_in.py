"""Stands in for Ollama while the container of the server is tried, see docker.sh: it says it has the models and answers with nothing."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json

ANSWERS = {
    "/api/version": {"version": "0"},
    "/api/tags": {"models": [{"name": "gemma4:12b"}, {"name": "qwen3-embedding:0.6b"}]},
    "/api/ps": {"models": [{"name": "gemma4:12b", "model": "gemma4:12b", "size": 1, "size_vram": 1, "context_length": 32768}]},
    "/api/embed": {"embeddings": [[0.0] * 1024]},
    "/api/chat": {"message": {"role": "assistant", "content": ""}, "done": True},
}


class Answer(BaseHTTPRequestHandler):
    def do_GET(self):
        self.rfile.read(int(self.headers.get("content-length", 0)))
        body = json.dumps(ANSWERS.get(self.path, {})).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_POST = do_GET

    def log_message(self, *_):
        pass


ThreadingHTTPServer(("127.0.0.1", 11434), Answer).serve_forever()
