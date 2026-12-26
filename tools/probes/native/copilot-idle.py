"""Windows PTY driver for copilot-idle.mjs. Requires pywinpty."""

import os
import re
import sys
import threading
import time
from pathlib import Path

from winpty import PtyProcess


def main():
    work = Path.cwd()
    if (os.getenv("COPILOT_OFFLINE") != "true" or work.name != "work"
            or not work.parent.name.startswith("sesswire-copilot-idle-")
            or Path(os.getenv("COPILOT_HOME", "")) != work.parent / "profile"):
        sys.exit("Run node tools/probes/native/copilot-idle.mjs from the checkout")
    terminal = PtyProcess.spawn(sys.argv[1:], dimensions=(42, 180))
    output = []

    def read():
        try:
            while True:
                output.append(terminal.read(8192))
        except (EOFError, OSError):
            pass

    threading.Thread(target=read, daemon=True).start()
    try:
        trusted = False
        idle = False
        deadline = time.monotonic() + 30
        while terminal.isalive() and time.monotonic() < deadline:
            time.sleep(0.1)
            text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", "".join(output))
            if not trusted and "Do you trust the files in this folder?" in text:
                # Select the one-session option only for this disposable directory.
                if str(work) in text and "❯ 1. Yes" in text:
                    terminal.write("\r")
                    trusted = True
            if not idle and "SESSWIRE_JOIN_COMPLETE" in text:
                # Do not type again until the unsolicited message has been processed.
                time.sleep(3)
                print("idle", flush=True)
                idle = True
            if idle and "SESSWIRE_REPLY_COMPLETE" in text:
                terminal.write("/exit")
                time.sleep(0.4)
                terminal.write("\r")
                break
        else:
            raise RuntimeError("Copilot did not complete the interactive exchange")

        deadline = time.monotonic() + 5
        while terminal.isalive() and time.monotonic() < deadline:
            time.sleep(0.02)
        if terminal.isalive() or terminal.exitstatus != 0:
            raise RuntimeError("Copilot did not exit cleanly")
        print("exited", flush=True)
    finally:
        terminal.close(force=True)


if __name__ == "__main__":
    main()
