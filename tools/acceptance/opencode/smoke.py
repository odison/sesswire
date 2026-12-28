"""Disposable Windows acceptance run for OpenCode CLI or Desktop."""

import argparse
import base64
import contextlib
import http.client
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

sys.dont_write_bytecode = True
from model import provider

REPO = Path(__file__).resolve().parents[3]
ADAPTER = REPO / 'src/adapters/opencode'
NODE = shutil.which('node.exe')
CLI = shutil.which('opencode.exe')
DESKTOP_PLUGIN = Path('rune/data/rune-opencode/plugins/sesswire-desktop')


def isolated(root):
    keep = {'COMSPEC', 'WINDIR', 'SYSTEMROOT', 'PATHEXT', 'NUMBER_OF_PROCESSORS',
            'PROCESSOR_ARCHITECTURE', 'OS', 'SYSTEMDRIVE', 'USERNAME'}
    env = {key: value for key, value in os.environ.items() if key.upper() in keep}
    env['PATH'] = os.pathsep.join([str(Path(CLI).parent), str(Path(NODE).parent),
                                   env['SYSTEMROOT'] + r'\System32', env['SYSTEMROOT']])
    for name, path in dict(USERPROFILE='home', HOME='home', LOCALAPPDATA='local', APPDATA='app',
                           TEMP='tmp', TMP='tmp', XDG_DATA_HOME='data', XDG_CONFIG_HOME='config',
                           XDG_CACHE_HOME='cache', XDG_STATE_HOME='state').items():
        (root / path).mkdir(exist_ok=True)
        env[name] = str(root / path)
    env.update(OPENCODE_SERVER_PASSWORD=secrets.token_urlsafe(32), OPENCODE_SERVER_USERNAME='opencode',
               OPENCODE_DISABLE_AUTOUPDATE='1', OPENCODE_DISABLE_MODELS_FETCH='1',
               OPENCODE_DISABLE_DEFAULT_PLUGINS='1', OPENCODE_DISABLE_LSP_DOWNLOAD='1',
               OPENCODE_DISABLE_TERMINAL_TITLE='1', TERM='xterm-256color',
               HTTP_PROXY='http://127.0.0.1:1', HTTPS_PROXY='http://127.0.0.1:1', NO_PROXY='127.0.0.1,localhost')
    work = root / 'work'
    work.mkdir()
    cli = dict(cwd=work, env=env, creationflags=subprocess.CREATE_NO_WINDOW)
    print(subprocess.check_output([CLI, '--version'], **cli).decode().strip(), flush=True)
    paths = subprocess.check_output([CLI, 'debug', 'paths'], **cli).decode().splitlines()
    paths = {key: Path(path).resolve() for key, path in (line.split(None, 1) for line in paths if line.strip())}
    assert {'config', 'db'} <= paths.keys() and all(p.is_relative_to(root) for p in paths.values()), \
        'OpenCode did not honor the disposable profile'
    return work, env, paths['config']


def checkout_plugins(config, desktop=False):
    plugin = config / 'plugins' / 'sesswire'
    plugin.mkdir(parents=True)
    for name in (('server.ts',) if desktop else ('tui.ts', 'server.ts')):
        # Keep virtual host imports in the plugin directory. Resolve the real
        # checkout modules directly, even with spaces in its path.
        source = (ADAPTER / name).read_text(encoding='utf8')
        code = re.sub(r'''(\bfrom\s+)["'](\.\.?/[^"']+)["']''',
                      lambda m: m[1] + json.dumps((ADAPTER / m[2]).resolve().as_uri()), source)
        (plugin / name).write_text(code, encoding='utf8')


@contextlib.contextmanager
def installed(root, env, config, desktop=False):
    # Run the same installation core as install.ps1 without consulting the
    # Windows user's persisted settings or real login shortcuts.
    startup = root / 'Startup'
    startup.mkdir()
    data = root / 'local/Sesswire'
    setup = {k: v for k, v in env.items() if k not in ('HTTP_PROXY', 'HTTPS_PROXY', 'OPENCODE_SERVER_PASSWORD')}
    setup['PATH'] = os.pathsep.join([env['PATH'], str(Path(shutil.which('git.exe')).parent),
                                     str(Path(env['SYSTEMROOT']) / 'System32/WindowsPowerShell/v1.0')])

    def install(*args):
        script = """
          import { install } from './src/installer/index.js'
          const [startupDirectory, ...args] = process.argv.slice(1)
          await install(args, { readUser: () => ({}), startupDirectory })
        """
        command = [NODE, '--input-type=module', '-e', script, '--', startup, '--non-interactive', *args]
        subprocess.run(command, cwd=REPO, env=setup, check=True, stdin=subprocess.DEVNULL)

    plugin = config / 'plugins/sesswire'
    window_plugin = root / DESKTOP_PLUGIN
    cli_files = {plugin / name for name in ('server.ts', 'tui.ts')}
    desktop_files = {window_plugin / name for name in ('init.js', 'plugin.toml')}
    other = config / 'plugins/other/server.ts'
    other.parent.mkdir(parents=True)
    other.write_text("import { Plugin } from '@opencode/plugin'\n"
                     "export default Plugin.define({ id: 'other', setup() {} })\n", encoding='utf8')
    existing = {p: p.read_bytes() for p in [other, config / 'opencode.json']}
    record = data / 'integrations.json'

    def registered(with_desktop):
        products = {'opencode': {'autoJoin': False}}
        if with_desktop:
            products['opencode-desktop'] = {'autoJoin': False}
        registry = json.loads(record.read_bytes())
        assert registry['products'] == products
        expected = cli_files | desktop_files if with_desktop else cli_files
        assert {Path(item['path']) for item in registry['changes']} == expected
        assert all(path.is_file() for path in expected)
        if with_desktop:
            helper = data / 'app/current/src/adapters/opencode/desktop-helper.js'
            entry = (window_plugin / 'init.js').read_text(encoding='utf8')
            assert helper.is_file() and json.dumps(str(helper), ensure_ascii=False) in entry
            assert set(window_plugin.iterdir()) == desktop_files
        else:
            assert not window_plugin.exists()
        assert all(p.read_bytes() == content for p, content in existing.items())

    def register():
        install('--products', 'opencode-desktop' if desktop else 'opencode', '--port', env['SESSWIRE_PORT'])
        registered(desktop)

    def removed():
        registry = json.loads(record.read_bytes())
        assert not registry['products'] and not registry['changes']
        assert not plugin.exists() and not window_plugin.exists()
        assert all(p.read_bytes() == content for p, content in existing.items())

    try:
        register()
        files = cli_files | desktop_files if desktop else cli_files
        first = {p: p.read_bytes() for p in [record, *files]}
        register()
        assert all(p.read_bytes() == value for p, value in first.items()), 'repeat install changed registration'
        print('PASS installer and repeat install with existing OpenCode configuration', flush=True)
        yield
        if desktop:
            install('--uninstall', 'opencode-desktop')
            registered(False)
            assert all(p.read_bytes() == first[p] for p in cli_files)
            print('PASS Desktop-only uninstall preserved both CLI entries', flush=True)
            register()
        install('--uninstall', 'opencode')
        removed()
        assert (data / 'supervisor.pid').exists()
        print('PASS removed only the installed OpenCode plugin', flush=True)
        register()
    finally:
        if (data / 'supervisor.pid').exists():
            install('--uninstall', 'all')
    removed()
    assert not (data / 'supervisor.pid').exists()
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', int(env['SESSWIRE_PORT'])))
    print('PASS reinstalled, removed all integrations and released the isolated router port', flush=True)


def ports():
    # All three listeners are loopback-only and outside the default router port.
    with contextlib.ExitStack() as stack:
        result = []
        while len(result) < 3:
            sock = stack.enter_context(socket.socket())
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
            if port > 10080 and port != 43129:
                result.append(port)
        return result


def request(port, path, auth, body=None):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        conn.request('GET' if body is None else 'POST', path, None if body is None else json.dumps(body),
                     {'Content-Type': 'application/json', 'Authorization': auth})
        response = conn.getresponse()
        assert response.status == 200, f'{path} returned HTTP {response.status}'
        return json.loads(response.read())
    finally:
        conn.close()


def wait(description, check, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(.1)
    raise TimeoutError(description)


@contextlib.contextmanager
def process(command, work, env, ready):
    child = subprocess.Popen(command, cwd=work, env=env, stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        def started():
            assert child.poll() is None, f'{command[0]} stopped during startup'
            try:
                return ready()
            except OSError:
                return False
        wait(f'{command[0]} startup', started)
        yield
    finally:
        if child.poll() is None:
            child.terminate()
        child.wait(timeout=10)


@contextlib.contextmanager
def window(work, env, url, sid):
    from winpty import PtyProcess

    terminal = PtyProcess.spawn([CLI, '--server', url, '--session', sid], cwd=str(work),
                                env=env, dimensions=(42, 160))

    def drain():
        try:
            while terminal.read(16384):
                pass
        except (EOFError, OSError):
            pass

    threading.Thread(target=drain, daemon=True).start()
    try:
        yield terminal
    finally:
        # Real interactive exit. Never submit a user prompt by typing into the PTY.
        try:
            for _ in range(2):
                if terminal.isalive():
                    terminal.write('\x03')
                    time.sleep(.23)
            wait('TUI did not exit normally', lambda: not terminal.isalive(), 5)
        finally:
            terminal.close(force=True)


def generate_desktop(plugin, env):
    generate = """
        import { writeDesktopPlugin } from './src/adapters/opencode/desktop-plugin.js'
        await writeDesktopPlugin(process.argv[1])
    """
    subprocess.run([NODE, '--input-type=module', '-e', generate, '--', plugin], check=True, cwd=REPO,
                   env=env, stdin=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW)


@contextlib.contextmanager
def desktop_window(work, env, url, sid):
    # Each headless Drive host owns its own plugin VMs, tabs and app database.
    root = work.parent / uuid.uuid4().hex
    plugins = root / 'plugins'
    # The test driver can only operate tabs in the disposable workspace. It
    # never performs an RPC, queues a prompt or calls the Sesswire adapter.
    driver = plugins / 'driver'
    driver.mkdir(parents=True)
    (driver / 'plugin.toml').write_text('id = "sw-tab-driver"\nname = "Test tabs"\nversion = "0.0.1"\n'
                                        'contract = "1.22"\nentry = "init.js"\ncapabilities = ["workspace-write"]\n')
    source = Path(__file__).with_name('tabs.js').read_text(encoding='utf8')
    (driver / 'init.js').write_text(source.replace('DRIVER_ID', json.dumps(root.name)), encoding='utf8')
    ready = work / (root.name + '.ready')
    if 'RUNE_DIRS_ROOT' in env:
        import discovery
        # Copy only the installer output into each fresh profile. The driver
        # is the only development plugin. Trust is never copied between runs.
        destination = root / DESKTOP_PLUGIN
        destination.mkdir(parents=True)
        for name in ('init.js', 'plugin.toml'):
            shutil.copyfile(work.parent / DESKTOP_PLUGIN / name, destination / name)
        host = discovery.drive(root, work, env, url, plugins)
    else:
        generate_desktop(plugins / 'sesswire', env)
        (root / 'sw.json').write_text(json.dumps({'endpoints': {'ui': f'ws://127.0.0.1:{ports()[0]}'},
                                                  'display': {'scale': 1}}))
        options = dict(env, OPENCODE_DRIVE='sw', DRIVE_REGISTRY_DIR=str(root), RUNE_DIRS_ROOT=str(root / 'rune'))
        exe = Path(os.environ['LOCALAPPDATA']) / 'Programs/@opencode-aidesktop/opencode-desktop.exe'
        command = [exe, '--server', url, '--directory', work, '--plugin-dir', plugins, '--plugin-index']
        host = process(command, work, options, ready.exists)

    def tabs(action, target=None):
        key = uuid.uuid4().hex
        path = work / (root.name + '.json')
        temp = path.with_suffix('.tmp')
        temp.write_text(json.dumps({'key': key, 'action': action, 'target': target}))
        temp.replace(path)
        result = work / (key + '.json')
        wait(f'Desktop tab {action}', result.exists)
        return json.loads(result.read_bytes())

    with host:
        wait('Desktop test driver', ready.exists)
        print('OpenCode Desktop Drive', ready.read_text().strip(), flush=True)
        assert tabs('open', sid)['active'] == sid
        yield tabs


def exercise(work, env, url, api, view, model, desktop=False):
    open_window = desktop_window if desktop else window

    def until(label, check):
        def guarded():
            if model.failure:
                raise model.failure
            return check()
        return wait(label, guarded, 25)

    def create(name):
        return api('/api/session', {'title': 'Sesswire ' + name,
                                    'model': {'id': 'mock', 'providerID': 'local'}})['id']

    def call(sid, name, **params):
        key = uuid.uuid4().hex
        text = f'SW-CALL {key} sesswire_{name} ' + json.dumps(params)
        receipt = api(f'/api/session/{sid}/prompt', {'text': text, 'delivery': 'queue'})
        assert receipt['sessionID'] == sid
        return until('tool result for ' + name, lambda: model.results.get(key))

    def observed(count):
        rows = view()['sessions']
        assert all(row['product'] == 'opencode' for row in rows) and len(rows) <= count
        if desktop:
            assert all(row['displayName'] == 'OpenCode Desktop' and Path(row['projectPath']) == work for row in rows)
        return len(rows) == count and all(row['online'] for row in rows)

    def session(code):
        return next(row for row in view()['sessions'] if row['shortcode'] == code)

    def join(sid, count):
        until('new window did not attach', lambda: observed(count))
        identity = call(sid, 'identity')
        assert identity['online'] and not identity['joined'], 'unexpected automatic join'
        joined = call(sid, 'join')
        code = joined['shortcode']
        assert joined['joined'] and code == identity['shortcode'] and session(code)['joined']
        print('PASS explicit join', code, flush=True)
        return code

    def message(mid):
        return next(m for m in view()['messages'] if m['id'] == mid)

    def send(sid, target):
        marker = uuid.uuid4().hex
        sent = call(sid, 'send', target=target, body='PING ' + marker)
        assert sent['accepted'] and sent['recipientCount'] == 1
        return marker, sent['messageId']

    def exchange(marker, ping_id, sender, receiver):
        ping, pong = 'PING ' + marker, 'PONG ' + marker
        reply = until('no linked reply tool result', lambda: model.results.get('reply_' + marker))
        assert reply['accepted'] and reply['replyTo'] == ping_id
        pong_id = reply['messageId']
        until('PONG did not reach the sender model', lambda: pong in model.received)
        assert model.received[ping] == (ping_id, sender, None)
        assert model.received[pong] == (pong_id, receiver, ping_id)
        for mid, body, source, target, parent in [(ping_id, ping, sender, receiver, None),
                                                  (pong_id, pong, receiver, sender, ping_id)]:
            def accepted():
                record = message(mid)
                assert (record['body'], record['senderShortcode'], record['replyTo']) == (body, source, parent)
                delivery, = record['deliveries']
                assert delivery['recipientShortcode'] == target
                if delivery['state'] == 'unknown' and delivery['detail'] in ('handoff-prepared', 'native-dispatch-started'):
                    return False
                assert delivery['state'] in ('pending', 'accepted'), delivery['state']
                return delivery['state'] == 'accepted' and delivery['attemptCount'] == 1
            until('native queue acknowledgement', accepted)
            for sid, shortcode in [(a, first), (b, second)]:
                history = api(f'/api/session/{sid}/message')
                copies = [m for m in history if m['type'] == 'user' and f'[Sesswire message {mid} ' in m['text']]
                assert len(copies) == (shortcode == target), 'duplicate or misdirected native message'
                if copies:
                    assert body in copies[0]['text']
        print('PASS', sender, '->', receiver, 'PING', ping_id, 'linked PONG', pong_id, flush=True)

    assert not view()['sessions'], 'service alone attached a session'
    # A one-shot run has a real native session ID and tools but no window binding.
    command = [CLI, 'run', '--server', url, '--model', 'local/mock', '--title', 'Sesswire one-shot',
               '--format', 'json', 'SW-CALL oneshot sesswire_join {}']
    output = subprocess.check_output(command, cwd=work, env=env, stdin=subprocess.DEVNULL,
                                     creationflags=subprocess.CREATE_NO_WINDOW, timeout=30)
    events = [json.loads(line) for line in output.splitlines() if line.strip()]
    tool, = [event['part'] for event in events if event['type'] == 'tool_use']
    assert tool['tool'] == 'sesswire_join' and tool['state']['status'] == 'error'
    assert tool['state']['error'] == 'opencode-no-open-window'
    assert model.results['oneshot']['error']['message'] == tool['state']['error']
    assert view()['counts']['sessions'] == 0, 'one-shot run acquired a router identity'
    print('PASS one-shot join refused without creating a router identity', flush=True)

    a, b = create('A'), create('B')
    with open_window(work, env, url, a) as tabs:
        first = join(a, 1)
        with open_window(work, env, url, b):
            second = join(b, 2)
            assert first != second
            original = session(second)['address']
            # This nickname and its two holders exist only on the disposable node.
            nick = 'sw-' + uuid.uuid4().hex
            assert call(a, 'rename', nickname=nick)['nickname'] == nick
            given = call(a, 'transfer_nickname', recipient=second)
            assert (given['nickname'], given['holder'], given['recipient']) == (nick, first, second)
            entry, = call(a, 'directory', shortcode=second)['sessions']
            assert entry['address'] == original and entry['nickname'] == nick
            assert session(first).get('nickname') is None
            # Keep B inside its own model request. Its original turn must
            # remain active while the adapter reports native queue acceptance.
            api(f'/api/session/{b}/prompt', {'text': 'SW-HOLD', 'delivery': 'queue'})
            try:
                until('receiver did not start the busy turn', model.busy.is_set)
                marker, mid = send(a, second)
                until('no queue acknowledgement while busy',
                      lambda: message(mid)['deliveries'][0]['state'] == 'accepted')
                queued, = api(f'/api/session/{b}/inbox')
                assert queued['delivery'] == 'queue' and queued['sessionID'] == b
                assert f'[Sesswire message {mid} ' in queued['payload']['text']
                assert 'PING ' + marker not in model.received
            finally:
                model.release.set()
            exchange(marker, mid, first, second)
            print('PASS native queue retained PING while busy', flush=True)
            status = call(a, 'status', message_id=mid)
            delivery, = status['deliveries']
            assert status['id'] == mid and delivery['recipientAddress'] == original
            assert delivery['state'] == 'accepted' and delivery['attemptCount'] == 1
            print('PASS rename, nickname transfer, directory and status', flush=True)
            exchange(*send(b, first), second, first)

        until('closed window stayed online', lambda: not session(second)['online'])
        assert session(second)['joined'] and session(first)['online']
        marker, mid = send(a, second)
        time.sleep(1.3)  # Keep the real service alive for at least one adapter poll.
        assert not session(second)['online']
        pending, = message(mid)['deliveries']
        assert pending['state'] == 'pending' and pending['attemptCount'] == 0
        assert marker not in json.dumps(api(f'/api/session/{b}/inbox'))
        assert marker not in json.dumps(api(f'/api/session/{b}/message'))
        print('PASS receiver offline, service alive, zero attempts', mid, flush=True)

        if desktop:
            # Resume B as the focused tab of A's still-running Desktop host.
            assert tabs('open', b)['active'] == b
        with contextlib.nullcontext() if desktop else window(work, env, url, b):
            until('reopened window did not resume', lambda: observed(2))
            assert session(second)['address'] == original and session(second)['joined']
            exchange(marker, mid, first, second)
            identity = call(b, 'identity')
            assert identity['shortcode'] == second and identity['joined']
            if desktop:
                exchange(*send(b, first), second, first)
                state = tabs('check')
                assert state['active'] == b and set(state['sessions']) == {a, b}
                assert tabs('close', a)['sessions'] == [b]
                until('closed background tab stayed online', lambda: not session(first)['online'])
                assert session(second)['online'] and session(first)['joined']
                assert call(a, 'identity')['error']['message'] == 'opencode-no-open-window'
                assert tabs('open', a)['active'] == a
                until('reopened tab did not resume', lambda: observed(2))
                assert call(a, 'identity')['shortcode'] == first
                print('PASS Desktop background delivery, tab close and reopen', flush=True)
            assert not call(b, 'leave')['joined'] and not session(second)['joined']
            assert not call(a, 'leave')['joined'] and not session(first)['joined']
            print('PASS resumed original shortcode and explicit leave', second, flush=True)
    until('remaining window stayed online', lambda: not any(s['online'] for s in view()['sessions']))
    assert len(view()['messages']) == len(model.received) == (8 if desktop else 6)


def run(root, installer, desktop=False):
    work, env, config = isolated(root)
    config.mkdir(parents=True, exist_ok=True)
    if not installer:
        checkout_plugins(config, desktop)
    elif desktop:
        import discovery
        env['RUNE_DIRS_ROOT'] = str(root / 'rune')
    router, service, model_port = ports()
    env.update(SESSWIRE_URL=f'http://127.0.0.1:{router}', SESSWIRE_NAMESPACE='opencode-test',
               SESSWIRE_PORT=str(router))
    console = root / 'local/Sesswire/console.token'
    url = f'http://127.0.0.1:{service}'
    auth = 'Basic ' + base64.b64encode(('opencode:' + env['OPENCODE_SERVER_PASSWORD']).encode()).decode()

    def api(path, body=None):
        return request(service, path, auth, body)['data']

    def view():
        return request(router, '/v1/observe', 'Bearer ' + console.read_text().strip(),
                       {'sessionLimit': 10, 'messageLimit': 20, 'messageId': None})

    router_process = installed(root, env, config, desktop) if installer else process(
        [NODE, str(REPO / 'src/runtime/main.js')], work, env, view)
    with provider(model_port, config) as model, router_process, \
         process([CLI, 'serve', '--hostname', '127.0.0.1', '--port', str(service)], work, env,
                 lambda: request(service, '/openapi.json', auth)['paths']):
        if installer and desktop:
            with discovery.drive(root, work, env, url):
                print('PASS ordinary installer discovery without development plugins or approval', flush=True)
        exercise(work, env, url, api, view, model, desktop)


if __name__ == '__main__':
    if not __debug__ or not CLI or not NODE or os.name != 'nt':
        raise SystemExit('Requires Windows, node.exe, opencode.exe and Python with assertions enabled')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--installer', action='store_true', help='Install and remove the plugins from a clean checkout')
    parser.add_argument('--desktop', action='store_true', help='Use the native Desktop runtime in headless Drive mode')
    args = parser.parse_args()
    if args.installer and not shutil.which('git.exe'):
        raise SystemExit('Installer acceptance requires Git on PATH')
    with tempfile.TemporaryDirectory(prefix='sesswire-opencode-') as directory:
        run(Path(directory).resolve(), args.installer, args.desktop)
