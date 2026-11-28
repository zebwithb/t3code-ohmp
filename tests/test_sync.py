import os
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from sync import BRANCH, REPO, candidates, git, MARKER, plan, promote, publish_candidate_ref, WORKFLOWS


class MergeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup); self.root=Path(self.tmp.name)
        git(self.root, 'init', '-q'); git(self.root, 'config', 'user.name','Fixture'); git(self.root, 'config','user.email','test@invalid.example')
    def revision(self, parent, changes):
        git(self.root,'read-tree',parent or '--empty')
        for path,body in changes.items():
            obj=git(self.root,'hash-object','-w','--stdin',data=body.encode()); git(self.root,'update-index','--add','--cacheinfo','100644,'+obj+','+path)
        tree=git(self.root,'write-tree'); return git(self.root,'commit-tree',tree,*(['-p',parent] if parent else []),data=b'snapshot\n')
    def test_exact_source_both_parents_and_no_imported_actions(self):
        w=WORKFLOWS+'/nightly.yml'; tag='v0.1.14-nightly.20261128.5399'
        old=self.revision(None,{'app':'base',w:'official A'}); base=self.revision(old,{'provider':'native',w:'fork workflow',MARKER:'old'})
        up=self.revision(old,{'app':'upstream B',w:'official B',WORKFLOWS+'/new.yml':'upstream only'})
        c,head=candidates(self.root,base,old,up,tag); self.assertEqual(c,head)
        self.assertEqual((c,c),candidates(self.root,base,old,up,tag))
        self.assertEqual(git(self.root,'show','-s','--format=%P',c),base+' '+up)
        for path,want in [('app','upstream B'),('provider','native'),(w,'fork workflow'),(MARKER,tag)]: self.assertEqual(git(self.root,'show',c+':'+path),want)
        self.assertEqual(git(self.root,'ls-tree',c,'--',WORKFLOWS+'/new.yml'),'')
        other=self.revision(base,{'app':'fork edit'});
        with self.assertRaises(subprocess.CalledProcessError): candidates(self.root,other,old,up,tag)
        self.assertEqual(git(self.root,'show',other+':app'),'fork edit')

    def test_bootstrap_repair_fast_forwards_only_the_expected_sync_branch(self):
        tag='v0.1.14-nightly.20261128.5399'; branch='ohmp-sync/'+tag; w=WORKFLOWS+'/release.yml'
        old=self.revision(None,{'app':'upstream A',w:'official'})
        base=self.revision(old,{'provider':'discovery only',MARKER:'old',w:'fork'})
        repair=self.revision(base,{'provider':'usable from new threads'})
        up=self.revision(old,{'app':'upstream B'})
        prev,head=candidates(self.root,base,old,up,tag,repair)
        self.assertEqual(prev,candidates(self.root,base,old,up,tag)[1])
        self.assertEqual((prev,head),candidates(self.root,base,old,up,tag,repair))
        self.assertEqual(git(self.root,'show','-s','--format=%P',head),prev+' '+repair)
        for path,want in [('provider','usable from new threads'),('app','upstream B'),(w,'fork'),(MARKER,tag)]:
            self.assertEqual(git(self.root,'show',head+':'+path),want)
        remote=self.root/'remote.git'; git(self.root,'init','--bare','-q',str(remote))
        git(self.root,'remote','add','fork',str(remote))
        publish_candidate_ref(self.root,branch,prev,prev)
        origin={'full_name':REPO}
        pr=dict(number=1,html_url='fixture/pr/1',state='open',draft=False,base={'repo':origin,'ref':BRANCH},
                head={'repo':origin,'ref':branch,'sha':prev})
        prior='v0.1.14-nightly.20261128.5385'
        with (patch('sync.published',return_value=tag), patch('sync.inputs',return_value=(base,prior,old,up)),
              patch('sync.bootstrap_repair',return_value=repair), patch('sync.api',return_value=[pr])):
            pr['draft']=True
            with self.assertRaisesRegex(ValueError,'Sync PR changed'): plan(self.root)
            self.assertEqual(git(remote,'rev-parse','refs/heads/'+branch),prev)
            pr['draft']=False
            # GitHub's PR index still reports the pre-push head for the whole operation.
            planned=plan(self.root)
        self.assertEqual((planned['source_sha'],planned['pr_number']),(head,1))
        self.assertEqual(git(remote,'rev-parse','refs/heads/'+branch),head)
        changed=self.revision(head,{'provider':'user change'}); git(self.root,'push','fork',changed+':refs/heads/'+branch)
        with self.assertRaisesRegex(ValueError,'refusing to replace'):
            publish_candidate_ref(self.root,branch,prev,head)
        self.assertEqual(git(remote,'rev-parse','refs/heads/'+branch),changed)
        # At promotion the opposite race is unsafe: a stale PR can still report the proven head.
        pr['head']['sha']=head
        release=json.dumps(dict(draft=False,prerelease=True,tag_name=tag))
        def get(method,path):
            if method=='GET' and path=='pulls/1': return pr
            if method=='GET' and path==f'commits/{head}/status':
                return {'statuses':[dict(context='T3 OHMP / signed desktop update',state='success',
                                         target_url=f'https://github.com/{REPO}/actions/runs/123')]}
            self.fail(f'Unexpected API operation: {method} {path}')
        with (patch.dict(os.environ,GITHUB_RUN_ID='123'), patch('sync.gh',return_value=release),
              patch('sync.api',side_effect=get), patch('sync.inputs',return_value=(base,prior,old,up)),
              patch('sync.bootstrap_repair',return_value=repair)):
            with self.assertRaisesRegex(ValueError,'Live sync ref'): promote(self.root,planned)
        self.assertEqual(git(remote,'ls-remote','--refs',str(remote),'refs/heads/'+BRANCH),'')
        for invalid in (self.revision(repair,{'x':'unreviewed'}), self.revision(base,{w:'changed workflow'})):
            with self.assertRaisesRegex(ValueError,'product-only'): candidates(self.root,base,old,up,tag,invalid)

if __name__=='__main__': unittest.main()
