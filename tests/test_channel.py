from pathlib import Path
import tempfile
import unittest
from channel import asset, make_plan, provider_digest, recorded_provider

A = 'a'*40
B = 'b'*40
OLD = 'v0.1.14-nightly.20261128.5385'
NEW = 'v0.1.14-nightly.20261128.5399'
BOOT = dict(source_sha=A, upstream_tag=OLD)
SYNC = dict(changed=True, base_sha=A, base_upstream_tag=OLD, source_sha=B, upstream_tag=NEW)
P1 = 'sha256:'+'1'*64
P2 = 'sha256:'+'2'*64


def release(source, version, *, draft=False, provider=P1):
    body = 'Upstream `x`; source `y`. ' + (f'Provider patch set `{provider}`. ' if provider else '') + 'Not official.'
    return dict(target_commitish=source,tag_name='v'+version,draft=draft,prerelease=True,body=body,
                assets=[dict(name=asset(version),state='uploaded',digest='sha256:'+'e'*64)])


class ChannelTest(unittest.TestCase):
    def test_bootstrap_and_subsequent_update_install_the_correct_baseline(self):
        first = make_plan(SYNC, [], BOOT, P1)
        self.assertEqual([(x['slot'], x['source'], x['version'].split('.')[-1]) for x in first['matrix']], [('a', A, '538500'), ('b', B, '539900')])
        self.assertEqual(first['provider'], P1)
        prev = release(A, first['a']['version'])
        second = make_plan(SYNC, [prev], BOOT, P1)
        self.assertTrue(second['previous_public']); self.assertEqual(second['matrix'], [second['b']]); self.assertEqual(second['a']['sha256'], 'e'*64)
        prev['assets'].clear()
        with self.assertRaisesRegex(ValueError, 'immutable installer digest'): make_plan(SYNC, [prev], BOOT, P1)

    def test_promoted_but_unpublished_source_recovers_without_retagging_or_downgrading(self):
        s=dict(changed=False,base_sha=B,base_upstream_tag=NEW)
        last=release(A, '0.1.14-nightly.20261128.538500'); pending=release(B, '0.1.14-nightly.20261128.539900', draft=True)
        repair=make_plan(s,[pending,last],BOOT,P1); self.assertEqual(repair['b']['version'],'0.1.14-nightly.20261128.539901')
        pending['draft']=False; self.assertFalse(make_plan(s,[pending,last],BOOT,P1)['active'])
        with self.assertRaisesRegex(ValueError,'downgrade'): make_plan(dict(s,base_sha='c'*40,base_upstream_tag=OLD),[pending],BOOT,P1)

    def test_provider_patch_set_change_ships_the_same_source_as_the_next_revision(self):
        up = 'v0.1.14-nightly.20261129.5452'; s = dict(changed=False, base_sha=B, base_upstream_tag=up)
        older = release(B, '0.1.14-nightly.20261129.545200')
        for recorded in (P1, P2, None):
            last = release(B, '0.1.14-nightly.20261129.545201', provider=recorded)
            plan = make_plan(s, [last, older], BOOT, P1)
            if recorded == P1:
                self.assertEqual(plan, {'active': False, 'matrix': []}); continue
            self.assertTrue(plan['active'], recorded)
            self.assertEqual((plan['b']['source'], plan['b']['version'], plan['provider']), (B, '0.1.14-nightly.20261129.545202', P1))
            self.assertEqual((plan['a']['version'], plan['matrix']), ('0.1.14-nightly.20261129.545201', [plan['b']]))
        last = release(A, '0.1.14-nightly.20261129.545201', provider=P1)
        self.assertEqual(make_plan(dict(s, base_sha=B), [last], BOOT, P1)['b']['version'], '0.1.14-nightly.20261129.545202')
        self.assertEqual(make_plan(SYNC, [release(A, '0.1.14-nightly.20261128.538500')], BOOT, P1)['b']['version'], '0.1.14-nightly.20261128.539900')
        with self.assertRaisesRegex(ValueError, 'provider digest'): make_plan(s, [last], BOOT, 'sha256:short')

    def test_recorded_provider_is_read_only_from_one_exact_line(self):
        self.assertEqual(recorded_provider(release(A, '0.1.14-nightly.20261128.538500')), P1)
        self.assertIsNone(recorded_provider(release(A, '0.1.14-nightly.20261128.538500', provider=None)))
        self.assertIsNone(recorded_provider({'body': None}))
        self.assertIsNone(recorded_provider({'body': f'Provider patch set `{P1}`. Provider patch set `{P2}`.'}))

    def test_provider_digest_covers_patches_and_build_script_independent_of_line_endings(self):
        with tempfile.TemporaryDirectory() as t:
            root = Path(t)
            def write(eol, files):
                for p in root.iterdir(): p.unlink()
                for name, text in files.items(): (root/name).write_bytes(text.replace('\n', eol).encode())
                return provider_digest(root)
            base = {'01-a.patch': '--- a\n+++ b\n', '02-b.patch': 'x\n', 'build.ps1': 'param()\n'}
            lf = write('\n', base)
            self.assertEqual(write('\r\n', base), lf)
            self.assertNotEqual(write('\n', {**base, '02-b.patch': 'y\n'}), lf)
            self.assertNotEqual(write('\n', {**base, 'build.ps1': 'param($x)\n'}), lf)
            self.assertNotEqual(write('\n', {**base, '03-c.patch': 'z\n'}), lf)
            self.assertNotEqual(write('\n', {**base, '01-a.patch': '--- a\n+++ b\nx\n', '02-b.patch': ''}), lf)
            write('\n', base); (root/'notes.txt').write_text('ignored')
            self.assertEqual(provider_digest(root), lf)
            self.assertRegex(provider_digest(), r'\Asha256:[0-9a-f]{64}\Z')

if __name__=='__main__': unittest.main()
