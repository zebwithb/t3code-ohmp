"""Windows acceptance probe for packaged OHMP native children in the T3 web client.

Uses Python Playwright, a Chromium headless shell, and a disposable T3/OHMP home.
No production credentials, browser session, or provider endpoint is used.
"""
import argparse
from collections import Counter
import contextlib
import ctypes
from ctypes import wintypes
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import select
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from uuid import UUID, uuid4

from playwright.sync_api import expect, sync_playwright
from urllib.parse import quote

PROVIDER = 'acpRegistry_ohmp'
PARENT = 'parity-parent'
# Native agent definition, actual provider model id, expected terminal status.
CHILDREN = {
    'Halted': ('scout', 'parity-halted', 'cancelled'),
    'Finishing': ('task', 'parity-finishing', 'completed'),
    'Broken': ('reviewer', 'parity-broken', 'failed'),
}
MODELS = {PARENT, *(spec[1] for spec in CHILDREN.values())}
UI_STATUS = {'running': 'Running', 'cancelled': 'Stopped', 'completed': 'Completed', 'failed': 'Failed'}
TITLE = 'OHMP native child parity'
PROMPT = 'Run the native child batch acceptance fixture.'
PARENT_RESULT = 'Public parent result for native parity.'
CHILD_RESULT = 'Public sibling result for native parity.'
FAILURE = 'Deliberate local model failure for native parity.'
READ_FILE = 'fixture-read-input.txt'
READ_BODY = 'Fixture file output must stay out of child progress.'
GROUP = '[data-subagent-group]'
CARD = '[data-v2-item-type="subagent"]'
READ_LABEL = re.compile(r'\bread(?:ing)?\b', re.I)
ACTIVE = {'starting', 'running', 'waiting'}
WAIT_MS = 20_000


class ProbeFailure(RuntimeError):
    pass


def require(condition, reason):
    if not condition:
        raise ProbeFailure(reason)


def slug(model):
    return f'fixture/{model}'


def tool(name, args, call_id):
    return {'tool_calls': [{'index': 0, 'id': call_id, 'type': 'function',
                            'function': {'name': name, 'arguments': json.dumps(args)}}]}


class Fixture:
    def __init__(self):
        self.private_assignment = f'PRIVATE_ASSIGNMENT_{uuid4().hex}'
        self.private_message = f'PRIVATE_COORDINATION_{uuid4().hex}'
        self.forbidden = (self.private_assignment, self.private_message, READ_FILE, READ_BODY)
        self.lock = threading.Lock()
        self.calls = Counter()
        self.errors = []
        self.held = {spec[1]: threading.Event() for spec in CHILDREN.values()}
        self.release = {name: threading.Event() for name in ('Finishing', 'Broken')}
        self.recipient_ready = threading.Event()
        self.message_delivered = threading.Event()
        self.cancel_observed = threading.Event()
        self.shutdown = threading.Event()

    def safe(self, text):
        require(not any(marker in text for marker in self.forbidden), 'Private child data reached T3')

    def dispatch(self, handler, req):
        model, messages = req['model'], req['messages']
        require(model in MODELS, 'Non-fixture model requested')
        names = {item['function']['name'] for item in req.get('tools', [])}
        if not names and [m['role'] for m in messages] == ['user'] and PROMPT not in json.dumps(messages):
            return {'content': 'Discovery ready.'}
        with self.lock:
            self.calls[model] += 1
            number = self.calls[model]
        results = {m.get('tool_call_id'): json.dumps(m.get('content')) for m in messages if m['role'] == 'tool'}
        if model == PARENT:
            if number == 1:
                require('task' in names and PROMPT in json.dumps(messages), 'Root did not expose the native task tool')
                return tool('task', {'context': 'Synthetic OHMP batch.', 'tasks': [
                    {'name': name, 'agent': agent, 'task': f'Handle {name}. {self.private_assignment}',
                     'solutionSpace': 'One local fixture action.'}
                    for name, (agent, _, _) in CHILDREN.items()
                ]}, 'call_parity_batch')
            require(number == 2 and 'call_parity_batch' in results, 'Root did not receive the one native batch result')
            require(self.cancel_observed.is_set() and all(e.is_set() for e in self.release.values())
                    and CHILD_RESULT in results['call_parity_batch'], 'Root continued before scoped child outcomes')
            return {'content': PARENT_RESULT}

        name = next(name for name, spec in CHILDREN.items() if spec[1] == model)
        read_call = f'call_read_{model}'
        # Deliver the private message before its recipient's read, rather than
        # queue an unrelated new worker turn on the child whose Stop we measure.
        if name == 'Broken' and number == 1:
            self.recipient_ready.set()
            require(self.message_delivered.wait(20), 'Private message did not arrive before recipient read')
        if name == 'Finishing' and number == 1:
            require('write' in names, 'Native child cannot exercise a private coordination write')
            require(self.recipient_ready.wait(20), 'Private message recipient did not start')
            return tool('write', {'path': 'agent://Broken?progress', 'content': self.private_message}, 'call_private')
        if number == (2 if name == 'Finishing' else 1):
            require('read' in names, 'Native child did not expose read')
            if name == 'Finishing':
                require('Delivered to Broken.' in results.get('call_private', ''), 'Private coordination did not reach the live sibling')
                self.message_delivered.set()
            return tool('read', {'path': READ_FILE}, read_call)
        require(number == (3 if name == 'Finishing' else 2) and READ_BODY in results.get(read_call, ''),
                'Child did not execute its own real read')
        self.held[model].set()
        if name == 'Halted':
            # No response exists to finish this child. The real Stop must abort the
            # in-flight provider request before the sibling's response is released.
            deadline = time.monotonic() + 85
            while not self.shutdown.is_set() and time.monotonic() < deadline:
                readable, _, _ = select.select([handler.connection], [], [], .2)
                if readable:
                    try:
                        eof = not handler.connection.recv(1, socket.MSG_PEEK)
                    except ConnectionResetError:
                        eof = True
                    require(eof, 'Unexpected bytes on held model request')
                    self.cancel_observed.set()
                    return None
            require(self.shutdown.is_set(), 'Stopped child did not abort its model request')
            return None
        require(self.release[name].wait(85), 'Fixture response barrier timed out')
        if self.shutdown.is_set():
            return None
        if name == 'Broken':
            handler.reply(400, 'application/json', json.dumps({'error': {'message': FAILURE, 'type': 'invalid_request_error'}}).encode())
            return None
        return {'content': CHILD_RESULT}


class ModelHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, status, content_type, body):
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        self.connection.settimeout(10)
        fixture = self.server.fixture
        try:
            require(self.path == '/v1/chat/completions', 'Unexpected model API route')
            require(not self.headers.get('Authorization'), 'Fixture model request carried credentials')
            size = int(self.headers['Content-Length'])
            require(0 < size < 4_000_000, 'Unexpected fixture request size')
            req = json.loads(self.rfile.read(size))
            delta = fixture.dispatch(self, req)
            if delta is None:
                return
            finish = 'tool_calls' if 'tool_calls' in delta else 'stop'
            body = ''.join('data: ' + json.dumps({
                'id': 'native-parity-fixture', 'object': 'chat.completion.chunk', 'created': 1, 'model': req['model'],
                'choices': [{'index': 0, 'delta': change, 'finish_reason': reason}],
            }) + '\n\n' for change, reason in [({'role': 'assistant', **delta}, None), ({}, finish)])
            self.reply(200, 'text/event-stream', (body + 'data: [DONE]\n\n').encode())
        except (BrokenPipeError, ConnectionResetError) as error:
            if not fixture.shutdown.is_set():
                fixture.errors.append(type(error).__name__)
        except Exception as error:
            fixture.errors.append(str(error) if isinstance(error, ProbeFailure) else type(error).__name__)
            with contextlib.suppress(OSError):
                self.send_error(400, 'Fixture request rejected')


@contextlib.contextmanager
def windows_job():
    """Kill all descendants of the isolated CLI/server even if a parent exits first."""
    class BasicLimits(ctypes.Structure):
        _fields_ = [('process_time', ctypes.c_int64), ('job_time', ctypes.c_int64),
                    ('flags', wintypes.DWORD), ('min_working_set', ctypes.c_size_t),
                    ('max_working_set', ctypes.c_size_t), ('active_processes', wintypes.DWORD),
                    ('affinity', ctypes.c_size_t), ('priority', wintypes.DWORD), ('scheduling', wintypes.DWORD)]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [('basic', BasicLimits), ('io', ctypes.c_uint64 * 6), ('memory', ctypes.c_size_t * 4)]

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateJobObjectW
    create.argtypes, create.restype = [ctypes.c_void_p, wintypes.LPCWSTR], wintypes.HANDLE
    close = kernel.CloseHandle
    close.argtypes, close.restype = [wintypes.HANDLE], wintypes.BOOL
    set_limits = kernel.SetInformationJobObject
    set_limits.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    assign = kernel.AssignProcessToJobObject
    assign.argtypes, assign.restype = [wintypes.HANDLE, wintypes.HANDLE], wintypes.BOOL
    job = create(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    owned = []
    try:
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not set_limits(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):  # JobObjectExtendedLimitInformation
            raise ctypes.WinError(ctypes.get_last_error())

        def spawn(cmd, **kwargs):
            proc = subprocess.Popen(cmd, creationflags=subprocess.CREATE_NO_WINDOW, **kwargs)
            if not assign(job, int(proc._handle)):
                error = ctypes.WinError(ctypes.get_last_error())
                proc.kill()
                proc.wait(timeout=10)
                raise error
            owned.append(proc)
            return proc

        yield spawn
    finally:
        if not close(job):
            raise ctypes.WinError(ctypes.get_last_error())
        for proc in owned:
            proc.wait(timeout=10)


def wait_for(label, predicate, timeout, server, fixture):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        require(server.poll() is None, 'Isolated T3 server exited')
        if fixture.errors:
            raise ProbeFailure(fixture.errors[0])
        value = predicate()
        if value:
            return value
        fixture.shutdown.wait(.1)
    raise ProbeFailure(f'Timed out waiting for {label}')


def records(db, table, thread_id):
    return [json.loads(raw) for (raw,) in db.execute(
        f'SELECT payload_json FROM orchestration_v2_projection_{table} WHERE thread_id=? ORDER BY payload_json',
        (thread_id,))]


def same_model(value, expected):
    return value in {expected, slug(expected)}


def child_state(db, parent, run_id, fixture):
    children = records(db, 'subagents', parent)
    require(len(children) <= len(CHILDREN), 'Duplicate or unexpected projected native child')
    if len(children) < len(CHILDREN):
        return None
    result = {}
    parent_nodes = set()
    for child in children:
        fixture.safe(json.dumps(child))
        require(child['origin'] == 'provider_native' and child['driver'] == 'acpRegistry'
                and child['providerInstanceId'] == PROVIDER and child['runId'] == run_id,
                'Child was not projected under the actual native OHMP run')
        ref = child['nativeTaskRef']
        require(ref['strength'] == 'strong' and ref['nativeId'].startswith('omp:child:'),
                'Unexpected native child node reference')
        try:
            UUID(ref['nativeId'].removeprefix('omp:child:'))
        except ValueError:
            raise ProbeFailure('Malformed native child node UUID') from None
        parent_nodes.add(child['parentNodeId'])
        model = child.get('model')
        names = [name for name, spec in CHILDREN.items() if same_model(model, spec[1])]
        require(len(names) == 1 and names[0] not in result, 'Missing or duplicate actual child model variant')
        if not child['childThreadId']:
            return None
        child_thread, = records(db, 'threads', child['childThreadId'])
        fixture.safe(json.dumps(child_thread))
        require(child_thread['lineage']['parentThreadId'] == parent
                and child_thread['lineage']['relationshipToParent'] == 'subagent'
                and child_thread['forkedFrom']['nodeId'] == child['id'], 'Wrong child thread lineage')
        require(same_model(child_thread['modelSelection']['model'], CHILDREN[names[0]][1]),
                'Child thread inherited the root model instead of its actual variant')
        result[names[0]] = (child, child_thread)
    require(len(parent_nodes) == 1 and None not in parent_nodes, 'Children did not share one native parent run node')
    for key in ('id', 'childThreadId'):
        require(len({record[0][key] for record in result.values()}) == len(CHILDREN), 'Child identities were merged')
    require(len({record[0]['nativeTaskRef']['nativeId'] for record in result.values()}) == len(CHILDREN),
            'Native child UUIDs were reused')
    return result


def statuses(state):
    return {name: entry[0]['status'] for name, entry in state.items()} if state else {}


def histories(db, state, fixture):
    result = {}
    for name, (child, _) in state.items():
        thread_id = child['childThreadId']
        activity = records(db, 'turn_items', thread_id)
        messages = records(db, 'messages', thread_id)
        require(all(READ_LABEL.search(item['toolName']) for item in activity if item['type'] == 'dynamic_tool'),
                'A private coordination tool was recorded in the child timeline')
        serialized = json.dumps([activity, messages])
        fixture.safe(serialized)
        reads = [item for item in activity if item['type'] == 'dynamic_tool' and READ_LABEL.search(item['toolName'])]
        require(len(reads) == 1 and reads[0]['status'] == 'completed'
                and reads[0].get('input') is None and reads[0].get('output') is None,
                'Missing durable read or child history retained tool input/output')
        if name == 'Finishing':
            require(CHILD_RESULT in serialized and CHILD_RESULT in (child['result'] or ''), 'Missing sibling output in its own persisted history')
        require(child['startedAt'] and child['completedAt'], 'Missing native child lifecycle timestamps')
        result[name] = (child['id'], child['nativeTaskRef']['nativeId'], child['status'],
                        child['startedAt'], child['completedAt'], activity, messages)
    return result


def display_title(title):
    return re.sub(r'^Subagent:\s*', '', title, flags=re.I)


def cards(page, state, fixture):
    groups = page.locator(GROUP)
    if all(child['status'] in {'cancelled', 'completed', 'failed'} for child, _ in state.values()):
        worked = page.get_by_role('button', name=re.compile(r'^Worked for'))
        expect(worked).to_be_visible()
        if not groups.or_(page.locator(CARD)).first.is_visible():
            worked.click()
    # Either the built-in disclosure or direct cards, depending on timeline grouping.
    expect(groups.or_(page.locator(CARD)).first).to_be_visible()
    groups = groups.all()
    for group in groups:
        collapsed = group.locator('button[aria-expanded="false"]')
        if collapsed.count():
            collapsed.first.click()
    rows = page.locator(CARD)
    expect(rows).to_have_count(len(CHILDREN))
    found = {}
    for name, (child, thread) in state.items():
        title = display_title(child['title'] or thread['title'])
        row = rows.and_(page.get_by_role('button', name=f'Open {title}', exact=True))
        expect(row).to_have_count(1)
        expect(row).to_be_visible()
        expect(row).to_have_attribute('aria-description', UI_STATUS[child['status']])
        fixture.safe(row.inner_text())
        found[name] = row
    return found


def details(page, state, fixture, evidence):
    lineage = page.locator('[data-thread-relationships-panel]')
    if not lineage.is_visible():
        page.get_by_role('button', name='Toggle thread details panel', exact=True).click()
    expect(lineage).to_be_visible()
    for name, (_, thread) in state.items():
        title = display_title(thread['title'])
        lineage.get_by_text(title, exact=True).hover()
        tooltip = page.locator('[data-slot="tooltip-popup"]:visible').filter(has=page.get_by_text(title, exact=True))
        expect(tooltip).to_be_visible()
        expect(tooltip).to_contain_text(re.compile(re.escape(CHILDREN[name][1]), re.I))
        expect(tooltip.get_by_text(READ_LABEL, exact=True)).to_be_visible()
        fixture.safe(tooltip.inner_text())
        if evidence and name == 'Finishing':
            tooltip.screenshot(path=evidence/'native-details.png', animations='disabled')
    halted = display_title(state['Halted'][1]['title'])
    lineage.get_by_text(halted, exact=True).hover()
    stop = lineage.get_by_role('button', name=f'Stop subagent {halted}', exact=True)
    expect(stop).to_be_enabled()
    return stop


def capture(page, rows, target):
    if target is None:
        return
    rows['Halted'].scroll_into_view_if_needed()
    boxes = [row.bounding_box() for row in rows.values()]
    require(all(boxes), 'Could not capture native cards')
    x, y = min(box['x'] for box in boxes), min(box['y'] for box in boxes)
    right = max(box['x'] + box['width'] for box in boxes)
    bottom = max(box['y'] + box['height'] for box in boxes)
    page.screenshot(path=target, animations='disabled', clip={'x': x, 'y': y, 'width': right - x, 'height': bottom - y})


def run(args, root, fixture, model_port, report):
    project, home, t3 = root/'project', root/'home', root/'t3'
    agent = home/'.omp/agent'
    scratch = root/'scratch'
    installed = getattr(args, 'installed', False)
    evidence = args.evidence_dir if installed else root/'evidence' if args.evidence_dir else None
    for directory in (project, agent, t3/'userdata', scratch, *(p for p in (evidence,) if p)):
        directory.mkdir(parents=True, exist_ok=installed)
    exe = args.omp if installed else root/'omp.exe'
    if not installed:
        try:
            os.link(args.omp, exe)
        except OSError:
            shutil.copyfile(args.omp, exe)
    (project/READ_FILE).write_text(READ_BODY, encoding='utf-8')
    (agent/'models.yml').write_text(json.dumps({'providers': {'fixture': {
        'baseUrl': f'http://127.0.0.1:{model_port}/v1', 'auth': 'none', 'api': 'openai-completions',
        'models': [{'id': model, 'name': model, 'contextWindow': 32768, 'maxTokens': 4096} for model in sorted(MODELS)],
    }}}), encoding='utf-8')
    (agent/'config.yml').write_text(json.dumps({'async': {'enabled': False}, 'retry': {'enabled': False},
        'defaultThinkingLevel': 'off', 'task': {'batch': True, 'maxConcurrency': len(CHILDREN),
            'agentModelOverrides': {kind: f'{slug(model)}:off' for kind, model, _ in CHILDREN.values()}}}), encoding='utf-8')
    settings_file = t3/'userdata/settings.json'
    if not installed or not settings_file.exists():
        instances = {} if installed else {PROVIDER: {'driver': 'acpRegistry', 'displayName': 'OHMP parity fixture', 'enabled': True,
            'config': {'source': 'local', 'commandPath': str(exe), 'commandArgs': ['acp', '--no-extensions']}}}
        settings_file.write_text(json.dumps({'defaultRuntimeMode': 'full-access', 'enableAgentBrowserAccess': False,
            'storageCleanup': {'logsAfterDays': 37},
            'providerInstances': instances}), encoding='utf-8')
    env = {k: v for k, v in os.environ.items() if k.upper() in {'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC'}}
    git = shutil.which('git.exe')
    require(git, 'Windows git.exe is required for the disposable project')
    env.update(PATH=os.pathsep.join((str(args.node.parent), str(Path(git).parent), str(Path(env['SYSTEMROOT'])/'System32'))),
               HOME=str(home), USERPROFILE=str(home), APPDATA=str(home/'roaming'), LOCALAPPDATA=str(home/'local'),
               XDG_CONFIG_HOME=str(home/'config'), XDG_DATA_HOME=str(home/'data'), XDG_CACHE_HOME=str(home/'cache'),
               TMP=str(scratch), TEMP=str(scratch), PI_CODING_AGENT_DIR=str(agent), T3CODE_HOME=str(t3),
               GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, DO_NOT_TRACK='1', T3CODE_TELEMETRY_ENABLED='false',
               NO_PROXY='127.0.0.1,localhost', HTTP_PROXY='http://127.0.0.1:1', HTTPS_PROXY='http://127.0.0.1:1',
               NODE_USE_ENV_PROXY='1')
    if installed:
        env['ELECTRON_RUN_AS_NODE'] = '1'  # The installed desktop, not stock Node, can resolve server.asar.
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    origin = f'http://127.0.0.1:{port}'
    cmd = [args.node, args.server]
    with windows_job() as spawn:
        def proc(command, **kwargs):
            return spawn(command, cwd=project, env=env, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL, **kwargs)

        def cli(*words):
            with proc([*cmd, *words, '--base-dir', t3], stdout=subprocess.PIPE) as child:
                try:
                    out, _ = child.communicate(timeout=45)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.communicate(timeout=10)
                    raise ProbeFailure(f'T3 CLI timed out: {" ".join(words[:2])}') from None
                require(child.returncode == 0, f'T3 CLI failed: {" ".join(words[:2])} ({child.returncode})')
            return json.loads(out)

        init = proc([git, 'init', '-q'], stdout=subprocess.DEVNULL)
        require(init.wait(timeout=10) == 0, 'Could not initialize the isolated project')
        server = proc([*cmd, '--base-dir', t3, '--host', '127.0.0.1', '--port', str(port), '--no-browser',
                       '--auto-bootstrap-project-from-cwd', project], stdout=subprocess.DEVNULL)
        cache = t3/f'caches/{PROVIDER}.json'

        def discovered():
            try:
                # The previous desktop leaves its model cache and can leave its runtime record.
                # The CLI uses the record to locate its server. Require this process and its live environment.
                runtime = json.loads((t3/'userdata/server-runtime.json').read_bytes())
                if runtime['pid'] != server.pid or runtime['origin'] != origin:
                    return False
                listed = json.loads(cache.read_bytes())['models']
                if not {slug(model) for model in MODELS} <= {item['slug'] for item in listed}:
                    return False
                expected_id = (t3/'userdata/environment-id').read_text(encoding='utf-8').strip()
                with contextlib.closing(http.client.HTTPConnection('127.0.0.1', port, timeout=1)) as conn:
                    conn.request('GET', '/.well-known/t3/environment')
                    response = conn.getresponse()
                    return response.status == 200 and json.load(response)['environmentId'] == expected_id
            except (OSError, http.client.HTTPException, ValueError, KeyError):
                return False

        report['stage'] = 'local-provider-discovery'
        wait_for('the current server, environment and four fixture models', discovered, 55, server, fixture)
        report['stage'] = 'launch-root'
        launched = cli('thread', 'start', project, PROMPT, '--provider', PROVIDER, '--model', slug(PARENT), '--title', TITLE, '--json')
        thread_id, run_id = launched['threadId'], launched['runId']
        if installed:
            report.update(threadId=thread_id, runId=run_id)
        require(run_id, 'T3 did not launch a parent run')
        credential = cli('auth', 'pairing', 'create', '--json')['credential']
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=str(args.chromium), headless=True, env=env, timeout=WAIT_MS,
                args=['--mute-audio', '--disable-background-networking', '--proxy-server=http://127.0.0.1:1',
                      '--proxy-bypass-list=127.0.0.1;localhost',
                      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'])
            try:
                page = browser.new_page(viewport={'width': 1480, 'height': 1000}, locale='en-US', service_workers='block')
                page.set_default_timeout(WAIT_MS)
                page.set_default_navigation_timeout(WAIT_MS)
                report['stage'] = 'open-pairing-page'
                page.goto(origin + '/')
                page.get_by_placeholder('Paste a one-time token or pairing secret').fill(credential)
                page.get_by_role('button', name='Continue', exact=True).click()
                report['stage'] = 'wait-for-pairing'
                expect(page.get_by_placeholder('Paste a one-time token or pairing secret')).to_be_hidden()
                report['stage'] = 'open-root-thread'
                # Open the canonical copied-thread URL. Active CLI threads need not be
                # in the sidebar's current filter or expanded project group.
                environment_id = (t3/'userdata/environment-id').read_text(encoding='utf-8').strip()
                page.goto(f'{origin}/threads/{quote(environment_id, safe="")}/{quote(thread_id, safe="")}')
                database = (t3/'userdata/statev2.sqlite').as_uri() + '?mode=ro'
                with contextlib.closing(sqlite3.connect(database, uri=True, timeout=2)) as db:
                    exercise(page, db, thread_id, run_id, fixture, server, evidence, report)
                    previous = getattr(args, 'reopen', None)
                    if previous is not None:
                        previous_thread, previous_run = previous
                        page.goto(f'{origin}/threads/{quote(environment_id, safe="")}/{quote(previous_thread, safe="")}')
                        expect(page.get_by_text(PARENT_RESULT, exact=True)).to_be_visible()
                        old = child_state(db, previous_thread, previous_run, fixture)
                        require(statuses(old) == {name: spec[2] for name, spec in CHILDREN.items()}, 'Previous native lifecycle changed after upgrade')
                        open_completed_child(page, old, fixture, evidence/'pre-upgrade-history.png')
                        report['openedPreUpgradeChild'] = True
            finally:
                browser.close()
    return evidence


def open_completed_child(page, state, fixture, screenshot):
    terminal = cards(page, state, fixture)
    capture(page, terminal, screenshot)
    terminal['Finishing'].click()
    child_pane = page.locator('[data-side-chat-pane]').and_(page.get_by_test_id('side-thread-pane'))
    expect(child_pane).to_have_attribute('data-side-chat-pane', state['Finishing'][0]['childThreadId'])
    expect(child_pane.get_by_text(CHILD_RESULT, exact=True)).to_be_visible()


def exercise(page, db, thread_id, run_id, fixture, server, evidence, report):
    def wait(label, condition, seconds=22):
        return wait_for(label, condition, seconds, server, fixture)

    def state():
        return child_state(db, thread_id, run_id, fixture)

    def state_when(expected):
        snapshot = state()
        return snapshot if statuses(snapshot) == expected else None

    def root_status():
        rows = records(db, 'runs', thread_id)
        require(len(rows) == 1 and rows[0]['id'] == run_id and rows[0]['providerInstanceId'] == PROVIDER
                and rows[0]['modelSelection']['model'] == slug(PARENT), 'Wrong projected parent run/model')
        return rows[0]['status']

    live = {name: 'running' for name in CHILDREN}
    report['stage'] = 'simultaneous-native-running-cards'
    wait('all three children held after their own real reads', lambda: all(event.is_set() for event in fixture.held.values()))
    running = wait('three running projections', lambda: state_when(live))
    require(root_status() in ACTIVE and not fixture.cancel_observed.is_set()
            and not any(e.is_set() for e in fixture.release.values()), 'The native children were not concurrently running')
    running_rows = cards(page, running, fixture)
    capture(page, running_rows, evidence/'native-running.png' if evidence else None)

    report['stage'] = 'details-and-scoped-stop'
    stop = details(page, running, fixture, evidence)
    require(not fixture.cancel_observed.is_set() and state_when(live), 'A child stopped before the scoped UI click')
    stop.click()
    stopped_live = {**live, 'Halted': 'cancelled'}
    stopped = wait('one cancelled projection while siblings remain live', lambda: state_when(stopped_live))
    wait('the cancelled child model connection to close', fixture.cancel_observed.is_set)
    require(root_status() in ACTIVE and not any(e.is_set() for e in fixture.release.values()), 'Stop also stopped or released another run')
    stopped_rows = cards(page, stopped, fixture)
    capture(page, stopped_rows, evidence/'native-scoped-stop.png' if evidence else None)

    report['stage'] = 'failed-child-then-parent-completion'
    fixture.release['Broken'].set()
    failed_live = {**stopped_live, 'Broken': 'failed'}
    wait('one failed child with the remaining sibling still live', lambda: statuses(state()) == failed_live)
    require(root_status() in ACTIVE and not fixture.release['Finishing'].is_set(), 'Failure settled the parent or the remaining child')
    fixture.release['Finishing'].set()
    expected = {name: spec[2] for name, spec in CHILDREN.items()}
    wait('parent completion', lambda: root_status() == 'completed')
    finished = wait('all three distinct terminal projections', lambda: state_when(expected))
    expect(page.get_by_text(PARENT_RESULT, exact=True)).to_be_visible()
    cards(page, finished, fixture)
    before_reload = histories(db, finished, fixture)

    report['stage'] = 'browser-reload-and-history'
    page.reload()
    expect(page.get_by_text(PARENT_RESULT, exact=True)).to_be_visible()
    after = state()
    require(statuses(after) == expected and histories(db, after, fixture) == before_reload,
            'Reload changed child identities, terminal states, or public histories')
    open_completed_child(page, after, fixture, evidence/'native-reloaded.png' if evidence else None)
    with fixture.lock:
        counts = dict(fixture.calls)
    require(counts == {PARENT: 2, 'parity-halted': 2, 'parity-finishing': 3, 'parity-broken': 2} and not fixture.errors,
            'Unexpected fixture model turns or errors')
    report.update(stage='complete', result='pass', provider=PROVIDER, parentModel=slug(PARENT), parentStatus='completed',
                  children={name: {'model': slug(spec[1]), 'status': expected[name]} for name, spec in CHILDREN.items()},
                  modelRequests=counts, browserReload=True, stopAbortedModelRequest=True,
                  publicReadInAllChildHistories=True, privateCoordinationExcluded=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ('node', 'server', 'omp', 'chromium'):
        parser.add_argument('--' + flag, type=Path, required=True)
    parser.add_argument('--evidence-dir', type=Path, help='Write sanitized screenshots and results to a new directory')
    args = parser.parse_args()
    if os.name != 'nt':
        parser.error('This packaged probe requires Windows')
    for flag in ('node', 'server', 'omp', 'chromium'):
        path = getattr(args, flag).resolve()
        if not path.is_file():
            parser.error(f'--{flag} must be an existing file')
        setattr(args, flag, path)
    if args.evidence_dir:
        args.evidence_dir.mkdir(parents=True, exist_ok=False)
    fixture = Fixture()
    report = {'stage': 'isolated-startup', 'result': 'fail'}
    try:
        with tempfile.TemporaryDirectory(prefix='ohmp-t3-native-parity-') as tmp, \
                http.server.ThreadingHTTPServer(('127.0.0.1', 0), ModelHandler) as httpd:
            httpd.fixture = fixture
            worker = threading.Thread(target=httpd.serve_forever, daemon=True)
            worker.start()
            try:
                evidence = run(args, Path(tmp), fixture, httpd.server_port, report)
                if evidence:
                    for png in evidence.glob('*.png'):
                        shutil.copyfile(png, args.evidence_dir/png.name)
            finally:
                fixture.shutdown.set()
                for gate in fixture.release.values():
                    gate.set()
                httpd.shutdown()
                worker.join(timeout=5)
    except Exception as error:
        # Playwright call logs may contain pairing credentials. Record the failing
        # fixture line and a bounded reason category, never locator text or URLs.
        import traceback
        where = [frame for frame in traceback.extract_tb(error.__traceback__) if Path(frame.filename) == Path(__file__)]
        cause = str(error)
        known = next((tag for tag in ('strict mode violation', 'net::ERR_', 'WebSocket', 'Timeout', 'Target closed',
                                      'to be visible', 'to have count', 'to contain text', 'to have attribute')
                      if tag in cause), type(error).__name__)
        report.update(result='fail', error=cause if isinstance(error, ProbeFailure) else
                      f'{known} in {where[-1].name}:{where[-1].lineno}' if where else known)
    if args.evidence_dir:
        (args.evidence_dir/'native-parity-results.json').write_text(json.dumps(report, indent=2) + '\n', encoding='utf-8')
    if report['result'] == 'fail':
        raise SystemExit(f'FAIL [{report["stage"]}]: {report["error"]}')
    print('PASS: three native OHMP cards; live read details; one scoped Stop; sibling, failure, and parent outcomes persist after reload without private data.')


if __name__ == '__main__':
    main()
