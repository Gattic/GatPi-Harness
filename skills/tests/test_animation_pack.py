#!/usr/bin/env python3
"""Offline checks for the animation and rigging pack: ledger, shared scripts, catalog coverage and the retirement.

The scripts themselves run inside Blender through tests/test_blender_bundle.py (tests/blender/test_pack_*.py).
"""
from __future__ import annotations

import ast
import json
import pathlib
import shutil
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'tools'))
import check_animation_pack  # noqa: E402

LEDGER = check_animation_pack.load(ROOT)
CATALOG = {entry['name']: entry for entry in json.loads((ROOT / 'catalog.json').read_text(encoding='utf-8'))}
RETIRED = 'rigging-animation-retarget'


class AnimationPackTests(unittest.TestCase):
    def test_ledger_shared_scripts_and_unaccounted_files(self):
        self.assertEqual([], check_animation_pack.check(ROOT))

    def test_checker_detects_edits_diverging_copies_and_stray_files(self):
        with tempfile.TemporaryDirectory() as temp:
            root = pathlib.Path(temp)
            for skill in ('one', 'two'):
                script = root / 'skills' / skill / 'scripts' / 'bl.py'
                script.parent.mkdir(parents=True)
                script.write_text('SHARED = 1\n', encoding='utf-8')
            (root / 'research').mkdir()
            for other in check_animation_pack.OTHER_LEDGERS:
                (root / other).write_text('{"files": []}\n', encoding='utf-8')
            archive = check_animation_pack.digest(root / 'skills' / 'one' / 'scripts' / 'bl.py')
            ledger = {'source': {'archive_files': 2}, 'change_tags': {'edited': 'Edited after receipt.'}, 'files': [
                {'path': f'skills/{skill}/scripts/bl.py', 'archive_path': f'{skill}/scripts/bl.py',
                 'archive_sha256': archive, 'sha256': archive, 'changes': []} for skill in ('one', 'two')]}
            (root / check_animation_pack.LEDGER).write_text(json.dumps(ledger), encoding='utf-8')
            self.assertEqual([], check_animation_pack.check(root))
            (root / 'skills' / 'one' / 'scripts' / 'bl.py').write_text('SHARED = 2\n', encoding='utf-8')
            issues = check_animation_pack.check(root)
            self.assertTrue(any('digest differs' in issue for issue in issues))
            self.assertTrue(any('change tags' in issue for issue in issues))
            self.assertTrue(any('copies of scripts/bl.py differ' in issue for issue in issues))
            check_animation_pack.refresh(root)
            shutil.copy(root / 'skills' / 'one' / 'scripts' / 'bl.py', root / 'skills' / 'two' / 'scripts' / 'bl.py')
            check_animation_pack.refresh(root)
            self.assertTrue(all('change tags' in issue for issue in check_animation_pack.check(root)))
            (root / 'skills' / 'two' / 'notes.txt').write_text('stray', encoding='utf-8')
            self.assertTrue(any('no ledger accounts for' in issue for issue in check_animation_pack.check(root)))

    def test_pack_python_parses_and_writes_no_bytecode_into_skill_directories(self):
        for entry in LEDGER['files']:
            path = ROOT / entry['path']
            if path.suffix != '.py':
                continue
            lines = path.read_text(encoding='utf-8').splitlines()
            ast.parse('\n'.join(lines), filename=str(path))
            for number, line in enumerate(lines):  # a script that imports its neighbours must not leave __pycache__
                if 'sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))' in line:
                    self.assertIn('sys.dont_write_bytecode = True', lines[number + 1], entry['path'])

    def test_every_pack_skill_is_cataloged_with_its_files(self):
        helpers = {f'scripts/{name}' for name in LEDGER['helpers']}
        for skill, paths in check_animation_pack.files_by_skill(LEDGER).items():
            self.assertIn(skill, CATALOG, f'{skill} holds pack files but is not in the catalog')
            entry = CATALOG[skill]
            self.assertEqual(f'references/{skill}-guide.md', entry['refs'][0], f'{skill} must open with its guide')
            for relative in paths:
                if relative not in helpers:  # imported by the sibling scripts, or run the same way in every skill
                    self.assertIn(relative, entry['refs'], f'{skill} does not reference {relative}')
            for helper in helpers:
                self.assertIn(helper, paths, f'{skill} lacks the shared {helper}')

    def test_retired_skill_is_gone_from_every_live_surface(self):
        self.assertNotIn(RETIRED, CATALOG)
        self.assertFalse((ROOT / 'skills' / RETIRED).exists())
        live = [ROOT / 'AGENTS.md', ROOT / 'CATALOG.md', ROOT / 'manifest.json', ROOT / 'skills' / 'managed-skills.txt']
        live += [path for path in (ROOT / 'skills').rglob('*') if path.suffix in {'.md', '.py', '.json'}]
        live += list((ROOT / 'evals').glob('*.json')) + list((ROOT / 'tests').rglob('*.py'))
        named = [path.relative_to(ROOT).as_posix() for path in live
                 if path != pathlib.Path(__file__).resolve() and RETIRED in path.read_text(encoding='utf-8', errors='replace')]
        self.assertEqual([], named, 'the retired skill is still named')


if __name__ == '__main__':
    unittest.main()
