"""Verify the per-turn usage saved by an actual staged T3/OHMP runtime."""
import argparse
import contextlib
import http.server
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time

import psutil


def check(runtime, root, require_native_child=False):
    suffix = '.exe' if os.name == 'nt' else ''
    project, home, t3 = root/'project', root/'home', root/'t3'
    agent = home/'.omp/agent'
    for directory in (project, agent, t3/'userdata'):
        directory.mkdir(parents=True)
    calls = []
    class Fixture(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            req = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            model = req.get('model')
            # OHMP also performs tool-free model checks outside the user's thread.
            if not req.get('tools') and [m['role'] for m in req['messages']] == ['user']:
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                self.wfile.write(b'data: {"id":"probe","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
                return
            index = len(calls)
            calls.append(model)
            if self.path != '/v1/chat/completions' or index >= 3 or model != ('parent', 'child', 'parent')[index]:
                self.send_error(400, 'Unexpected model request')
                return
            usage_in, usage_out, cached = ((120, 8, 32), (901, 59, 117), (148, 16, 19))[index]
            args = {'context': 'Synthetic usage fixture.', 'tasks': [{'name': 'usage', 'agent': 'task', 'task': 'Return fixture text.'}]}
            chunks = [{'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': ['Starting task', 'Child reply', 'Root reply'][index]}, 'finish_reason': None}]}]
            if index == 0:
                chunks.append({'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 0, 'id': 'call_scoped_accounting', 'type': 'function', 'function': {'name': 'task', 'arguments': json.dumps(args)}}]}, 'finish_reason': None}]})
            chunks += [{'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls' if index == 0 else 'stop'}]}, {'choices': [], 'usage': {'prompt_tokens': usage_in, 'completion_tokens': usage_out, 'total_tokens': usage_in + usage_out, 'prompt_tokens_details': {'cached_tokens': cached}}}]
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            for chunk in chunks:
                frame = {'id': f'fixture-{index}', 'model': model, 'object': 'chat.completion.chunk', 'created': 1, **chunk}
                self.wfile.write(('data: ' + json.dumps(frame) + '\n\n').encode())
            self.wfile.write(b'data: [DONE]\n\n')

    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Fixture) as httpd:
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        try:
            (agent/'models.yml').write_text(json.dumps({'providers': {'fixture': {'baseUrl': f'http://127.0.0.1:{httpd.server_port}/v1', 'api': 'openai-completions', 'auth': 'none', 'models': [{'id': m, 'name': m, 'contextWindow': 32768, 'maxTokens': 1024} for m in ('parent', 'child')]}}}))
            (agent/'config.yml').write_text(json.dumps({'async': {'enabled': False}, 'defaultThinkingLevel': 'off', 'task': {'agentModelOverrides': {'task': 'fixture/child:off'}}}))
            provider = 'acpRegistry_usage'
            (t3/'userdata/settings.json').write_text(json.dumps({'defaultRuntimeMode': 'full-access', 'providerInstances': {provider: {'driver': 'acpRegistry', 'displayName': 'Usage fixture', 'enabled': True, 'config': {'source': 'local', 'commandPath': str(runtime/('omp'+suffix)), 'commandArgs': ['acp','--no-extensions']}}}}))
            env = {k: v for k, v in os.environ.items() if k.upper() in {'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP'}}
            env.update(PATH=str(runtime)+os.pathsep+os.environ['PATH'], HOME=str(home), USERPROFILE=str(home), APPDATA=str(home/'roaming'), LOCALAPPDATA=str(home/'local'), PI_CODING_AGENT_DIR=str(agent), T3CODE_HOME=str(t3), DO_NOT_TRACK='1')
            spawn = dict(cwd=project, env=env, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            subprocess.run(['git', 'init', '-q'], timeout=10, check=True, **spawn)
            cmd = [runtime/('node'+suffix), runtime/'server/dist/bin.mjs'] if suffix else [runtime/'t3']
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                port = sock.getsockname()[1]
            stderr_file = root/'fixture-server.log'
            with stderr_file.open('wb') as log:
                server = subprocess.Popen([*cmd, '--base-dir', t3, '--host', '127.0.0.1', '--port', str(port), '--no-browser', '--auto-bootstrap-project-from-cwd', project], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=log, **spawn)
            try:
                end = time.monotonic() + 60
                while server.poll() is None and time.monotonic() < end:
                    try:
                        models = json.loads((t3/f'caches/{provider}.json').read_bytes())['models']
                        if any(m['slug'] == 'fixture/parent' for m in models):
                            break
                    except (OSError, ValueError, KeyError):
                        pass
                    time.sleep(.25)
                else:
                    tail = stderr_file.read_bytes()[-16384:].decode('utf-8', 'replace')
                    causes = re.findall(r"(?:Cannot find (?:package|module) ['\"][^'\"]+['\"]|ERR_[A-Z_]+|(?:lib[\w.-]+\.so[\d.]*): cannot open shared object file)", tail)
                    raise RuntimeError(f'Loopback parent model was not discovered; server exit={server.poll()}, cause={causes[-2:]}')
                result = subprocess.run([*cmd, 'thread', 'start', project, 'Exercise the fixture task.', '--provider', provider, '--model', 'fixture/parent', '--title', 'Main-agent accounting', '--wait', '--json', '--base-dir', t3], capture_output=True, timeout=90, check=True, **spawn)
                turn = json.loads(result.stdout)
                assert turn['status'] == 'completed' and calls == ['parent', 'child', 'parent'], (turn['status'], calls)
                with contextlib.closing(sqlite3.connect((t3/'userdata/statev2.sqlite').as_uri()+'?mode=ro', uri=True)) as db:
                    rows = db.execute('select payload_json from orchestration_v2_projection_provider_turns where thread_id=?', (turn['threadId'],)).fetchall()
                    if require_native_child:
                        children = db.execute('select payload_json from orchestration_v2_projection_subagents where thread_id=?', (turn['threadId'],)).fetchall()
                        assert len(children) == 1, f'Expected one native child, found {len(children)}'
                        child = json.loads(children[0][0])
                        assert (child['origin'], child['model'], child['status'], child['result']) == ('provider_native', 'fixture/child', 'completed', 'Child reply'), child
                        assert child['childThreadId'] and child['nativeTaskRef']['nativeId'].startswith('omp:child:'), child
                        print('PASS: independently stored native child, actual fixture/child model and terminal reply.')
                assert len(rows) == 1, len(rows)
                usage = json.loads(rows[0][0])['turnTokenUsage']
                assert {k: usage.get(k) for k in ('usageScope','usageStatus','inputTokens','outputTokens','cachedInputTokens')} == {'usageScope':'main_agent','usageStatus':'complete','inputTokens':268,'outputTokens':24,'cachedInputTokens':51}, usage
                print('PASS: T3 persisted 268 input (51 cached) + 24 output = 292 main-agent tokens; excluded 960 child tokens.')
            finally:
                if server.poll() is None:
                    parent = psutil.Process(server.pid)
                    owned = [parent, *parent.children(recursive=True)]
                    for proc in owned:
                        with contextlib.suppress(psutil.NoSuchProcess):
                            proc.kill()
                    _, alive = psutil.wait_procs(owned, timeout=10)
                    if alive:
                        raise RuntimeError('An isolated fixture process did not stop')
                server.wait(timeout=10)
        finally:
            httpd.shutdown()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('runtime', type=Path)
    parser.add_argument('--require-native-child', action='store_true', help='also verify the native-subagent patch with the same real turn')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='ohmp-stored-usage-') as tmp:
        check(args.runtime.resolve(strict=True), Path(tmp), args.require_native_child)
