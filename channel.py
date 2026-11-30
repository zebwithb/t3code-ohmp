"""Build two signed desktop versions on bootstrap, then replay the last published installer."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

REPO = 'zebwithb/t3code-ohmp'
PATTERN = re.compile(r'v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-nightly\.(\d{8})\.)(0|[1-9]\d*)\Z')
PROVIDER = Path(__file__).with_name('provider')
RECORDED = re.compile(r'Provider patch set `(sha256:[0-9a-f]{64})`')


def gh(*args):
    return subprocess.check_output(['gh', *args], encoding='utf-8').strip()


def releases():
    rows = json.loads(gh('api', '--paginate', '--slurp', f'repos/{REPO}/releases?per_page=100'))
    return [r for page in rows for r in page]


def ver(tag):
    m = PATTERN.fullmatch(tag)
    if not m:
        raise ValueError(f'Not a nightly tag: {tag}')
    semver, date = m[1].split('-nightly.')
    return (*map(int, semver.split('.')), int(date.rstrip('.')), int(m[3]))


def sha(value):
    if not re.fullmatch('[0-9a-f]{40}', value):
        raise ValueError('Expected immutable source commit')
    return value


def asset(version):
    return f'T3-Code-OHMP-{version}-x64.exe'


def build(slot, source, upstream, version):
    ver('v' + version); ver(upstream)
    return dict(slot=slot, source=sha(source), upstream=upstream, version=version)


def provider_digest(root=PROVIDER):
    """Hash the OHMP patch series and its build script as Git stores them.

    .gitattributes commits these files with LF, so CRLF->LF only undoes a working-tree
    conversion; the digest matches on Windows, Linux and local checkouts."""
    files = sorted(root.glob('*.patch'), key=lambda p: p.name) + [root/'build.ps1']
    h = hashlib.sha256()
    for path in files:
        body = path.read_bytes().replace(b'\r\n', b'\n'); name = path.name.encode()
        h.update(b'%d:%s\0%d:' % (len(name), name, len(body))); h.update(body)
    return 'sha256:'+h.hexdigest()


def recorded_provider(release):
    """Provider digest stated in a release's notes; None for releases that predate it."""
    found = RECORDED.findall(release.get('body') or '')
    return found[0] if len(found) == 1 else None


def make_plan(sync, rows, bootstrap, provider):
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', provider):
        raise ValueError('Invalid provider digest')
    if type(sync['changed']) is not bool:
        raise ValueError('Invalid source plan')
    source = sha(sync['source_sha'] if sync['changed'] else sync['base_sha'])
    upstream = sync['upstream_tag'] if sync['changed'] else sync['base_upstream_tag']
    ver(upstream)
    named = [r for r in rows if PATTERN.fullmatch(r['tag_name'])]
    published = sorted((r for r in named if not r['draft'] and r['prerelease']), key=lambda r: ver(r['tag_name']), reverse=True)
    previous = published[0] if published else None
    # A changed provider patch series ships alone on the same product source. A release without a recorded digest counts as different.
    if previous and previous['target_commitish'] == source and recorded_provider(previous) == provider:
        return {'active': False, 'matrix': []}
    # Reserve 100 revisions per upstream build; drafts consume a number but never reach the feed.
    m = PATTERN.fullmatch(upstream); first = int(m[3])*100; limit = first + 100
    stem = 'v' + m[1]; revisions = [ver(r['tag_name'])[-1] for r in named if r['tag_name'].startswith(stem) and first <= ver(r['tag_name'])[-1] < limit]
    number = max([first-1, *revisions])+1
    if number >= limit:
        raise ValueError('Nightly revision range exhausted')
    version = m[1] + str(number); b = build('b', source, upstream, version)
    if previous:
        pv = previous['tag_name'][1:]; pa = asset(pv)
        files = [f for f in previous['assets'] if f['name'] == pa and f['state'] == 'uploaded']
        if len(files) != 1 or not re.fullmatch(r'sha256:[0-9a-f]{64}', files[0].get('digest') or ''):
            raise ValueError('Previous public release has no immutable installer digest')
        a = {'version': pv, 'sha256': files[0]['digest'][7:]}; matrix = [b]
    else:
        old = bootstrap['upstream_tag']; ver(old); bm = PATTERN.fullmatch(old)
        av = bm[1] + str(int(bm[3])*100)
        a = build('a', bootstrap['source_sha'], old, av); matrix = [a, b]
    if ver('v'+a['version']) >= ver('v'+version):
        raise ValueError('Candidate must advance the installed version; refusing a downgrade or same-version proof')
    return {'active': True, 'previous_public': bool(previous), 'provider': provider, 'a': a, 'b': b, 'matrix': matrix}


def previous(plan, dest):
    a = plan['a']; name = asset(a['version']); dest.mkdir(parents=True, exist_ok=True)
    gh('release','download','v'+a['version'],'--repo',REPO,'--pattern',name,'--dir',str(dest))
    with (dest/name).open('rb') as f:
        if hashlib.file_digest(f, 'sha256').hexdigest() != a['sha256']:
            raise ValueError('Published baseline installer bytes changed')


def publish(plan, directory):
    b = plan['b']; version = b['version']; tag = 'v'+version; ver(tag); sha(b['source'])
    provider = plan['provider']
    if provider_digest() != provider:
        raise ValueError('Provider patch set differs from the planned build. Re-plan.')
    names = [asset(version), asset(version)+'.blockmap', 'nightly.yml']
    def digest(path):
        with path.open('rb') as f:
            return 'sha256:'+hashlib.file_digest(f,'sha256').hexdigest()
    expected = {name: digest(directory/name) for name in names}
    existing = [r for r in releases() if r['tag_name'] == tag]
    if existing:
        raise ValueError('Release tag already exists. Re-plan; never retag or overwrite a published artifact.')
    run = f"https://github.com/{REPO}/actions/runs/{int(os.environ['GITHUB_RUN_ID'])}"
    notes = (f"Windows x64 personal-fleet prerelease. Upstream `{b['upstream']}`; source `{b['source']}`. "
             f"Provider patch set `{provider}`. "
             f"[Signed desktop Update, history, native child and scoped Stop proof]({run}). "
             'Not an official T3 Tools installer. This publisher is not publicly trusted.')
    gh('release','create',tag,'--repo',REPO,'--target',b['source'],'--draft','--prerelease','--title','T3 Code OHMP '+version,'--notes',notes,*(str(directory/n) for n in names))
    # Find drafts through the authenticated list (by-tag endpoints may omit drafts).
    draft, = [r for r in releases() if r['tag_name'] == tag]
    if not draft['draft'] or draft['target_commitish'] != b['source'] or {a['name']:a.get('digest') for a in draft['assets'] if a['state']=='uploaded'} != expected:
        raise ValueError('Draft asset hashes or source mismatch. Previous release stays current.')
    if recorded_provider(draft) != provider:
        raise ValueError('Draft notes do not record the provider patch set. Previous release stays current.')
    gh('release','edit',tag,'--repo',REPO,'--draft=false','--prerelease')
    print(f'https://github.com/{REPO}/releases/tag/{tag}')


def status(plan, state):
    if not plan['active']:
        return
    source = sha(plan['b']['source'])
    desc = {'pending': 'Building installers and exercising the Windows Update button',
            'success': 'Signed update, persisted history and native child Stop passed',
            'failure': 'Update proof did not pass. Previous release remains current.'}
    gh('api','--method','POST',f'repos/{REPO}/statuses/{source}',
       '-f','context=T3 OHMP / signed desktop update','-f','state='+state,'-f','description='+desc[state],
       '-f',f'target_url=https://github.com/{REPO}/actions/runs/{int(os.environ["GITHUB_RUN_ID"])}')


def main():
    p=argparse.ArgumentParser(description=__doc__); commands=p.add_subparsers(dest='command',required=True)
    q=commands.add_parser('plan'); q.add_argument('--sync',type=Path,required=True); q.add_argument('--out',type=Path,required=True)
    for cmd in ('previous','publish'):
        q=commands.add_parser(cmd); q.add_argument('--plan',type=Path,required=True); q.add_argument('--dir',type=Path,required=True)
    q=commands.add_parser('status'); q.add_argument('--plan',type=Path,required=True); q.add_argument('--state',choices=('pending','success','failure'),required=True)
    args=p.parse_args()
    if args.command=='plan':
        plan=make_plan(json.loads(args.sync.read_text()),releases(),json.loads(Path(__file__).with_name('bootstrap.json').read_text()),provider_digest()); args.out.write_text(json.dumps(plan,indent=2)+'\n',encoding='utf-8')
        if output:=os.environ.get('GITHUB_OUTPUT'):
            with open(output,'a',encoding='utf-8') as f:
                print('active='+json.dumps(plan['active']),file=f); print('matrix='+json.dumps({'include':plan['matrix']},separators=(',',':')),file=f)
                print('previous_public='+json.dumps(plan.get('previous_public',False)),file=f)
        print('Two-version update proof scheduled.' if plan['active'] else 'This exact product source and provider patch set are already published.')
    elif args.command=='status':
        status(json.loads(args.plan.read_text()),args.state)
    else:
        (previous if args.command=='previous' else publish)(json.loads(args.plan.read_text()),args.dir)

if __name__=='__main__':
    main()
