# SPDX-License-Identifier: AGPL-3.0-only
"""Offline fixtures for the workflow's actual embedded prepare/publish script."""

import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from copy import deepcopy
from unittest.mock import patch

WORKFLOW = Path(__file__).parent / "workflows" / "claude-pr-review.yml"
REPO = "repos/owner/project"
BASE = "a" * 40
MERGE_BASE = "b" * 40
HEAD = "c" * 40


def review_source():
    script = WORKFLOW.read_text().split("cat > \"$work/review.py\" <<'PY'\n", 1)[1]
    return "\n".join(line[10:] for line in script.split("\n          PY", 1)[0].splitlines())


def blob_sha(content):
    return hashlib.sha1(f"blob {len(content)}\0".encode() + content).hexdigest()


def file_info(name, content, additions, deletions, *, status="modified", previous=None, patch_text=None):
    result = {
        "filename": name, "sha": blob_sha(content), "status": status,
        "additions": additions, "deletions": deletions, "changes": additions + deletions,
    }
    if previous is not None:
        result["previous_filename"] = previous
    if patch_text is not None:
        result["patch"] = patch_text
    return result


class Fixture:
    def __init__(self, workspace, before, after, files):
        self.workspace = workspace
        self.files = deepcopy(files)
        self.pr_files = deepcopy(files)
        self.pull = {
            "number": 10, "state": "open", "draft": False, "changed_files": len(files),
            "head": {"sha": HEAD, "repo": {"id": 1, "full_name": "owner/project"}},
            "base": {"sha": BASE, "repo": {"id": 1}},
        }
        self.commits = {}
        self.trees = {}
        self.blobs = {}
        self.calls = []
        self.add_tree(MERGE_BASE, before)
        self.add_tree(HEAD, after)

    def add_tree(self, commit, files):
        root = {}
        for path, content in files.items():
            leaf = root
            parts = path.split("/")
            for part in parts[:-1]:
                leaf = leaf.setdefault(part, {})
            leaf[parts[-1]] = content

        def add(entries):
            sha = f"{len(self.trees) + 1:040x}"
            # Reserve the ID before recursively adding subdirectories.
            self.trees[sha] = []
            for name, data in entries.items():
                if isinstance(data, dict):
                    self.trees[sha].append({"path": name, "type": "tree", "sha": add(data)})
                else:
                    digest = blob_sha(data)
                    self.blobs[digest] = {
                        "sha": digest, "size": len(data), "encoding": "base64",
                        "content": base64.encodebytes(data).decode(),
                    }
                    self.trees[sha].append({"path": name, "type": "blob", "sha": digest})
            return sha

        self.commits[commit] = add(root)

    def get(self, endpoint, *args):
        self.calls.append(endpoint)
        if endpoint == REPO + "/pulls/10":
            return deepcopy(self.pull)
        if endpoint == REPO + "/pulls/10/reviews?per_page=100":
            return [[]]
        if endpoint == REPO + "/pulls/10/files?per_page=100":
            return deepcopy(self.pr_files)
        if endpoint == f"{REPO}/compare/{BASE}...{HEAD}?per_page=1":
            return {"files": deepcopy(self.files), "merge_base_commit": {"sha": MERGE_BASE}}
        if endpoint.startswith(REPO + "/git/commits/"):
            return {"tree": {"sha": self.commits[endpoint.rsplit("/", 1)[1]]}}
        if endpoint.startswith(REPO + "/git/trees/"):
            return {"tree": deepcopy(self.trees[endpoint.rsplit("/", 1)[1]]), "truncated": False}
        if endpoint.startswith(REPO + "/git/blobs/"):
            return deepcopy(self.blobs[endpoint.rsplit("/", 1)[1]])
        raise AssertionError(f"Unexpected API request: {endpoint}")

    def load(self):
        namespace = {"__file__": str(self.workspace / "review.py")}
        with patch.object(sys, "argv", ["review.py", "fixture"]):
            exec(compile(review_source(), "review.py", "exec"), namespace)
        namespace["get"] = self.get
        return namespace

    def batches(self):
        plan = json.loads((self.workspace / "plan.json").read_text())
        return [
            json.loads((self.workspace / f"batch-{index}" / "diff.json").read_text())
            for index in range(1, plan["count"] + 1)
        ]

    def responses(self, findings=None):
        findings = findings or {}
        for index, _ in enumerate(self.batches(), 1):
            response = {
                "type": "result", "subtype": "success", "is_error": False, "stop_reason": "tool_use",
                "structured_output": {"status": "complete", "findings": findings.get(index, [])},
            }
            (self.workspace / f"batch-{index}" / "response.json").write_text(json.dumps(response))


class ReviewWorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=WORKFLOW.parent.parent.parent)
        self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name).resolve()

    def make_fixture(self, before, after, files):
        fixture = Fixture(self.workspace, before, after, files)
        # The actual script requires an event and output paths at import time.
        event = self.workspace / "event.json"
        event.write_text(json.dumps({"pull_request": fixture.pull}))
        env = {
            "GITHUB_REPOSITORY": "owner/project", "GITHUB_EVENT_NAME": "pull_request",
            "GITHUB_EVENT_PATH": str(event), "GITHUB_OUTPUT": str(self.workspace / "output"),
            "GITHUB_STEP_SUMMARY": str(self.workspace / "summary"),
        }
        environment = patch.dict(os.environ, env)
        environment.start()
        self.addCleanup(environment.stop)
        namespace = fixture.load()
        return fixture, namespace

    def assert_incomplete(self, ns, message):
        with self.assertRaisesRegex(SystemExit, message):
            ns["prepare"]()
        self.assertIn("No review was posted.", (self.workspace / "summary").read_text())
        self.assertFalse((self.workspace / "plan.json").exists())

    def test_recovered_patch_has_exact_line_ids_across_split_hunks(self):
        before = ("header\n" + "".join(f"old line {i}\n" for i in range(25)) + "footer\n").encode()
        after = ("header\n" + "".join(f"new line {i}\n" for i in range(30)) + "footer\n").encode()
        file = "tests/large.test.js"
        fixture, ns = self.make_fixture({file: before}, {file: after}, [file_info(file, after, 30, 25)])
        ns["BATCH_BYTES"] = 500
        ns["prepare"]()
        batches = fixture.batches()
        self.assertGreater(len(batches), 1)
        self.assertIn(REPO + f"/git/commits/{MERGE_BASE}", fixture.calls)
        self.assertNotIn(REPO + f"/git/commits/{BASE}", fixture.calls)
        seen = set()
        counts = {"LEFT": 0, "RIGHT": 0}
        for batch in batches:
            self.assertLessEqual(len(ns["encode"](batch)), 500)
            for item in batch:
                self.assertEqual(item["filename"], file)
                self.assertFalse(item["inline"])
                for row, side, line in ns["changed_lines"](item["patch"]):
                    label, content = row[1:].split("|", 1)
                    self.assertNotIn(label, seen)
                    seen.add(label)
                    blob = before if side == "LEFT" else after
                    self.assertEqual(content, blob.decode().splitlines()[line - 1])
                    counts[side] += 1
        self.assertEqual(counts, {"LEFT": 25, "RIGHT": 30})
        self.assertEqual(len(seen), 55)

    def test_recovered_diff_with_mismatched_counts_is_incomplete(self):
        before, after = b"old\n", b"new\n"
        _, ns = self.make_fixture({"source.js": before}, {"source.js": after},
                                  [file_info("source.js", after, 2, 1)])
        self.assert_incomplete(ns, "does not match the pull request edit counts")

    def test_unavailable_non_generated_file_is_incomplete(self):
        _, ns = self.make_fixture({}, {}, [file_info("unlisted.js", b"new\n", 1, 1)])
        self.assert_incomplete(ns, "committed file blobs do not match")

    def test_renamed_source_uses_previous_filename_even_at_generated_destination(self):
        before, after = b"old\n", b"new\n"
        old, new = "nested/source.js", "index.build.js"
        fixture, ns = self.make_fixture({old: before}, {new: after}, [
            file_info(new, after, 1, 1, status="renamed", previous=old),
        ])
        ns["prepare"]()
        item = fixture.batches()[0][0]
        self.assertEqual(item["previous_filename"], old)
        self.assertEqual(item["filename"], new)
        self.assertIn("-1|old", item["patch"])
        self.assertIn("+2|new", item["patch"])
        self.assertFalse(item["inline"])
        fixture.responses({1: [{"change_id": 1, "body": "Removed source finding"},
                               {"change_id": 2, "body": "New destination finding"}]})
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as post:
            ns["publish"]()
        payload = json.loads(post.call_args.kwargs["input"])
        self.assertIn('"nested/source.js":1 (LEFT)', payload["body"])
        self.assertIn('"index.build.js":1 (RIGHT)', payload["body"])
        self.assertEqual(payload["comments"], [])

    def test_only_exact_generated_paths_are_skipped_and_listed(self):
        before, after = b"old\n", b"new\n"
        files = ["index.build.js", "index.build.js.map", "style.build.css", "nested/index.build.js", "style.css"]
        fixture, ns = self.make_fixture(
            dict.fromkeys(files, before), dict.fromkeys(files, after),
            [file_info(name, after, 1, 1) for name in files],
        )
        ns["prepare"]()
        reviewed = {item["filename"] for batch in fixture.batches() for item in batch}
        self.assertEqual(reviewed, {"nested/index.build.js", "style.css"})
        summary = (self.workspace / "summary").read_text()
        self.assertIn("Generated outputs excluded", summary)
        for name in files[:3]:
            self.assertIn(f'    "{name}"', summary)

    def test_recovered_finding_is_published_in_body_not_inline(self):
        before, after = b"old\n", b"new\n"
        fixture, ns = self.make_fixture(
            {"recovered.js": before, "normal.js": before},
            {"recovered.js": after, "normal.js": after},
            [file_info("recovered.js", after, 1, 1),
             file_info("normal.js", after, 1, 1, patch_text="@@ -1 +1 @@\n-old\n+new")],
        )
        ns["prepare"]()
        fixture.responses({1: [{"change_id": 2, "body": "Recovered @mention"},
                               {"change_id": 4, "body": "Inline finding"}]})
        with patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as post:
            ns["publish"]()
        post.assert_called_once()
        payload = json.loads(post.call_args.kwargs["input"])
        self.assertIn('"recovered.js":1 (RIGHT)', payload["body"])
        self.assertIn("Recovered @\u200bmention", payload["body"])
        self.assertEqual(payload["comments"], [
            {"path": "normal.js", "side": "RIGHT", "line": 1, "body": "    Inline finding"}
        ])
        self.assertEqual(payload["commit_id"], HEAD)
        self.assertEqual(payload["event"], "COMMENT")

    def test_stale_head_or_base_prevents_publication(self):
        before, after = b"old\n", b"new\n"
        fixture, ns = self.make_fixture({"source.js": before}, {"source.js": after},
                                       [file_info("source.js", after, 1, 1)])
        ns["prepare"]()
        fixture.responses()
        for ref in ("head", "base"):
            with self.subTest(ref=ref):
                original = fixture.pull[ref]["sha"]
                fixture.pull[ref]["sha"] = "d" * 40
                with patch.object(subprocess, "run") as post, self.assertRaises(SystemExit) as result:
                    ns["publish"]()
                self.assertEqual(result.exception.code, 0)
                post.assert_not_called()
                fixture.pull[ref]["sha"] = original

    def test_compare_patch_is_not_used_for_inline_comment_when_pr_patch_is_missing(self):
        before, after = b"old\n", b"new\n"
        fixture, ns = self.make_fixture({"source.js": before}, {"source.js": after},
                                      [file_info("source.js", after, 1, 1, patch_text="@@ -1 +1 @@\n-old\n+new")])
        del fixture.pr_files[0]["patch"]
        ns["prepare"]()
        self.assertFalse(fixture.batches()[0][0]["inline"])
        self.assertIn(REPO + f"/git/commits/{MERGE_BASE}", fixture.calls)

    def test_corrupted_committed_blob_is_incomplete(self):
        before, after = b"old\n", b"new\n"
        fixture, ns = self.make_fixture({"source.js": before}, {"source.js": after},
                                      [file_info("source.js", after, 1, 1)])
        fixture.blobs[blob_sha(after)]["content"] = base64.b64encode(b"bad\n").decode()
        self.assert_incomplete(ns, "incomplete committed file blob")

    def test_rename_from_generated_path_to_source_is_reviewed(self):
        before, after = b"old\n", b"new\n"
        old, new = "style.build.css", "style.css"
        fixture, ns = self.make_fixture({old: before}, {new: after},
                                      [file_info(new, after, 1, 1, status="renamed", previous=old)])
        ns["prepare"]()
        item = fixture.batches()[0][0]
        self.assertEqual(item["filename"], new)
        self.assertEqual(item["previous_filename"], old)
        self.assertFalse(item["inline"])
        self.assertNotIn("Generated outputs excluded", (self.workspace / "summary").read_text())

    def test_recovered_deleted_file_has_left_locations_without_final_newline(self):
        before = b"line one\nline two"
        fixture, ns = self.make_fixture({"deleted.js": before}, {},
                                      [file_info("deleted.js", before, 0, 2, status="removed")])
        ns["prepare"]()
        changes = list(ns["changed_lines"](fixture.batches()[0][0]["patch"]))
        self.assertEqual([(side, line) for _, side, line in changes], [("LEFT", 1), ("LEFT", 2)])
        self.assertTrue(changes[-1][0].endswith(r"\ No newline at end of file"))

    def test_mismatched_pr_file_metadata_prevents_recovery(self):
        before, after = b"old\n", b"new\n"
        fixture, ns = self.make_fixture({"source.js": before}, {"source.js": after},
                                       [file_info("source.js", after, 1, 1)])
        fixture.pr_files[0]["additions"] = 2
        self.assert_incomplete(ns, "committed diff no longer matches")


if __name__ == "__main__":
    unittest.main()
