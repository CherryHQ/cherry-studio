"""Run as a non-root user with hidepid=1 and a foreign PID 1."""

import json
import os
import socket
import subprocess
import sys
import uuid


def check_scope(helper):
    with socket.create_server(("127.0.0.1", 0)) as server:
        server.settimeout(3)
        port = str(server.getsockname()[1])
        command = [helper, port, str(uuid.uuid4()), "pipe", "--", "/bin/true"]
        with subprocess.Popen(command) as supervisor:
            try:
                peer, _ = server.accept()
                with peer:
                    peer.settimeout(3)
                    with peer.makefile() as events:
                        assert json.loads(events.readline())["event"] == "ready"
                        peer.sendall(b"S")
                        for expected in ("running", "exit", "empty"):
                            assert json.loads(events.readline())["event"] == expected
                assert supervisor.wait(timeout=3) == 0
            finally:
                if supervisor.poll() is None:
                    supervisor.kill()


if __name__ == "__main__":
    assert "1" in os.listdir("/proc")
    try:
        with open("/proc/1/stat"):
            raise RuntimeError("Expected an unreadable foreign PID")
    except PermissionError:
        assert os.getsid(1) != os.getsid(0)
    for _ in range(5):
        check_scope(sys.argv[1])
