"""Run one installer in a controlling terminal with a bounded lifetime."""

import errno
import os
import pty
import signal
import sys


def timeout(*_):
    raise TimeoutError("Installer did not exit")


answer, *command = sys.argv[1:]
pid, master = pty.fork()
if pid == 0:
    if answer == "pipe":
        reader, writer = os.pipe()
        os.write(writer, b"yes\n")
        os.close(writer)
        os.dup2(reader, 0)
    os.execvp(command[0], command)

signal.signal(signal.SIGALRM, timeout)
signal.alarm(25 if command[0] != "bash" else 8)
try:
    output = b""
    while True:
        try:
            chunk = os.read(master, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        output += chunk
        if answer and answer != "pipe" and b"[y/N]" in output:
            os.write(master, answer.encode())
            answer = None
    status = os.waitpid(pid, 0)[1]
except BaseException:
    os.killpg(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    raise
finally:
    signal.alarm(0)
    os.close(master)
print(output.decode(), end="")
code = os.waitstatus_to_exitcode(status)
sys.exit(128 - code if code < 0 else code)
