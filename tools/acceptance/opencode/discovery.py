"""Check the installed-plugin trust dialog without enabling the plugin."""

import base64
import contextlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import websocket

sys.dont_write_bytecode = True
import smoke


def check_dialog(connection, plugin, *, enable=False):
    def request(method, **params):
        connection.send(json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}))
        reply = json.loads(connection.recv())
        assert reply.get('id') == 1 and 'result' in reply, f'Drive rejected {method}'
        return reply['result']

    hello = request('simulation.handshake', client={'name': 'sesswire', 'version': '1'},
                    expectedRole='ui', offeredVersions=[1], requiredCapabilities=['ui.snapshot'])
    assert hello['server']['name'] == 'opencode-rune'
    print('OpenCode Desktop Drive', hello['server']['version'], flush=True)

    def dialog():
        nodes = {node['id']: node for node in request('ui.snapshot')['nodes']}
        return nodes if 'plugin-trust-card' in nodes else None

    nodes = smoke.wait('Sesswire trust dialog', dialog)
    card = nodes['plugin-trust-card']
    assert card['role'] == 'dialog' and 'Sesswire' in card['label']
    assert any(node.get('parent') == 'plugin-trust-source' and node.get('label') == str(plugin)
               for node in nodes.values()), 'unexpected installed plugin source'
    assert {key for key in nodes if key.startswith('plugin-trust-cap-')} == {
        'plugin-trust-cap-process', 'plugin-trust-cap-server-write'}
    assert nodes['plugin-trust-enable']['role'] == nodes['plugin-trust-later']['role'] == 'button'
    assert nodes['plugin-trust-later']['focused'] and not nodes['plugin-trust-enable'].get('focused')
    print('PASS discovered installed Sesswire, process + server-write, deferred by default', flush=True)
    if enable:
        # Only called for the installer fixture's disposable copies. Never
        # edit the trust store, reuse a real profile or accept another plugin.
        request('ui.click', target=nodes['plugin-trust-enable']['element'], x=0, y=0,
                semantic={'id': 'plugin-trust-enable'})
        smoke.wait('Desktop permission prompt did not close', lambda: not dialog())
        print('PASS enabled the installed plugin in a disposable Drive window', flush=True)


@contextlib.contextmanager
def drive(root, work, env, server, driver=None):
    plugin = root / smoke.DESKTOP_PLUGIN
    assert plugin.resolve().is_relative_to(work.parent.resolve())
    url = f'ws://127.0.0.1:{smoke.ports()[0]}'
    (root / 'sw.json').write_text(json.dumps({'endpoints': {'ui': url}, 'display': {'scale': 1}}))
    env = dict(env, OPENCODE_DRIVE='sw', DRIVE_REGISTRY_DIR=str(root), RUNE_DIRS_ROOT=str(root / 'rune'))
    exe = Path(os.environ['LOCALAPPDATA']) / 'Programs/@opencode-aidesktop/opencode-desktop.exe'
    desktop = [exe, '--server', server, '--directory', work]
    if driver:
        assert list(driver.iterdir()) == [driver / 'driver']
        desktop.extend(['--plugin-dir', driver])

    ws = None

    def connect():
        nonlocal ws
        # The native Drive endpoint accepts loopback clients without a browser Origin.
        ws = websocket.create_connection(url, timeout=5, suppress_origin=True, http_no_proxy=['127.0.0.1'])
        return ws

    with smoke.process(desktop, work, env, connect):
        with contextlib.closing(ws):
            check_dialog(ws, plugin, enable=driver is not None)
        yield


def run(root):
    work, env, _ = smoke.isolated(root)
    service, unused, _ = smoke.ports()
    env.update(SESSWIRE_URL=f'http://127.0.0.1:{unused}', SESSWIRE_PORT=str(unused))
    smoke.generate_desktop(root / smoke.DESKTOP_PLUGIN, env)
    serve = [smoke.CLI, 'serve', '--hostname', '127.0.0.1', '--port', str(service)]
    auth = 'Basic ' + base64.b64encode(('opencode:' + env['OPENCODE_SERVER_PASSWORD']).encode()).decode()
    with smoke.process(serve, work, env, lambda: smoke.request(service, '/openapi.json', auth)['paths']), \
         drive(root, work, env, f'http://127.0.0.1:{service}'):
        print('PASS no action taken')


if __name__ == '__main__':
    if not __debug__ or not smoke.CLI or not smoke.NODE or os.name != 'nt':
        raise SystemExit('Requires Windows, node.exe, opencode.exe and Python with assertions enabled')
    with tempfile.TemporaryDirectory(prefix='sesswire-discovery-') as directory:
        run(Path(directory).resolve())
