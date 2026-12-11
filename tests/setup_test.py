"""Integration tests of setup.sh with an isolated Entware tree and simulated I/O."""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SETUP = Path(__file__).resolve().parents[1] / "setup.sh"
BUSYBOX_IMAGE = os.getenv("XKEEN_BUSYBOX_IMAGE")
OLD = b"previous executable"
# ELF32 little-endian MIPS executable header; the fixture never executes it.
MIPS = b"\x7fELF\x01\x01\x01" + bytes(9) + b"\x02\x00\x08\x00" + bytes(100)
INIT = '''#!/bin/sh
PROCS=xkeen-ui
ARGS="--port=18081 -d"
. "$FIXTURE/etc/init.d/rc.func"
'''

STUB = r'''#!/bin/sh
cmd=${0##*/}
case "$cmd" in
  id) echo 0 ;;
  sleep) : ;;
  ip) printf '    inet 192.0.2.1/24\n' ;;
  opkg)
    [ "$1" = print-architecture ] || { echo "unexpected $*" >> "$FIXTURE/events"; exit 91; }
    printf 'arch all 1\narch mipselsf-k3.4 10\n' ;;
  pidof)
    [ "$1" = xkeen-ui ] && [ -f "$FIXTURE/running" ] || exit 1
    echo 40000000 ;;
  curl)
    status=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -o) out=$2; shift ;;
        -w) status=1; shift ;;
        --retry|--connect-timeout|--max-time|--noproxy) shift ;;
        http*) url=$1 ;;
      esac
      shift
    done
    printf 'curl %s\n' "$url" >> "$FIXTURE/events"
    case "$url" in
      http://127.0.0.1:*/)
        [ -f "$FIXTURE/running" ] || exit 7
        [ "$url" = "http://127.0.0.1:$EXPECTED_PORT/" ] || exit 7
        [ "$SCENARIO" != unhealthy ] || exit 7
        printf '<title>XKeen UI</title>\n' > "$out" ;;
      *api.github.com*)
        printf '[{"draft":false,"prerelease":false,"tag_name":"v3.0.0"},{"draft":true,"prerelease":true,"tag_name":"draft"},{"draft":false,"prerelease":true,"tag_name":"v3.1.0-beta.1"}]\n' > "$out" ;;
      *.sha256)
        [ "$status" -eq 1 ] || exit 2
        if [ "$SCENARIO" = oldrelease ]; then echo 404; exit 0; fi
        if [ "$SCENARIO" = checksum_error ]; then echo 503; exit 0; fi
        cp "$FIXTURE/payload.sha256" "$out" && echo 200 ;;
      */xkeen-ui-mips32le)
        if [ "$SCENARIO" = interrupted ]; then printf partial > "$out"; exit 18; fi
        cp "$FIXTURE/payload" "$out" ;;
      *) exit 92 ;;
    esac ;;
  *) exit 92 ;;
esac
'''

RC = r'''case "$1" in
  stop) echo stop >> "$FIXTURE/events"; rm -f "$FIXTURE/running" ;;
  start)
    if cmp -s "$FIXTURE/sbin/xkeen-ui" "$FIXTURE/old-binary"; then
      echo start-old >> "$FIXTURE/events"
    else
      echo start-new >> "$FIXTURE/events"
      [ "$SCENARIO" != start_fail ] || exit 1
    fi
    touch "$FIXTURE/running" ;;
  *) exit 96 ;;
esac
'''


class SetupTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.opt = self.root / "opt"
        self.path = self.root / "commands"
        for name in (
            "sbin",
            "etc/init.d",
            "etc/lighttpd/conf.d",
            "etc/xkeen/plugins",
            "etc/xkeen-ui",
            "etc/xray/configs",
            "share/www/XKeen-UI",
            "var/log",
            "tmp",
        ):
            (self.opt / name).mkdir(parents=True)
        self.path.mkdir()
        (self.opt / "etc/init.d/rc.func").write_text(RC)
        self.binary = self.opt / "sbin/xkeen-ui"
        self.init = self.opt / "etc/init.d/S99xkeen-ui"
        self.payload = self.opt / "payload"
        self.checksum = self.opt / "payload.sha256"
        self.payload.write_bytes(MIPS)
        self.checksum.write_text(hashlib.sha256(MIPS).hexdigest() + "  xkeen-ui-mips32le\n")
        (self.opt / "old-binary").write_bytes(OLD)
        self.kept = [
            self.opt / "etc/lighttpd/conf.d/90-xkeenui.conf",
            self.opt / "etc/xkeen-ui/xray-subscriptions.json",
            self.opt / "etc/xkeen-ui/xray-routes.json",
            self.opt / "etc/xkeen-ui/firewall-managed.json",
            self.opt / "etc/xkeen-ui/reboot-schedule-state.json",
            self.opt / "share/www/XKeen-UI/config.json",
            self.opt / "etc/xkeen/xkeen-ui.json",
            self.opt / "etc/xkeen/plugins/installed",
            self.opt / "etc/xray/configs/01_log.json",
            self.opt / "var/log/xkeen-ui.log",
        ]
        for file in self.kept:
            file.write_text("preserve")
        for stub in ("id", "sleep", "ip", "opkg", "pidof", "curl"):
            file = self.path / stub
            file.write_text(STUB)
            file.chmod(0o755)
        self.script = self.root / "setup.sh"
        self.docker = bool(BUSYBOX_IMAGE)
        self.opt_path = "/fixture/opt" if self.docker else str(self.opt)
        self.script.write_text(SETUP.read_text().replace("\nOPT=/opt\n", f"\nOPT={self.opt_path}\n", 1))

    def installed(self, running=True, init=INIT):
        self.binary.write_bytes(OLD)
        self.binary.chmod(0o755)
        self.init.write_text(init)
        self.init.chmod(0o755)
        if running:
            (self.opt / "running").touch()

    def run_setup(self, *args, scenario="", port=18081, ok=True, retain_lock=False):
        env = dict(os.environ, PATH=f"{self.path}:/usr/bin:/bin", FIXTURE=str(self.opt),
                   SCENARIO=scenario, EXPECTED_PORT=str(port))
        command = ["sh", str(self.script), *args]
        if self.docker:
            # jq is used only in the beta test and the BusyBox test image need not have it.
            command = ["docker", "run", "--rm", "--network", "none", "--entrypoint", "/bin/sh",
                       "-v", f"{self.root}:/fixture", "-e", "PATH=/fixture/commands:/usr/bin:/bin",
                       "-e", f"FIXTURE={self.opt_path}", "-e", f"SCENARIO={scenario}",
                       "-e", f"EXPECTED_PORT={port}", BUSYBOX_IMAGE, "/fixture/setup.sh", *args]
            env = os.environ
        result = subprocess.run(command, env=env, stdin=subprocess.DEVNULL,
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0 if ok else 1, result.stdout + result.stderr)
        self.assertEqual((self.opt / ".xkeen-ui-setup.lock").exists(), retain_lock)
        self.assertEqual(list((self.opt / "sbin").glob(".xkeen-ui-setup.*")), [])
        self.assertEqual(list((self.opt / "etc/init.d").glob(".xkeen-ui-setup.*")), [])
        for file in self.kept:
            self.assertEqual(file.read_text(), "preserve", str(file))
        return result.stdout + result.stderr

    def events(self):
        path = self.opt / "events"
        return path.read_text().splitlines() if path.exists() else []

    def test_update_preserves_port_and_init(self):
        self.installed()
        output = self.run_setup("update")
        self.assertIn("http://192.0.2.1:18081", output)
        self.assertEqual(self.init.read_text(), INIT)
        self.assertEqual(self.binary.read_bytes(), MIPS)
        self.assertLess(next(i for i, event in enumerate(self.events()) if event.endswith(".sha256")),
                        self.events().index("stop"))

    def test_reinstall_migrates_only_legacy_procs(self):
        old_init = INIT.replace("PROCS=xkeen-ui", "PROCS=/opt/sbin/xkeen-ui")
        self.installed(init=old_init)
        self.run_setup("install")
        self.assertEqual(self.init.read_text(), INIT)
        self.assertEqual(self.binary.read_bytes(), MIPS)

    def test_interrupted_download_keeps_working_installation(self):
        self.installed()
        self.run_setup("update", scenario="interrupted", ok=False)
        self.assertEqual(self.binary.read_bytes(), OLD)
        self.assertTrue((self.opt / "running").exists())
        self.assertNotIn("stop", self.events())

    def test_wrong_digest_prevents_replacement(self):
        self.installed()
        self.checksum.write_text("0" * 64 + "\n")
        self.assertIn("не совпадает", self.run_setup("update", ok=False))
        self.assertEqual(self.binary.read_bytes(), OLD)
        self.assertNotIn("stop", self.events())

    def test_checksum_error_does_not_skip_verification(self):
        self.installed()
        self.assertIn("HTTP 503", self.run_setup("update", scenario="checksum_error", ok=False))
        self.assertEqual(self.binary.read_bytes(), OLD)
        self.assertNotIn("stop", self.events())

    def test_legacy_release_without_checksum(self):
        self.installed()
        self.assertIn("Релиз не публикует SHA-256", self.run_setup("update", scenario="oldrelease"))
        self.assertEqual(self.binary.read_bytes(), MIPS)

    def test_wrong_elf_architecture_prevents_replacement(self):
        self.installed()
        bad = MIPS[:5] + b"\x02" + MIPS[6:]
        self.payload.write_bytes(bad)
        self.checksum.write_text(hashlib.sha256(bad).hexdigest())
        self.assertIn("несовместим", self.run_setup("update", ok=False))
        self.assertEqual(self.binary.read_bytes(), OLD)
        self.assertNotIn("stop", self.events())

    def test_http_failure_restores_running_old_panel_and_legacy_init(self):
        old_init = INIT.replace("PROCS=xkeen-ui", "PROCS=/opt/sbin/xkeen-ui")
        self.installed(init=old_init)
        output = self.run_setup("update", scenario="unhealthy", ok=False)
        self.assertIn("восстановлена", output)
        self.assertEqual(self.init.read_text(), old_init)
        self.assertEqual(self.binary.read_bytes(), OLD)
        self.assertEqual([x for x in self.events() if not x.startswith("curl")],
                         ["stop", "start-new", "stop", "start-old"])
        self.assertTrue((self.opt / "running").exists())

    def test_start_failure_keeps_stopped_panel_stopped(self):
        self.installed(running=False)
        self.run_setup("update", scenario="start_fail", ok=False)
        self.assertEqual(self.binary.read_bytes(), OLD)
        self.assertNotIn("start-old", self.events())
        self.assertFalse((self.opt / "running").exists())

    def test_clean_install_start_failure_removes_new_files(self):
        self.run_setup("install", scenario="start_fail", port=1000, ok=False)
        self.assertFalse(self.binary.exists())
        self.assertFalse(self.init.exists())

    def test_local_install_uses_copy_and_never_fetches_release(self):
        local = self.opt / "tmp/xkeen-ui-mips32le"
        shutil.copyfile(self.payload, local)
        shutil.copyfile(self.checksum, local.with_suffix(".sha256"))
        self.run_setup("install", "--local", port=1000)
        self.assertEqual(self.binary.read_bytes(), MIPS)
        self.assertEqual(local.read_bytes(), MIPS)
        self.assertEqual(self.events(), ["start-new", "curl http://127.0.0.1:1000/"])

    @unittest.skipIf(not shutil.which("jq") or BUSYBOX_IMAGE,
                     "jq is required for the beta channel test")
    def test_beta_ignores_stable_and_draft(self):
        self.installed()
        self.run_setup("update", "beta")
        self.assertTrue(any("download/v3.1.0-beta.1/xkeen-ui-mips32le" in e for e in self.events()))

    def test_existing_lock_prevents_duplicate_operation(self):
        self.installed()
        (self.opt / ".xkeen-ui-setup.lock").mkdir()
        self.run_setup("update", ok=False, retain_lock=True)
        self.assertEqual(self.events(), [])

    def test_uninstall_preserves_data_and_lighttpd(self):
        self.installed()
        self.run_setup("uninstall", "--yes")
        self.assertFalse(self.binary.exists())
        self.assertFalse(self.init.exists())
        self.assertEqual(self.events(), ["stop"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
