import unittest
from channel import asset, make_plan

A = 'a'*40
B = 'b'*40
OLD = 'v0.1.14-nightly.20261128.5385'
NEW = 'v0.1.14-nightly.20261128.5399'
BOOT = dict(source_sha=A, upstream_tag=OLD)
SYNC = dict(changed=True, base_sha=A, base_upstream_tag=OLD, source_sha=B, upstream_tag=NEW)


def release(source, version, *, draft=False):
    return dict(target_commitish=source,tag_name='v'+version,draft=draft,prerelease=True,
                assets=[dict(name=asset(version),state='uploaded',digest='sha256:'+'e'*64)])


class ChannelTest(unittest.TestCase):
    def test_bootstrap_and_subsequent_update_install_the_correct_baseline(self):
        first = make_plan(SYNC, [], BOOT)
        self.assertEqual([(x['slot'], x['source'], x['version'].split('.')[-1]) for x in first['matrix']], [('a', A, '538500'), ('b', B, '539900')])
        prev = release(A, first['a']['version'])
        second = make_plan(SYNC, [prev], BOOT)
        self.assertTrue(second['previous_public']); self.assertEqual(second['matrix'], [second['b']]); self.assertEqual(second['a']['sha256'], 'e'*64)
        prev['assets'].clear()
        with self.assertRaisesRegex(ValueError, 'immutable installer digest'): make_plan(SYNC, [prev], BOOT)

    def test_promoted_but_unpublished_source_recovers_without_retagging_or_downgrading(self):
        s=dict(changed=False,base_sha=B,base_upstream_tag=NEW)
        last=release(A, '0.1.14-nightly.20261128.538500'); pending=release(B, '0.1.14-nightly.20261128.539900', draft=True)
        repair=make_plan(s,[pending,last],BOOT); self.assertEqual(repair['b']['version'],'0.1.14-nightly.20261128.539901')
        pending['draft']=False; self.assertFalse(make_plan(s,[pending,last],BOOT)['active'])
        with self.assertRaisesRegex(ValueError,'downgrade'): make_plan(dict(s,base_sha='c'*40,base_upstream_tag=OLD),[pending],BOOT)

if __name__=='__main__': unittest.main()
