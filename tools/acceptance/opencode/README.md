# OpenCode CLI native acceptance

From the repository root on Windows, run this command after installing the repository dependencies.

```powershell
python tools/acceptance/opencode/smoke.py
```

Use Python with assertions enabled and the `pywinpty` package installed. Put `node.exe` and `opencode.exe` on PATH. The verified combination is Node 24.14.0, Python 3.12.4, pywinpty 2.0.10 and OpenCode 2.5.1. This test runs separately from `npm test`.

The script creates a temporary Windows profile, verifies the OpenCode data paths, and loads [both plugin entry points](../../../src/adapters/opencode/) into that profile with their relative imports resolved to this checkout. The router, OpenCode service and scripted model use separate random loopback ports. The script launches real OpenCode windows in pseudoterminals, sends test prompts through the native API and reads the router through its observation API. The local model returns scripted tool calls. No provider account, installed Sesswire service or production session is needed. On exit, the test stops its processes and removes its temporary directory.

## Expected results

- A one-shot `opencode run` completes before any TUI opens. Both the CLI and the scripted model report `opencode-no-open-window` for `sesswire_join`. The router still has zero sessions.
- Two distinct root sessions appear online and initially unjoined. Each window explicitly joins. All nine tools execute, including nickname transfer between the two disposable sessions, directory lookup and delivery status.
- The scripted model holds B's current turn open while A sends a PING. The test checks the queued item in B's native inbox before releasing the turn. B replies using the message ID it received. The test also sends a PING in the opposite direction.
- Closing B leaves its membership intact. With the OpenCode service still running, the next PING remains pending with zero attempts and appears in neither B's inbox nor its transcript. Reopening B keeps its address and shortcode and delivers that message once. Both sessions explicitly leave.
- For each exchange the script prints the PING and linked PONG IDs. It checks sender and recipient identities, the original reply link, one accepted attempt per message and a single matching envelope in the intended native transcript. Failures exit with a nonzero status.

These checks cover the checkout plugin and a scripted local model. Installer behavior, hosted models, network peers and simultaneous ownership of the same session need separate coverage.
