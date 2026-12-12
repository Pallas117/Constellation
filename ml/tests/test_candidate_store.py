"""GAU-302: training writes candidates to an untracked directory; only --promote writes ml/models/.

The nightly LaunchAgent runs in the live deploy checkout, so a candidate written to the git-tracked
ml/models/ left that checkout dirty. These tests run the real write and promote code in a throwaway
git repository holding a copy of ml/ and this repo's .gitignore, so the real checkout is never touched.

Run: python3 -I ml/tests/test_candidate_store.py   (also run by npm test via backend/ml-client/client.test.ts)
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ML_DIR = Path(__file__).resolve().parents[1]
REPO_DIR = ML_DIR.parent
sys.path.insert(0, str(ML_DIR / "train"))
sys.path.insert(0, str(ML_DIR))

import train_kp  # noqa: E402

HAS_GIT = shutil.which("git") is not None


def git(repo: Path, *args: str) -> str:
  return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=True).stdout


def env_without_override(**extra: str) -> dict:
  env = {k: v for k, v in os.environ.items() if k != train_kp.CANDIDATES_ENV}
  env.update(extra)
  return env


@unittest.skipUnless(HAS_GIT, "git not found")
class ScratchRepo(unittest.TestCase):
  """A git repo with this checkout's .gitignore and ml/ code + committed ml/models/."""

  def setUp(self):
    self.repo = Path(tempfile.mkdtemp())
    self.addCleanup(shutil.rmtree, self.repo, True)
    shutil.copy(REPO_DIR / ".gitignore", self.repo / ".gitignore")
    (self.repo / "ml" / "train").mkdir(parents=True)
    shutil.copy(ML_DIR / "kp_model.py", self.repo / "ml" / "kp_model.py")
    for name in ("train_kp.py", "omni.py", "nightly.py"):
      shutil.copy(ML_DIR / "train" / name, self.repo / "ml" / "train" / name)
    models = self.repo / "ml" / "models"
    models.mkdir()
    (models / "old-promoted.json").write_text(json.dumps(self.spec("old-promoted")))
    (models / "registry.json").write_text(json.dumps(
      {"models": [{"version": "old-promoted", "file": "old-promoted.json", "status": "promoted"}]}, indent=2) + "\n")
    (models / "promoted.json").write_text(json.dumps({"file": "old-promoted.json", "version": "old-promoted"}) + "\n")
    git(self.repo, "init", "-q")
    git(self.repo, "add", "-A")
    git(self.repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "base")

  @staticmethod
  def spec(version: str, passed: bool = True) -> dict:
    from kp_model import FEATURE_NAMES
    n = len(FEATURE_NAMES)
    return {
      "version": version, "feature_names": FEATURE_NAMES,
      "scaler": {"mean": [0.0] * n, "std": [1.0] * n}, "members": [],
      "gate": {"passed": passed},
      "metrics": {"test": {"mae": 0.6}, "validation": {"mae": 0.5}},
      "training": {"trained_at": "2026-12-11T00:00:00+00:00"},
    }

  def py(self, code: str, env: dict = None, check: bool = True) -> subprocess.CompletedProcess:
    """Run code with the scratch repo's train_kp imported, as the nightly job's subprocess does."""
    prelude = ("import json, sys; sys.path.insert(0, sys.argv[1]); sys.path.insert(0, sys.argv[2]); "
               "import train_kp\n")
    out = subprocess.run([sys.executable, "-I", "-c", prelude + code,
                          str(self.repo / "ml" / "train"), str(self.repo / "ml")],
                         capture_output=True, text=True, cwd=self.repo, env=env or env_without_override())
    if check:
      self.assertEqual(out.returncode, 0, out.stderr)
    return out

  def save(self, version: str, passed: bool = True, env: dict = None) -> subprocess.CompletedProcess:
    return self.py(f"train_kp.save_candidate(json.loads({json.dumps(json.dumps(self.spec(version, passed)))}), 'fp')",
                   env=env)

  def models_status(self) -> str:
    return git(self.repo, "status", "--porcelain", "--", "ml/models")


class DefaultRunTest(ScratchRepo):
  def test_nightly_default_leaves_ml_models_clean(self):
    self.save("kp3h-mlp-v1-new")
    self.py("train_kp.mark_checked('kp3h-mlp-v1-new')")  # the unchanged-night path writes too
    self.assertEqual(self.models_status(), "")
    self.assertEqual(git(self.repo, "status", "--porcelain"), "")  # data/ml/ is gitignored
    cand = self.repo / "data" / "ml"
    self.assertTrue((cand / "kp3h-mlp-v1-new.json").is_file())
    reg = json.loads((cand / "registry.json").read_text())
    self.assertEqual(reg["models"][-1]["version"], "kp3h-mlp-v1-new")
    self.assertEqual(reg["models"][-1]["status"], "candidate")

  def test_skip_if_unchanged_finds_the_candidate_in_the_new_place(self):
    self.save("kp3h-mlp-v1-new")
    out = self.py("reg = train_kp.load_registry(); "
                  "print(bool(train_kp.already_trained(reg, 'kp3h-mlp-v1-new', 'fp')))")
    self.assertEqual(out.stdout.strip(), "True")

  def test_mark_checked_stamps_and_moves_the_entry_last(self):
    self.save("kp3h-mlp-v1-a")
    self.save("kp3h-mlp-v1-b")
    self.py("train_kp.mark_checked('kp3h-mlp-v1-a')")
    reg = json.loads((self.repo / "data" / "ml" / "registry.json").read_text())
    self.assertEqual([m["version"] for m in reg["models"]], ["kp3h-mlp-v1-b", "kp3h-mlp-v1-a"])
    self.assertGreater(reg["models"][-1]["checked_at"], reg["models"][-1]["trained_at"])


class OverrideTest(ScratchRepo):
  def test_override_env_receives_candidates_and_registry(self):
    target = Path(tempfile.mkdtemp())
    self.addCleanup(shutil.rmtree, target, True)
    self.save("kp3h-mlp-v1-env", env=env_without_override(GAUSS_ML_MODELS_DIR=str(target)))
    self.assertTrue((target / "kp3h-mlp-v1-env.json").is_file())
    self.assertEqual(json.loads((target / "registry.json").read_text())["models"][-1]["version"], "kp3h-mlp-v1-env")
    self.assertFalse((self.repo / "data" / "ml").exists())
    self.assertEqual(git(self.repo, "status", "--porcelain"), "")

  def test_override_into_ml_models_is_refused(self):
    for bad in (str(self.repo / "ml" / "models"), str(self.repo / "ml" / "models" / "sub"), "relative/dir"):
      out = self.py("train_kp.candidates_dir()", env=env_without_override(GAUSS_ML_MODELS_DIR=bad), check=False)
      self.assertNotEqual(out.returncode, 0, bad)
      self.assertIn("GAUSS_ML_MODELS_DIR", out.stderr)
    self.assertEqual(self.models_status(), "")


class PromoteTest(ScratchRepo):
  def promote(self, name: str, check: bool = True) -> subprocess.CompletedProcess:
    out = subprocess.run([sys.executable, "-I", str(self.repo / "ml" / "train" / "train_kp.py"), "--promote", name],
                         capture_output=True, text=True, cwd=self.repo, env=env_without_override())
    if check:
      self.assertEqual(out.returncode, 0, out.stderr)
    return out

  def test_promotion_writes_ml_models(self):
    self.save("kp3h-mlp-v1-good")
    self.promote("kp3h-mlp-v1-good.json")
    models = self.repo / "ml" / "models"
    self.assertEqual(json.loads((models / "kp3h-mlp-v1-good.json").read_text())["version"], "kp3h-mlp-v1-good")
    self.assertEqual(json.loads((models / "promoted.json").read_text())["file"], "kp3h-mlp-v1-good.json")
    reg = {m["version"]: m for m in json.loads((models / "registry.json").read_text())["models"]}
    self.assertEqual(reg["kp3h-mlp-v1-good"]["status"], "promoted")
    self.assertEqual(reg["old-promoted"]["status"], "retired")
    self.assertNotIn("checked_at", reg["kp3h-mlp-v1-good"])
    status = self.models_status()
    self.assertIn("ml/models/kp3h-mlp-v1-good.json", status)
    self.assertIn("ml/models/promoted.json", status)
    cand = json.loads((self.repo / "data" / "ml" / "registry.json").read_text())["models"]
    self.assertEqual(cand[-1]["status"], "promoted")

  def test_failed_candidate_is_refused_and_ml_models_untouched(self):
    self.save("kp3h-mlp-v1-bad", passed=False)
    out = self.promote("kp3h-mlp-v1-bad.json", check=False)
    self.assertNotEqual(out.returncode, 0)
    self.assertIn("did not pass the promotion gate", out.stderr)
    self.assertEqual(self.models_status(), "")

  def test_registry_and_paths_are_not_promotable(self):
    self.save("kp3h-mlp-v1-good")
    for name in ("registry.json", "promoted.json", "../../etc/passwd", "missing.json"):
      out = self.promote(name, check=False)
      self.assertNotEqual(out.returncode, 0, name)
    self.assertEqual(self.models_status(), "")


class RealCheckoutTest(unittest.TestCase):
  def test_default_dir_is_data_ml_in_this_checkout(self):
    with mock.patch.dict("os.environ", clear=True):
      self.assertEqual(train_kp.candidates_dir(), REPO_DIR / "data" / "ml")

  @unittest.skipUnless(HAS_GIT and (REPO_DIR / ".git").exists(), "not a git checkout")
  def test_default_dir_is_gitignored(self):
    probe = subprocess.run(["git", "-C", str(REPO_DIR), "check-ignore", "-q", "data/ml/registry.json"])
    self.assertEqual(probe.returncode, 0)


if __name__ == "__main__":
  unittest.main()
