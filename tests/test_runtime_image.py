import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("runtime_image", ROOT / "scripts/runtime-image.py")
runtime = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runtime)

REPOSITORY = "openskope/skopeui"
REVISION = "1" * 40
IMAGE = "sha256:" + "a" * 64
PR = {
    "number": 218,
    "state": "open",
    "mergeable": True,
    "head": {"sha": "2" * 40, "ref": "topic", "repo": {"id": 11}},
    "base": {"sha": "3" * 40, "repo": {"full_name": REPOSITORY}},
    "merge_commit_sha": REVISION,
}
RUN = {
    "id": 123,
    "run_attempt": 2,
    "event": "pull_request",
    "head_sha": PR["head"]["sha"],
    "head_branch": "topic",
    "head_repository": {"id": 11},
    "pull_requests": [],
    "status": "completed",
    "conclusion": "success",
}


class RuntimeImageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.cache = Path(directory.name)
        self.manifest = {
            "revision": REVISION,
            "image": IMAGE,
            "ci": runtime.ci_identity(REPOSITORY, RUN, PR),
        }

    def write_bundle(self, path):
        path.mkdir(parents=True, exist_ok=True)
        (path / runtime.MANIFEST).write_text(json.dumps(self.manifest))
        (path / runtime.ARCHIVE).touch()

    def test_export_smokes_and_saves_the_same_image_id(self):
        event = self.cache / "event.json"
        event.write_text(json.dumps({"pull_request": PR}))
        env = {
            "GITHUB_SHA": REVISION,
            "GITHUB_REPOSITORY": REPOSITORY,
            "GITHUB_EVENT_NAME": "pull_request",
            "GITHUB_EVENT_PATH": str(event),
            "GITHUB_RUN_ID": "123",
            "GITHUB_RUN_ATTEMPT": "2",
        }
        bundle = self.cache / "export"
        with (
            patch.dict(os.environ, env),
            patch.object(runtime, "run", side_effect=[REVISION, IMAGE]),
            patch.object(runtime, "smoke_test") as smoke,
            patch.object(runtime.subprocess, "run") as save,
        ):
            def save_tested_image(args, **kwargs):
                smoke.assert_called_once_with(IMAGE)
                self.assertEqual(args, ["docker", "image", "save", IMAGE])
                kwargs["stdout"].write(b"tested image")

            save.side_effect = save_tested_image
            runtime.export_image(bundle)
        self.assertEqual(json.loads((bundle / runtime.MANIFEST).read_text()), self.manifest)
        with runtime.gzip.open(bundle / runtime.ARCHIVE, "rb") as archive:
            self.assertEqual(archive.read(), b"tested image")

    def test_latest_pr_rerun_must_pass_even_if_an_older_run_passed(self):
        for change in ({"conclusion": "failure"}, {"status": "in_progress", "conclusion": None}):
            with self.subTest(change=change):
                latest = dict(RUN, **change)
                with patch.object(runtime, "github_records", return_value=[latest, RUN]):
                    with self.assertRaisesRegex(ValueError, "latest CI run"):
                        runtime.latest_pr_run(REPOSITORY, PR)

    def test_fork_run_selects_current_head_repository_and_branch(self):
        unrelated = dict(RUN, head_repository={"id": 99}, conclusion="failure")
        with patch.object(runtime, "github_records", return_value=[unrelated, RUN]):
            self.assertEqual(runtime.latest_pr_run(REPOSITORY, PR), RUN)

    def test_artifact_uses_exact_run_attempt_and_validates_provenance_even_from_cache(self):
        name = "runtime-image-123-2"
        records = [
            {"name": "runtime-image-123-1", "id": 43, "expired": False},
            {"name": name, "id": 44, "expired": False},
        ]
        with (
            patch.object(runtime, "github_records", return_value=records),
            patch.object(runtime, "run", side_effect=lambda *args: self.write_bundle(args[-1])) as download,
        ):
            bundle = runtime.download_bundle(REPOSITORY, RUN, self.cache, "staging", REVISION, PR)
            download.assert_called_once()
            self.assertIn(name, download.call_args.args)
            self.assertEqual(bundle.name, f"{name}-44")
            self.manifest["ci"]["base_sha"] = "4" * 40
            self.write_bundle(bundle)
            with self.assertRaisesRegex(ValueError, "CI provenance"):
                runtime.download_bundle(REPOSITORY, RUN, self.cache, "staging", REVISION, PR)
            download.assert_called_once()

    def test_expired_or_previous_attempt_cannot_be_selected(self):
        records = [
            {"name": "runtime-image-123-1", "id": 43, "expired": False},
            {"name": "runtime-image-123-2", "id": 44, "expired": True},
        ]
        with patch.object(runtime, "github_records", return_value=records), patch.object(runtime, "run") as run:
            self.assertIsNone(runtime.download_bundle(REPOSITORY, RUN, self.cache, "staging", REVISION, PR))
            run.assert_not_called()

    def test_rejects_pr_bundle_for_production_and_bundle_for_a_stale_merge(self):
        self.write_bundle(self.cache)
        with self.assertRaisesRegex(ValueError, "only be deployed to staging"):
            runtime.deploy_image(self.cache, ROOT, "prod", REVISION)
        with self.assertRaisesRegex(ValueError, "different revision"):
            runtime.deploy_image(self.cache, ROOT, "staging", "9" * 40)
        self.manifest["image"] = "openskope/skopeui:prod"
        self.write_bundle(self.cache)
        with self.assertRaisesRegex(ValueError, "immutable Docker image ID"):
            runtime.deploy_image(self.cache, ROOT, "staging", REVISION)

    def test_staging_deploy_loads_and_pins_image_and_preserves_host_dotenv(self):
        checkout = self.cache / "checkout"
        bundle = self.cache / "bundle"
        (self.cache / ".env").touch()
        self.write_bundle(bundle)
        with (
            patch.dict(os.environ, {
                "COMPOSE_PROJECT_NAME": "skope-ui",
                "COMPOSE_ENV_FILES": "",
                "COMPOSE_DISABLE_ENV_FILE": "",
            }),
            patch.object(runtime, "ROOT", self.cache),
            patch.object(runtime, "run", side_effect=[f"Loaded image ID: {IMAGE}", IMAGE, None]) as run,
        ):
            runtime.deploy_image(bundle, checkout, "staging", REVISION)
        load, inspect, compose = run.call_args_list
        self.assertEqual(load.args, ("docker", "image", "load", "--input", bundle / runtime.ARCHIVE))
        self.assertEqual(inspect.args[-1], IMAGE)
        self.assertIn(checkout / "staging.yml", compose.args)
        self.assertIn(self.cache / ".env", compose.args)
        self.assertIn("--no-build", compose.args)
        self.assertEqual(compose.args[compose.args.index("--pull") + 1], "never")
        self.assertEqual(compose.kwargs["cwd"], self.cache)
        self.assertEqual(json.loads(compose.kwargs["stdin"])["services"]["web"], {
            "image": IMAGE, "pull_policy": "never",
        })

    def test_cached_expected_image_cannot_mask_wrong_archive(self):
        self.write_bundle(self.cache)
        archive_image = "sha256:" + "b" * 64

        # Docker can still inspect the expected image if it was loaded earlier.
        with patch.object(runtime, "run", side_effect=[f"Loaded image ID: {archive_image}", IMAGE]) as run:
            with self.assertRaisesRegex(ValueError, "archive did not load exactly the tested image ID"):
                runtime.deploy_image(self.cache, ROOT, "staging", REVISION)
            run.assert_called_once_with(
                "docker", "image", "load", "--input", self.cache / runtime.ARCHIVE, capture=True,
            )

    def test_failed_image_load_stops_before_compose(self):
        self.write_bundle(self.cache)
        failure = subprocess.CalledProcessError(1, "docker image load")
        with patch.object(runtime, "run", side_effect=failure) as run:
            with self.assertRaises(subprocess.CalledProcessError):
                runtime.deploy_image(self.cache, ROOT, "staging", REVISION)
            run.assert_called_once()

    def test_changed_pr_merge_or_run_aborts_selection(self):
        checkout = self.cache / "checkouts" / REPOSITORY / REVISION
        checkout.mkdir(parents=True)
        for pr, run in (
            (dict(PR, merge_commit_sha="9" * 40), RUN),
            (PR, dict(RUN, run_attempt=3)),
        ):
            with (
                patch.object(runtime, "current_pr", side_effect=[PR, pr]),
                patch.object(runtime, "latest_pr_run", side_effect=[RUN, run]),
                patch.object(runtime, "revision_at", return_value=REVISION),
                patch.object(runtime, "download_bundle", return_value=self.cache),
            ):
                with self.assertRaisesRegex(ValueError, "changed"):
                    runtime.pr_bundle(REPOSITORY, self.cache, "218")


class MakeDeployTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        shutil.copy(ROOT / "Makefile", self.root / "Makefile")
        (self.root / "app/vendor/web-assets").mkdir(parents=True)
        (self.root / "app/generated").mkdir()
        for filename in ("CITATION.cff", "app/vendor/web-assets/CITATION.cff",
                         "app/generated/citation.txt", "app/generated/citation.bib"):
            (self.root / filename).touch()
        for executable in ("python3", "docker"):
            path = self.root / executable
            path.write_text(f'#!/bin/sh\nprintf "%s\\n" "{executable} $*" >> calls\n')
            path.chmod(0o755)

    def make(self, *args):
        env = {"PATH": f"{self.root}:{os.environ['PATH']}", "SKOPE_BUILD_ID": REVISION}
        result = subprocess.run(["make", *args], cwd=self.root, env=env, capture_output=True, text=True)
        calls = self.root / "calls"
        commands = calls.read_text().splitlines() if calls.exists() else []
        calls.unlink(missing_ok=True)
        return result, commands

    def test_ci_deploy_never_reaches_host_build_recipe(self):
        for args, environment in (
            (("deploy-staging", "PR=218"), "staging"),
            (("deploy-staging",), "staging"),
            (("deploy-production",), "prod"),
            (("deploy", "ENVIRONMENT=staging"), "staging"),
        ):
            with self.subTest(args=args):
                result, commands = self.make(*args)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(commands, [f"python3 scripts/runtime-image.py deploy {environment}"])

    def test_local_build_requires_opt_in_on_host_targets(self):
        for args, environment in (
            (("deploy-staging", "LOCAL_BUILD=1"), "staging"),
            (("deploy-production", "LOCAL_BUILD=1"), "prod"),
            (("deploy-dev",), "dev"),
        ):
            with self.subTest(args=args):
                result, commands = self.make(*args, "PULL=0")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(any(cmd.endswith(f"-f {environment}.yml build") for cmd in commands))
                self.assertIn("--no-build --pull never", commands[-1])
                self.assertEqual("--renew-anon-volumes" in commands[-1], environment == "dev")

    def test_dry_run_does_not_run_docker_or_artifact_selection(self):
        for args in (("PR=218",), ("LOCAL_BUILD=1",)):
            with self.subTest(args=args):
                result, commands = self.make("-n", "deploy-staging", *args)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(commands, [])

    def test_incompatible_flags_stop_before_docker_or_artifact_selection(self):
        for args in (
            ("deploy-staging", "PR=218", "LOCAL_BUILD=1"),
            ("deploy-staging", "PR=218", "DEPLOY_IMAGES=/tmp/bundle"),
            ("deploy-production", "PR=218"),
            ("deploy-staging", "LOCAL_BUILD=yes"),
            ("deploy-production", "LOCAL_BUILD=1", "DEPLOY_IMAGES=/tmp/bundle"),
            ("deploy-dev", "DEPLOY_IMAGES=/tmp/bundle"),
        ):
            with self.subTest(args=args):
                result, commands = self.make(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(commands, [])


if __name__ == "__main__":
    unittest.main()
