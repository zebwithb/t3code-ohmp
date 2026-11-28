import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from sync import candidate, git, MARKER, WORKFLOWS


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
        c=candidate(self.root,base,old,up,tag); self.assertEqual(c,candidate(self.root,base,old,up,tag))
        self.assertEqual(git(self.root,'show','-s','--format=%P',c),base+' '+up)
        for path,want in [('app','upstream B'),('provider','native'),(w,'fork workflow'),(MARKER,tag)]: self.assertEqual(git(self.root,'show',c+':'+path),want)
        self.assertEqual(git(self.root,'ls-tree',c,'--',WORKFLOWS+'/new.yml'),'')
        other=self.revision(base,{'app':'fork edit'});
        with self.assertRaises(subprocess.CalledProcessError): candidate(self.root,other,old,up,tag)
        self.assertEqual(git(self.root,'show',other+':app'),'fork edit')

if __name__=='__main__': unittest.main()
