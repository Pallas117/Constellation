"""Tests for the model registry (ml/models/registry.json): every version is unique, and entries
that never held a usable model are archived out of the live list (GAU-220).

Run: python3 -I ml/tests/test_registry.py   (also run by npm test via backend/ml-client/client.test.ts)
"""

import json
import unittest
from pathlib import Path
from typing import Dict, List

REGISTRY = Path(__file__).resolve().parents[1] / "models" / "registry.json"
LIVE_STATUSES = {"candidate", "promoted", "retired"}


def registry_problems(registry: Dict) -> List[str]:
  """Everything wrong with a registry document; empty when it is sound."""
  problems = []
  models = registry.get("models", [])
  archived = registry.get("archived", [])
  seen = set()
  for m in models + archived:
    version = m.get("version")
    if not version:
      problems.append(f"entry without a version: {m}")
    elif version in seen:
      problems.append(f"duplicate model version: {version}")
    seen.add(version)
  for m in models:
    if m.get("status") not in LIVE_STATUSES:
      problems.append(f"{m.get('version')}: status {m.get('status')!r} belongs in 'archived', not 'models'")
  for m in archived:
    if m.get("status") != "archived":
      problems.append(f"{m.get('version')}: archived entry with status {m.get('status')!r}")
  return problems


class RegistryCheckTest(unittest.TestCase):
  def test_rejects_a_duplicate_version(self):
    reg = {"models": [{"version": "a", "status": "candidate"}, {"version": "a", "status": "candidate"}]}
    self.assertIn("duplicate model version: a", registry_problems(reg))

  def test_rejects_a_duplicate_across_live_and_archived(self):
    reg = {"models": [{"version": "a", "status": "promoted"}], "archived": [{"version": "a", "status": "archived"}]}
    self.assertIn("duplicate model version: a", registry_problems(reg))

  def test_rejects_an_invalid_entry_in_the_live_list(self):
    reg = {"models": [{"version": "u", "status": "invalid-no-training-data"}]}
    self.assertEqual(len(registry_problems(reg)), 1)

  def test_accepts_a_sound_registry(self):
    reg = {"models": [{"version": "a", "status": "promoted"}], "archived": [{"version": "b", "status": "archived"}]}
    self.assertEqual(registry_problems(reg), [])


class CheckedInRegistryTest(unittest.TestCase):
  def test_checked_in_registry_is_sound(self):
    registry = json.loads(REGISTRY.read_text())
    self.assertEqual(registry_problems(registry), [])

  def test_last_live_entry_is_a_trained_model(self):
    # scripts/ops/gauss-services.sh `check` reports models[-1] as the last learning run.
    last = json.loads(REGISTRY.read_text())["models"][-1]
    self.assertIn("gate", last)


if __name__ == "__main__":
  unittest.main()
