"""A loopback-only scripted model. It learns routing IDs from native messages."""

import json
import re
import threading
import time
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


TOOLS = {'sesswire_' + name for name in (
    'identity', 'join', 'leave', 'directory', 'rename', 'transfer_nickname', 'send', 'reply', 'status'
)}


def content(message):
    value = message['content']
    return value if isinstance(value, str) else '\n'.join(part['text'] for part in value if part['type'] == 'text')


class Script:
    """Record each result as the model sees it, independently of the router."""

    def __init__(self):
        self.calls = {}
        self.results = {}
        self.received = {}
        self.failure = None
        self.lock = threading.Lock()
        self.busy = threading.Event()
        self.release = threading.Event()

    def complete(self, request):
        last = request['messages'][-1]
        text = content(last)
        if last['role'] == 'tool':
            key = self.calls[last['tool_call_id']]
            assert key not in self.results, f'duplicate result for {key}'
            self.results[key] = json.loads(text)
            return {'content': 'Recorded ' + key}

        assert last['role'] == 'user', 'unexpected model request'
        missing = TOOLS - {item['function']['name'] for item in request.get('tools', [])}
        assert not missing, f'missing tools: {sorted(missing)}'
        # Only harness instructions specify a tool. All replies must use the
        # ID in the actual Sesswire envelope received from the other window.
        instruction = re.search(r'SW-CALL (\w+) (sesswire_\w+) (\{[^\n]*\})', text)
        if instruction:
            key, name, arguments = instruction.groups()
            assert name in TOOLS
        else:
            incoming = re.search(
                r'\[Sesswire message ([\da-f-]{36}) from (@\w+)(?: replying to ([\da-f-]{36}))?\]\s+'
                r'(PING|PONG) ([a-f0-9]{32})\b', text)
            assert incoming, 'missing native Sesswire envelope'
            message_id, sender, parent, kind, marker = incoming.groups()
            body = kind + ' ' + marker
            assert body not in self.received, 'duplicate native envelope'
            self.received[body] = (message_id, sender, parent)
            if kind == 'PONG':
                return {'content': 'Received ' + marker}
            key, name = 'reply_' + marker, 'sesswire_reply'
            arguments = json.dumps({'message_id': message_id, 'body': 'PONG ' + marker})

        assert key not in self.calls.values(), f'duplicate tool invocation for {key}'
        call_id = 'call_' + uuid.uuid4().hex
        self.calls[call_id] = key
        return {'tool_calls': [{'index': 0, 'id': call_id, 'type': 'function',
                                'function': {'name': name, 'arguments': arguments}}]}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        script = self.server.script
        try:
            assert self.path == '/v1/chat/completions'
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            last = request['messages'][-1]
            if last['role'] == 'user' and content(last).strip() == 'SW-HOLD':
                script.busy.set()
                assert script.release.wait(40), 'model request was never released'
                answer = {'content': 'Turn finished'}
            else:
                with script.lock:
                    answer = script.complete(request)
        except Exception as error:
            script.failure = script.failure or error
            answer = {'content': 'Stop'}
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        stream_id = 'chatcmpl-' + uuid.uuid4().hex

        def chunk(delta, finish=None):
            item = {'id': stream_id, 'object': 'chat.completion.chunk', 'created': int(time.time()),
                    'model': 'mock', 'choices': [{'index': 0, 'delta': delta, 'finish_reason': finish}]}
            self.wfile.write(('data: ' + json.dumps(item) + '\n\n').encode())

        chunk({'role': 'assistant'})
        chunk(answer)
        chunk({}, 'tool_calls' if 'tool_calls' in answer else 'stop')
        self.wfile.write(b'data: [DONE]\n\n')


@contextmanager
def provider(port, config):
    with ThreadingHTTPServer(('127.0.0.1', port), Handler) as server:
        server.script = Script()
        settings = {'name': 'Local acceptance fixture', 'env': ['FAKE_LOCAL'],
                    'package': '@opencode/ai/providers/openai-compatible',
                    'settings': {'baseURL': f'http://127.0.0.1:{port}/v1', 'apiKey': 'local-only'},
                    'models': {'mock': {'modelID': 'mock', 'limit': {'context': 32768, 'output': 8192},
                                        'capabilities': {'tools': True, 'input': ['text'], 'output': ['text']}}}}
        (config / 'opencode.json').write_text(json.dumps({'model': 'local/mock', 'providers': {'local': settings}}))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield server.script
        finally:
            server.shutdown()
