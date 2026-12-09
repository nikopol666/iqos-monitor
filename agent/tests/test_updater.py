"""Version comparison and the source/exe guard of the self-updater."""
from iqos_agent.updater import parse_version, is_newer, current_exe, check_and_apply

assert parse_version("v0.1.7") == (0, 1, 7)
assert parse_version("0.1.7-3-gabcdef") == (0, 1, 7)
assert parse_version("0.0.0-dev") == (0, 0, 0)
assert parse_version("garbage") == ()
assert is_newer("v0.1.7", "0.1.6")
assert is_newer("v0.2.0", "0.1.9-5-g123")
assert not is_newer("v0.1.6", "0.1.6")
assert not is_newer("v0.1.5", "0.1.6")
assert not is_newer("garbage", "0.1.6")
assert not is_newer("v0.1.7", "")
# Running from source never updates.
assert current_exe() is None
assert check_and_apply(force=True) == "source"
print("UPDATER VERSION LOGIC: PASSED")

# The swap helper: a hidden console (no DETACHED_PROCESS, which made the
# tasklist | find wait loop hang forever) and plain CRLF lines.
import tempfile
from pathlib import Path
from unittest import mock

from iqos_agent import updater

with tempfile.TemporaryDirectory() as tmp, mock.patch.object(updater.subprocess, "Popen") as popen, \
        mock.patch.object(updater.tempfile, "gettempdir", return_value=tmp):
    updater.stage_and_restart(Path(tmp) / "IQOS-Agent.update.exe", Path(tmp) / "IQOS-Agent.exe")
    assert not popen.call_args.kwargs["creationflags"] & 0x00000008, "DETACHED_PROCESS leaves cmd without a console"
    data = (Path(tmp) / "iqos-agent-update.cmd").read_bytes()
    assert b"\r\r\n" not in data and data.count(b"\r\n") == data.count(b"\n")
print("UPDATER SWAP HELPER: PASSED")
