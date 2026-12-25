#!/usr/bin/env python3
"""Focused tests for credential scanning and log redaction."""

import importlib.util
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).parent / "import-obsidian.py"
SPEC = importlib.util.spec_from_file_location("import_obsidian", SCRIPT)
mod = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(mod)

FAKE_OPENAI_KEY = "sk-proj-" + ("a" * 24)
FAKE_NOTE = (
    f"Leaked credential {FAKE_OPENAI_KEY} must never appear in logs. "
    "Project notes with enough words to pass the default minimum word count. "
    "This paragraph exists so the importer treats the file as a real note "
    "rather than a short stub that would otherwise be filtered out before "
    "the credential scanner ever runs. The rest of this sentence keeps adding "
    "ordinary project language about meetings, decisions, follow-up tasks, "
    "owners, dates, and next steps so the body clearly exceeds fifty words."
)


class RedactionTests(unittest.TestCase):
    def test_scan_detects_openai_key(self):
        self.assertEqual(mod.detect_credential_pattern(FAKE_NOTE), "OpenAI/OpenRouter API key")

    def test_redact_removes_credential_value(self):
        redacted = mod.redact_sensitive(FAKE_NOTE)
        self.assertNotIn(FAKE_OPENAI_KEY, redacted)
        self.assertIn("[REDACTED]", redacted)

    def test_safe_log_text_redacts_exception_strings(self):
        message = mod.safe_log_text(f"request failed for {FAKE_OPENAI_KEY}")
        self.assertNotIn(FAKE_OPENAI_KEY, message)
        self.assertIn("[REDACTED]", message)


class DryRunLoggingTests(unittest.TestCase):
    def test_dry_run_logs_path_and_pattern_without_secret_value(self):
        with tempfile.TemporaryDirectory() as tmp:
            vault = Path(tmp)
            (vault / ".obsidian").mkdir()
            note = vault / "credentials.md"
            note.write_text(FAKE_NOTE, encoding="utf-8")

            result = subprocess.run(
                [sys.executable, str(SCRIPT), str(vault), "--dry-run", "--verbose", "--no-llm"],
                check=True,
                capture_output=True,
                text=True,
            )
            output = result.stdout + result.stderr
            self.assertIn("SKIPPED (credential pattern): credentials.md", output)
            self.assertIn("OpenAI/OpenRouter API key", output)
            self.assertNotIn(FAKE_OPENAI_KEY, output)
            self.assertIn("[REDACTED]", output)


if __name__ == "__main__":
    unittest.main()
