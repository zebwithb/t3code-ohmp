"""Run the proof's teardown against actual Windows image locks, without launching T3."""
import contextlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'proof'))
from upgrade import proof_workspace


@unittest.skipUnless(os.name == 'nt', 'requires Windows image mapping')
class UpgradeCleanupTest(unittest.TestCase):
    def load_module(self, stack, exe_dir, module_dir):
        import _socket
        exe_dir.mkdir(parents=True, exist_ok=True)
        module_dir.mkdir(parents=True, exist_ok=True)
        exe = exe_dir/'T3 Code OHMP.exe'
        module = module_dir/'test-addon.node'
        ready = exe_dir/'mapped'
        shutil.copyfile(sys.executable, exe)
        shutil.copyfile(_socket.__file__, module)
        env = {**os.environ, 'PYTHONHOME': sys.base_prefix,
               'PATH': sys.base_prefix + os.pathsep + os.environ['PATH']}
        script = ('import ctypes, pathlib, sys; dll = ctypes.WinDLL(sys.argv[1]); '
                  'pathlib.Path(sys.argv[2]).touch(); sys.stdin.buffer.read(1)')
        proc = subprocess.Popen([exe, '-S', '-c', script, module, ready], env=env, stdin=subprocess.PIPE,
                                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
        def close():
            if proc.poll() is None: proc.kill()
            proc.communicate(timeout=5)
        stack.callback(close)
        deadline = time.monotonic() + 8
        while not ready.exists():
            if proc.poll() is not None:
                self.fail(f'Image fixture exited {proc.returncode}: {proc.stderr.read().decode(errors="replace")}')
            if time.monotonic() >= deadline: self.fail('Native image did not load')
            time.sleep(.02)
        return proc, module

    def test_removes_relaunched_install_without_stopping_an_identically_named_process(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
            parent = Path(tmp)
            outside, _ = self.load_module(stack, parent/'neighbour', parent/'neighbour/resources')
            with proof_workspace(parent) as root:
                owned, module = self.load_module(stack, root/'Installed', root/'Installed/resources')
                with self.assertRaises(PermissionError): module.unlink()
            self.assertFalse(root.exists())
            self.assertIsNotNone(owned.poll())
            self.assertIsNone(outside.poll())

    def test_external_image_lock_fails_teardown_without_killing_its_owner(self):
        with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
            parent = Path(tmp)
            with self.assertRaises(PermissionError):
                with proof_workspace(parent, cleanup_timeout=.3) as root:
                    outsider, module = self.load_module(stack, parent/'neighbour', root/'Installed/resources')
            self.assertIsNone(outsider.poll())
            self.assertTrue(module.is_file())


if __name__ == '__main__': unittest.main()
