"""A device whose archive index went down (archive reset) must not kill the device worker.

Before the fix sync_recent's RuntimeError escaped DeviceWorker.run(): the thread
ended, the manager started a new worker 2 s later, which posted another snapshot
and died again - an endless reconnect loop with no live data for that device.
Synthetic device, no USB and no real captures.
"""
import threading
import time
from types import SimpleNamespace

import iqos_agent.worker as worker_mod
from iqos_agent.core import Reply
from iqos_agent.worker import AgentStatus, DeviceWorker
from tests.fakeserver import FakeServer

SERIAL = 'RESETDEV000001'


class FakeDevice:
    next_idx = 40  # the server acknowledged 100 earlier: the archive went down

    def __init__(self, info):
        self.reads = []

    def next_index(self):
        return FakeDevice.next_idx

    def read(self, idx):
        self.reads.append(idx)
        return Reply('empty', b'')

    def close(self):
        pass


class Client(FakeServer):
    def __init__(self):
        super().__init__()
        self.snapshots = 0
        self.live = 0

    def post_snapshot(self, serial, snapshot):
        self.snapshots += 1
        return {'ok': True}

    def post_live(self, serial, live):
        self.live += 1
        return {'ok': True}

    def post_job(self, job_id, **patch):
        return {'ok': True}


def fake_live(dev):
    return {'battery': 50, 'stick_state': '00', 'lifetime_sticks': 1, 'statuses': {}, 'read_at_utc': ''}


_saved = (worker_mod.IQOSDevice, worker_mod.read_snapshot, worker_mod.read_live, worker_mod.ARCHIVE_POLL_INTERVAL)
worker_mod.IQOSDevice = FakeDevice
worker_mod.read_snapshot = lambda dev: {'values': {'model': '42PT'}}
worker_mod.read_live = fake_live
worker_mod.ARCHIVE_POLL_INTERVAL = 0.05

client = Client()
client.acked[SERIAL] = 100
cfg = SimpleNamespace(read_delay=0.0, recent_months=3, live_interval=0.02)
status = AgentStatus()
stop = threading.Event()
w = DeviceWorker({'serial_number': SERIAL}, cfg, client, status, stop)
w.start()
time.sleep(0.6)
alive = w.is_alive()
live_before = client.live
time.sleep(0.2)
stop.set()
w.join(2)
worker_mod.IQOSDevice, worker_mod.read_snapshot, worker_mod.read_live, worker_mod.ARCHIVE_POLL_INTERVAL = _saved

assert alive, 'worker thread died on an archive reset (manager would restart it in a loop)'
assert client.live > live_before, 'live data must keep flowing after the archive reset'
assert client.snapshots == 1, client.snapshots
err = status.snapshot().devices[SERIAL].last_error or ''
assert 'History index went down' in err, err
# Nothing was read from the archive: ids must not be mixed up with old records.
assert not client.events.get(SERIAL)
print('WORKER / ARCHIVE RESET: PASSED')
