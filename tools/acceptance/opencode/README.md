# OpenCode CLI and Desktop native acceptance

From the repository root on Windows, run this command after installing the repository dependencies.

```powershell
python tools/acceptance/opencode/smoke.py
```

Use Python with assertions enabled and the `pywinpty` package installed. Put `node.exe` and `opencode.exe` on PATH. The verified combination is Node 24.14.0, Python 3.12.4, pywinpty 2.0.10 and OpenCode 2.5.1. This test runs separately from `npm test`.

The script creates a temporary Windows profile, verifies the OpenCode data paths, and loads [both plugin entry points](../../../src/adapters/opencode/) into that profile with their relative imports resolved to this checkout. The router, OpenCode service and scripted model use separate random loopback ports. The script launches real OpenCode windows in pseudoterminals, sends test prompts through the native API and reads the router through its observation API. The local model returns scripted tool calls. No provider account, installed Sesswire service or production session is needed. On exit, the test stops its processes and removes its temporary directory.

## Test the Windows Desktop runtime

Use OpenCode Desktop 2.6.7 at `%LOCALAPPDATA%\Programs\@opencode-aidesktop\opencode-desktop.exe` and the matching CLI on PATH. This mode needs no pseudoterminal package.

```powershell
python tools/acceptance/opencode/smoke.py --desktop
```

The script starts an isolated local OpenCode service with `opencode serve` before launching two real Desktop processes in headless Drive mode. Whether Desktop can start the service automatically remains unverified. Each process has a separate temporary application profile, a generated window plugin and a [test driver](tabs.js) that operates native tabs. Both connect to the same service with only the server side of the CLI integration installed.

The script terminates the second process, confirms its session is offline and reopens it as the foreground tab in the first process. It checks that the background tab receives a message and replies exactly once, with the same foreground tab active before and after the exchange. It does not continuously monitor input focus. The script also verifies that the background session rejects tool calls after its tab closes and recovers its original shortcode on reopen.

The delivery test uses a development plugin directory. Run the following separate check for ordinary plugin discovery and the permission prompt.

### Check the Desktop permission prompt

Use a temporary Python environment with `websocket-client` 1.8.0. This check uses the same Windows Desktop and CLI builds as the delivery test.

```powershell
$venv = Join-Path $env:TEMP ("sw-discovery-" + [guid]::NewGuid().ToString('N'))
python -m venv $venv
$python = Join-Path $venv 'Scripts\python.exe'
& $python -m pip install --no-cache-dir websocket-client==1.8.0
& $python -B tools/acceptance/opencode/discovery.py
```

The script places the generated plugin in the temporary Drive profile's installed plugins folder and launches Desktop without `--plugin-dir` or `--plugin-index`. It reads the native UI snapshot and checks the Sesswire source path, the exact permissions (`process` and `server-write`), both buttons and initial focus on the option to defer. It selects neither button. The temporary profile is removed on exit. The virtual environment remains under `$venv` for repeat runs.

This check stops before authorization. Enabling a plugin in a visible Desktop window requires a separate manual test.

## Test the Windows installer

Run the following command in a clean Git checkout with Git and npm on PATH. Allow time for the installer's own `npm ci` and `npm test`.

```powershell
python tools/acceptance/opencode/smoke.py --installer
```

This mode calls the installation core used by `install.ps1` with a disposable startup directory and an empty set of user-level routing overrides. The installer supplies the plugins and starts a temporary supervisor. The test checks repeat installation, explicit joining and the exchanges below, then removes OpenCode, reinstalls it and uninstalls all integrations. It verifies that the original OpenCode settings and a separate plugin remain byte-for-byte intact and that the router port is released.

### Include Desktop in the Windows installer test

Use the temporary Python environment from [the permission check](#check-the-desktop-permission-prompt). This test **enables the installed Sesswire plugin in two disposable Drive profiles**. To check discovery alone without activating anything, run `discovery.py` instead.

```powershell
& $python -B tools/acceptance/opencode/smoke.py --desktop --installer
```

The test requests only `opencode-desktop`. It verifies that the installer registers both Desktop and CLI with automatic joining off, points the helper at `app/current` and keeps the same files and registration on repeat installation. A first launch with the ordinary plugin folder checks the permission dialog and exits without approving it.

Each delivery window gets its own clean profile and a byte-for-byte copy of the two installed Desktop files in the ordinary plugin folder. Drive checks the source, permissions and default focus before selecting Enable in the native dialog. Only the test tab driver uses a development plugin directory. The script exercises the Desktop exchanges above, verifies that removing Desktop alone preserves both CLI entries, reinstalls Desktop, and checks that removing OpenCode removes both integrations. It never copies a trust database or changes an existing Desktop profile.

## Expected results

- A one-shot `opencode run` completes before any window opens. Both the CLI and the scripted model report `opencode-no-open-window` for `sesswire_join`. The router still has zero sessions.
- Two distinct root sessions appear online and initially unjoined. Each window explicitly joins. All nine tools execute, including nickname transfer between the two disposable sessions, directory lookup and delivery status.
- The scripted model holds B's current turn open while A sends a PING. The test checks the queued item in B's native inbox before releasing the turn. B replies using the message ID it received. The test also sends a PING in the opposite direction.
- Closing B leaves its membership intact. With the OpenCode service still running, the next PING remains pending with zero attempts and appears in neither B's inbox nor its transcript. Reopening B keeps its address and shortcode and delivers that message once. Both sessions explicitly leave.
- For each exchange the script prints the PING and linked PONG IDs. It checks sender and recipient identities, the original reply link, one accepted attempt per message and a single matching envelope in the intended native transcript. Failures exit with a nonzero status.

Hosted models, network peers and simultaneous ownership of the same session need separate coverage.
