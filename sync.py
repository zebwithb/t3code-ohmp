"""Merge published official nightlies without running upstream code or granting it credentials."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
from channel import REPO, PATTERN, gh, sha, ver

UP = 'pingdotgg/t3code'
BRANCH = 'ohmp-nightly'
MARKER = '.ohmp-upstream-tag'
WORKFLOWS = '.github/workflows'


def api(method, path, body=None):
    args=['gh','api','--method',method,'repos/'+REPO+'/'+path]
    if body is not None: args.extend(['--input','-'])
    out=subprocess.check_output(args,input=json.dumps(body) if body is not None else None,encoding='utf-8')
    return json.loads(out) if out.strip() else None


def published():
    # GitHub lists newest releases first, mixed channels. Only build an available Windows release.
    for page in range(1,1001):
        rows=json.loads(gh('api',f'repos/{UP}/releases?per_page=40&page={page}'))
        for r in rows:
            t=r['tag_name']; m=PATTERN.fullmatch(t)
            if r['draft'] or not r['prerelease'] or not m: continue
            exe=f'T3-Code-{t[1:]}-x64.exe'; names={a['name'] for a in r['assets'] if a['state']=='uploaded'}
            if {exe,exe+'.blockmap','nightly.yml'} <= names: return t
        if len(rows)<40: break
    raise ValueError('No published upstream Windows nightly with feed and blockmap')


def git(repo,*args,data=None,env=None):
    return subprocess.check_output(['git','-c','core.hooksPath=/dev/null','-c','credential.helper=',
          '-c','credential.https://github.com.helper=!gh auth git-credential','-C',str(repo),*args],input=data,
          env={**os.environ,'GIT_TERMINAL_PROMPT':'0',**(env or {})}).decode('utf-8').strip()


def controlled_tree(repo, revision, base, marker=None):
    """Keep repository automation from the trusted base. Never import upstream Actions into the fork."""
    git(repo,'read-tree',revision)
    git(repo,'rm','--cached','-qrf','--ignore-unmatch','--',WORKFLOWS)
    if git(repo,'ls-tree',base,'--',WORKFLOWS):
        git(repo,'read-tree','--prefix='+WORKFLOWS+'/',base+':'+WORKFLOWS)
    if marker is not None:
        blob=git(repo,'hash-object','-w','--stdin',data=(marker+'\n').encode()); git(repo,'update-index','--add','--cacheinfo','100644,'+blob+','+MARKER)
    return git(repo,'write-tree')


def candidates(repo,base,old,up,tag,repair=None):
    git(repo,'merge-base','--is-ancestor',old,base); git(repo,'merge-base','--is-ancestor',old,up)
    date=git(repo,'show','-s','--format=%cI',up)
    env={f'GIT_{who}_{field}':v for who in ('AUTHOR','COMMITTER') for field,v in [('NAME','github-actions[bot]'),('EMAIL','41898282+github-actions[bot]@users.noreply.github.com'),('DATE',date)]}
    def commit_tree(tree,*parents,msg):
        args=[a for parent in parents for a in ('-p',parent)]
        return git(repo,'commit-tree',tree,*args,data=(msg+'\n').encode(),env=env)
    old_tree=commit_tree(controlled_tree(repo,old,base),msg='Normalized upstream base')
    fork_side=commit_tree(git(repo,'rev-parse',base+'^{tree}'),old_tree,msg='Product changes')
    new_tree=commit_tree(controlled_tree(repo,up,base),old_tree,msg='Released upstream changes')
    tree=git(repo,'merge-tree','--write-tree',fork_side,new_tree); sha(tree)
    stamped=controlled_tree(repo,tree,base,tag)
    merged=commit_tree(stamped,base,up,msg='Merge released upstream '+tag+' into '+BRANCH)
    if repair is None: return merged,merged
    if git(repo,'show','-s','--format=%P',repair)!=base or git(repo,'diff','--name-only',base,repair,'--',MARKER,WORKFLOWS):
        raise ValueError('Bootstrap repair must be one product-only commit on the exact original base')
    tree=sha(git(repo,'merge-tree','--write-tree',merged,repair))
    return merged,commit_tree(tree,merged,repair,msg='Include qualified bootstrap source '+repair)


def bootstrap_repair(repo,base,prior):
    bootstrap=json.loads(Path(__file__).with_name('bootstrap.json').read_text(encoding='utf-8'))
    if prior!=bootstrap['upstream_tag'] or base==bootstrap['source_sha']: return None
    repair=sha(bootstrap['source_sha'])
    git(repo,'fetch','--quiet','--filter=blob:none','--no-tags','fork',repair)
    return repair


def fork_tip(repo,branch):
    remote=git(repo,'ls-remote','--refs','fork','refs/heads/'+branch)
    return sha(remote.split()[0]) if remote else None


def publish_candidate_ref(repo,branch,merged,head,pr=None):
    tip=fork_tip(repo,branch)
    if pr is not None:
        if tip is None: raise ValueError('Existing PR head ref disappeared')
        check_pr(pr,tip,branch)
    if tip==head: return
    if tip is not None and tip!=merged: raise ValueError('Existing sync branch changed; refusing to replace it')
    git(repo,'push','fork',head+':refs/heads/'+branch)


def refs(tag):
    ver(tag); return 'ohmp-sync/'+tag


def inputs(repo,tag):
    git(repo,'init','--quiet'); git(repo,'remote','add','fork','https://github.com/'+REPO+'.git'); git(repo,'remote','add','up','https://github.com/'+UP+'.git')
    git(repo,'fetch','--quiet','--filter=blob:none','--no-tags','fork','refs/heads/'+BRANCH+':refs/heads/base')
    base=sha(git(repo,'rev-parse','base')); prior=git(repo,'show',base+':'+MARKER); ver(prior); ver(tag)
    if ver(tag)<ver(prior): raise ValueError('Refusing to roll product source back')
    git(repo,'fetch','--quiet','--filter=blob:none','--no-tags','up','refs/tags/'+prior+':refs/ohmp/prior','refs/tags/'+tag+':refs/ohmp/next')
    old=sha(git(repo,'rev-parse','refs/ohmp/prior^{commit}')); up=sha(git(repo,'rev-parse','refs/ohmp/next^{commit}'))
    git(repo,'merge-base','--is-ancestor',old,base)
    return base,prior,old,up


def check_pr(pr,head,branch):
    if (pr['state'],pr['draft'],pr['base']['repo']['full_name'],pr['base']['ref'],pr['head']['repo']['full_name'],pr['head']['ref']) != ('open',False,REPO,BRANCH,REPO,branch):
        raise ValueError('Sync PR changed or belongs to a different source')
    if pr['head']['sha']!=head: raise ValueError(f"Sync PR head {pr['head']['sha']} does not match expected {head}")


def plan(repo):
    tag=published(); base,prior,old,up=inputs(repo,tag); out=dict(changed=tag!=prior,base_sha=base,base_upstream_tag=prior,source_sha=base,upstream_tag=tag,upstream_sha=up,pr_number=None,pr_url=None)
    if not out['changed']: return out
    merged,head=candidates(repo,base,old,up,tag,bootstrap_repair(repo,base,prior)); branch=refs(tag)
    prs=api('GET',f'pulls?state=open&base={BRANCH}&head={REPO.split("/")[0]}:{branch}')
    if len(prs)>1: raise ValueError('Ambiguous source PR')
    # PR metadata can lag a successful push. Bind an existing PR to the live ref before advancing it.
    pr=prs[0] if prs else None
    publish_candidate_ref(repo,branch,merged,head,pr)
    if pr is None:
        pr=api('POST','pulls',{'head':branch,'base':BRANCH,'title':'Sync upstream '+tag,'body':f'Released upstream `{UP}@{up}`. The signed Windows desktop Update, retained history and native-child proof must pass before promotion.'})
        check_pr(pr,head,branch)
    out.update(source_sha=head,pr_number=pr['number'],pr_url=pr['html_url']);print(pr['html_url'],flush=True)
    if f:=os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(f,'a',encoding='utf8') as s: print('Source-sync PR: '+pr['html_url'],file=s)
    return out


def promote(repo,p):
    tag=p['upstream_tag']; base,prior,old,up=inputs(repo,tag)
    if (base,prior,up)!=(p['base_sha'],p['base_upstream_tag'],p['upstream_sha']): raise ValueError('Release inputs changed. Re-plan without overwriting the feed.')
    release=json.loads(gh('api',f'repos/{UP}/releases/tags/{tag}'))
    if release['draft'] or not release['prerelease'] or release['tag_name']!=tag: raise ValueError('Upstream release withdrawn')
    head=sha(p['source_sha']); run=f'https://github.com/{REPO}/actions/runs/{int(os.environ["GITHUB_RUN_ID"])}'
    statuses=api('GET',f'commits/{head}/status')['statuses']
    verdict=[s for s in statuses if s['context']=='T3 OHMP / signed desktop update']
    if len(verdict)!=1 or (verdict[0]['state'],verdict[0]['target_url'])!=('success',run):
        raise ValueError('No passing signed desktop update proof from this release run')
    if not p['changed']:
        if base!=p['source_sha'] or tag!=prior: raise ValueError('Invalid unchanged source plan')
        return
    _,head=candidates(repo,base,old,up,tag,bootstrap_repair(repo,base,prior))
    if head!=p['source_sha']: raise ValueError('Reconstructed product tree no longer matches tested source')
    branch=refs(tag)
    pr=api('GET','pulls/'+str(int(p['pr_number']))); check_pr(pr,head,branch)
    if fork_tip(repo,branch)!=head: raise ValueError('Live sync ref no longer matches the proven PR head')
    # Normal fast-forward push: a racing product commit prevents promotion, never rewrites it.
    git(repo,'push','fork',head+':refs/heads/'+BRANCH)
    print('Promoted exact proven source '+head)


def main():
    p=argparse.ArgumentParser(description=__doc__); commands=p.add_subparsers(dest='command',required=True)
    q=commands.add_parser('plan');q.add_argument('--out',type=Path,required=True)
    q=commands.add_parser('promote');q.add_argument('--plan',type=Path,required=True); a=p.parse_args()
    with tempfile.TemporaryDirectory(prefix='fork-merge-') as temp:
        if a.command=='plan': a.out.write_text(json.dumps(plan(Path(temp)),indent=2)+'\n',encoding='utf8')
        else: promote(Path(temp),json.loads(a.plan.read_text()))

if __name__=='__main__': main()
