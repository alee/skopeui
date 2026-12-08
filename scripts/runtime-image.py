"""Retain a smoke-tested UI image in CI and deploy it by Docker image ID."""

import argparse
import gzip
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = "docker-ci.yml"
ARCHIVE = "image.tar.gz"
MANIFEST = "manifest.json"


def run(*args, cwd=ROOT, capture=False, stdin=None):
    result = subprocess.run(
        [str(arg) for arg in args], cwd=cwd, input=stdin, check=True,
        text=True, stdout=subprocess.PIPE if capture else None,
    )
    return result.stdout.strip() if capture else None


def revision_at(checkout):
    if run("git", "status", "--porcelain", cwd=checkout, capture=True):
        raise ValueError(f"deploy tested images from a clean checkout: {checkout}")
    return run("git", "rev-parse", "HEAD", cwd=checkout, capture=True)


def image_id(reference):
    value = run("docker", "image", "inspect", "--format", "{{.Id}}", reference, capture=True)
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", value):
        raise ValueError(f"invalid Docker image ID for {reference}")
    return value


def smoke_test(image):
    container = run(
        "docker", "run", "--detach", "--pull=never", image, capture=True
    )
    try:
        script = """
fetch('http://127.0.0.1:3000/', { signal: AbortSignal.timeout(3000) })
  .then(async response => {
    if (!response.ok || !(await response.text()).includes('Select a Dataset')) {
      throw new Error('UI landing page failed');
    }
  })
  .catch(() => process.exit(1));
"""
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            try:
                run("docker", "exec", container, "node", "-e", script)
            except subprocess.CalledProcessError:
                time.sleep(2)
            else:
                return
        run("docker", "logs", container)
        raise ValueError("runtime image did not serve the UI landing page")
    finally:
        run("docker", "rm", "--force", container)


def ci_identity(repository, workflow, pr=None):
    identity = {
        "repository": repository,
        "run_id": workflow["id"],
        "run_attempt": workflow["run_attempt"],
        "event": workflow["event"],
    }
    if pr is not None:
        identity.update(pr=pr["number"], head_sha=pr["head"]["sha"], base_sha=pr["base"]["sha"])
    return identity


def export_image(destination):
    revision = run("git", "rev-parse", "HEAD", capture=True)
    if revision != os.environ["GITHUB_SHA"]:
        raise ValueError("the CI checkout does not match GITHUB_SHA")
    repository = os.environ["GITHUB_REPOSITORY"]
    event = os.environ["GITHUB_EVENT_NAME"]
    payload = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    workflow = {
        "id": int(os.environ["GITHUB_RUN_ID"]),
        "run_attempt": int(os.environ["GITHUB_RUN_ATTEMPT"]),
        "event": event,
    }
    pr = payload["pull_request"] if event == "pull_request" else None
    image = image_id("openskope/skopeui:prod")
    smoke_test(image)
    destination.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["docker", "image", "save", image], stdout=archive, check=True)
        archive.seek(0)
        with gzip.open(destination / ARCHIVE, "wb", compresslevel=1) as compressed:
            shutil.copyfileobj(archive, compressed)
    manifest = {"revision": revision, "image": image, "ci": ci_identity(repository, workflow, pr)}
    (destination / MANIFEST).write_text(json.dumps(manifest, indent=2) + "\n")


def github_records(endpoint, key):
    output = run("gh", "api", "--paginate", endpoint, "--jq", f".{key}[] | @json", capture=True)
    return [json.loads(line) for line in output.splitlines()]


def current_pr(repository, number):
    pr = json.loads(run("gh", "api", f"repos/{repository}/pulls/{number}", capture=True))
    if pr["state"] != "open" or pr.get("mergeable") is not True:
        raise ValueError("PR must be open and mergeable; retry if GitHub is still computing its merge")
    if (
        pr["base"]["repo"]["full_name"].lower() != repository.lower()
        or not re.fullmatch(r"[0-9a-f]{40}", pr.get("merge_commit_sha") or "")
    ):
        raise ValueError("GitHub did not return a valid merge commit for this repository")
    return pr


def latest_pr_run(repository, pr):
    head = pr["head"]
    runs = github_records(
        f"repos/{repository}/actions/workflows/{WORKFLOW}/runs"
        f"?event=pull_request&head_sha={head['sha']}&per_page=100",
        "workflow_runs",
    )
    # GitHub may return an empty pull_requests list for fork runs.
    workflow = next(
        (item for item in runs
         if item["event"] == "pull_request"
         and item["head_sha"] == head["sha"]
         and item["head_branch"] == head["ref"]
         and (item.get("head_repository") or {}).get("id") == head["repo"]["id"]
         and (
             not item["pull_requests"]
             or any(p["number"] == pr["number"] for p in item["pull_requests"])
         )),
        None,
    )
    if workflow is None or workflow["status"] != "completed" or workflow["conclusion"] != "success":
        raise ValueError("the latest CI run for this PR head must complete successfully")
    return workflow


def validate_bundle(bundle, environment, revision, expected_ci=None):
    manifest = json.loads((bundle / MANIFEST).read_text())
    if manifest["revision"] != revision:
        raise ValueError("bundle was built from a different revision; rerun CI for the current commit")
    event = manifest["ci"]["event"]
    if event == "pull_request" and environment != "staging":
        raise ValueError("PR image bundles may only be deployed to staging")
    if event not in ("pull_request", "push") or (
        expected_ci is not None and manifest["ci"] != expected_ci
    ):
        raise ValueError("bundle CI provenance does not match the selected run")
    image = manifest["image"]
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise ValueError("bundle must specify an immutable Docker image ID")
    if not (bundle / ARCHIVE).is_file():
        raise ValueError(f"bundle is missing {ARCHIVE}")
    return image


def download_bundle(repository, workflow, cache, environment, revision, pr=None):
    run_id = workflow["id"]
    name = f"runtime-image-{run_id}-{workflow['run_attempt']}"
    artifacts = github_records(f"repos/{repository}/actions/runs/{run_id}/artifacts?per_page=100", "artifacts")
    artifact = next((item for item in artifacts if item["name"] == name and not item["expired"]), None)
    if artifact is None:
        return None
    destination = cache / repository / f"{name}-{artifact['id']}"
    expected_ci = ci_identity(repository, workflow, pr)
    if not destination.is_dir():
        destination.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".download-", dir=destination.parent) as directory:
            download = Path(directory) / "bundle"
            run("gh", "run", "download", run_id, "--repo", repository, "--name", name, "--dir", download)
            validate_bundle(download, environment, revision, expected_ci)
            try:
                download.rename(destination)
            except OSError:
                if not destination.is_dir():
                    raise
    validate_bundle(destination, environment, revision, expected_ci)
    print(f"Using {repository} CI run {run_id}, attempt {workflow['run_attempt']}: {destination}", flush=True)
    return destination


def push_bundle(repository, cache, environment, revision):
    runs = github_records(
        f"repos/{repository}/actions/workflows/{WORKFLOW}/runs"
        f"?event=push&head_sha={revision}&status=success&per_page=100",
        "workflow_runs",
    )
    for workflow in runs:
        if workflow["head_sha"] == revision and workflow["event"] == "push" and workflow["conclusion"] == "success":
            bundle = download_bundle(repository, workflow, cache, environment, revision)
            if bundle is not None:
                return bundle
    raise ValueError(f"no retained successful CI image for {revision}; run push CI or set DEPLOY_IMAGES to a retained bundle")


def pr_bundle(repository, cache, number):
    pr = current_pr(repository, number)
    revision = pr["merge_commit_sha"]
    workflow = latest_pr_run(repository, pr)
    bundle = download_bundle(repository, workflow, cache, "staging", revision, pr)
    if bundle is None:
        raise ValueError("PR CI has no retained image for this attempt; rerun CI with image archiving enabled")
    checkout = cache / "checkouts" / repository / revision
    if not checkout.exists():
        checkout.parent.mkdir(parents=True, exist_ok=True)
        run("git", "fetch", "--no-tags", f"https://github.com/{repository}.git", f"refs/pull/{number}/merge")
        if run("git", "rev-parse", "FETCH_HEAD", capture=True) != revision:
            raise ValueError("PR merge changed while fetching; rerun deploy-staging")
        run("git", "worktree", "add", "--detach", checkout, revision)
    if revision_at(checkout) != revision:
        raise ValueError(f"cached checkout has the wrong revision: {checkout}")
    latest = current_pr(repository, number)
    if latest["merge_commit_sha"] != revision or ci_identity(
        repository, latest_pr_run(repository, latest), latest
    ) != ci_identity(repository, workflow, pr):
        raise ValueError("PR or CI changed while selecting the bundle; rerun deploy-staging")
    return bundle, checkout, revision


def deploy_image(bundle, checkout, environment, revision):
    image = validate_bundle(bundle, environment, revision)
    output = run("docker", "image", "load", "--input", bundle / ARCHIVE, capture=True)
    loaded = [
        line for line in output.splitlines()
        if line.startswith(("Loaded image ID: ", "Loaded image: "))
    ]
    # CI saves one untagged image by ID. A cached image cannot prove what this load imported.
    if loaded != [f"Loaded image ID: {image}"]:
        raise ValueError("archive did not load exactly the tested image ID")
    if image_id(image) != image:
        raise ValueError("loaded image does not match the tested image ID")
    compose = [
        "docker", "compose", "--project-name", os.environ["COMPOSE_PROJECT_NAME"],
        "--project-directory", checkout,
    ]
    dotenv = ROOT / ".env"
    if (
        checkout != ROOT
        and dotenv.is_file()
        and not os.environ.get("COMPOSE_ENV_FILES")
        and os.environ.get("COMPOSE_DISABLE_ENV_FILE", "").lower() not in ("1", "true", "t")
    ):
        compose.extend(["--env-file", dotenv])
    compose.extend(["-f", checkout / "base.yml", "-f", checkout / f"{environment}.yml", "-f", "-"])
    selection = json.dumps({"services": {"web": {"image": image, "pull_policy": "never"}}})
    print(f"Deploying {environment} from {checkout} at {revision} with image {image}", flush=True)
    run(*compose, "up", "-d", "--no-build", "--pull", "never", "--remove-orphans",
        "--wait", "--wait-timeout", "120", cwd=ROOT, stdin=selection)


def deploy(environment):
    number = os.environ.get("PR")
    local_bundle = os.environ.get("DEPLOY_IMAGES")
    if number and (environment != "staging" or local_bundle):
        raise ValueError("PR is staging-only and cannot be combined with DEPLOY_IMAGES")
    if number and not re.fullmatch(r"[1-9][0-9]*", number):
        raise ValueError("PR must be a positive pull request number")
    checkout = ROOT
    revision = revision_at(checkout)
    if local_bundle:
        bundle = Path(local_bundle).expanduser().resolve()
    else:
        prefix = "STAGING" if environment == "staging" else "PRODUCTION"
        repository = os.environ.get(f"{prefix}_CI_REPOSITORY", "openskope/skopeui")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*", repository):
            raise ValueError("CI repository must use owner/repo form")
        default = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "skopeui/image-bundles"
        cache = Path(os.environ.get(f"{prefix}_BUNDLES_DIR", default)).expanduser().resolve()
        if cache == ROOT or ROOT in cache.parents:
            raise ValueError(f"{prefix}_BUNDLES_DIR must be outside the source checkout")
        if number:
            bundle, checkout, revision = pr_bundle(repository, cache, number)
        else:
            bundle = push_bundle(repository, cache, environment, revision)
    deploy_image(bundle, checkout, environment, revision)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("export").add_argument("destination", type=Path)
    commands.add_parser("deploy").add_argument("environment", choices=("staging", "prod"))
    args = parser.parse_args()
    try:
        if args.command == "export":
            export_image(args.destination)
        else:
            deploy(args.environment)
    except (KeyError, OSError, TypeError, ValueError, subprocess.CalledProcessError) as error:
        print(f"runtime image: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
