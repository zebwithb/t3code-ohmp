"""Exercise the installed Electron updater and native T3/OHMP history on an ephemeral Windows host."""
import argparse
import contextlib
import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from types import SimpleNamespace
from urllib.request import urlopen

from mirror import hosted_only, mirror


def require(ok, message):
    if not ok: raise RuntimeError(message)


def wait(label, check, seconds):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        value=check()
        if value: return value
        time.sleep(.25)
    raise TimeoutError(label)


def parity():
    spec=importlib.util.spec_from_file_location('native_cards',Path(__file__).parents[1]/'qa/check-packaged.py')
    mod=importlib.util.module_from_spec(spec); spec.loader.exec_module(mod); return mod


def verify_file(path, thumb):
    command = """$ErrorActionPreference='Stop'
$s=Get-AuthenticodeSignature -LiteralPath $env:VERIFY_PATH
if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Thumbprint -cne $env:VERIFY_SIGNER -or !$s.TimeStamperCertificate) {
    throw "Authenticode rejected $($env:VERIFY_PATH): status=$($s.Status); signer=$($s.SignerCertificate.Thumbprint); timestamp=$([bool]$s.TimeStamperCertificate)"
}"""
    subprocess.run(['powershell.exe','-NoProfile','-NonInteractive','-Command',command],check=True,timeout=35,
                   env={**os.environ,'VERIFY_PATH':str(path),'VERIFY_SIGNER':thumb})


def installed_version(app):
    if not app.is_file(): return None
    try:
        r=subprocess.run([app,'-p',"JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')).version",app.parent/'resources/app.asar/package.json'],
                         env={**os.environ,'ELECTRON_RUN_AS_NODE':'1'},capture_output=True,text=True,timeout=8)
        return r.stdout.strip() if r.returncode==0 else None
    except (OSError, subprocess.TimeoutExpired): return None


def native_run(q,app,chromium,root,evidence,reopen=None):
    args=SimpleNamespace(node=app,server=app.parent/'resources/server.asar/apps/server/dist/bin.mjs',omp=app.parent/'resources/ohmp/omp.exe',
                         chromium=chromium,evidence_dir=evidence,installed=True,reopen=reopen)
    fixture=q.Fixture(); report={}
    with http.server.ThreadingHTTPServer(('127.0.0.1',0),q.ModelHandler) as server:
        server.fixture=fixture; thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
        try: q.run(args,root,fixture,server.server_port,report)
        finally:
            fixture.shutdown.set()
            for gate in fixture.release.values(): gate.set()
            server.shutdown(); thread.join(5)
    require(report['result']=='pass' and report['stopAbortedModelRequest'] and report['browserReload'],'Native child proof did not pass')
    return report


def saved(q,root,thread):
    settings=json.loads((root/'t3/userdata/settings.json').read_text(encoding='utf-8-sig'))
    # T3 stores settings sparsely: full-access is its schema default and may be omitted.
    require(settings.get('defaultRuntimeMode', 'full-access') == 'full-access', 'Effective runtime mode changed')
    require(settings.get('enableAgentBrowserAccess') is False and settings.get('storageCleanup', {}).get('logsAfterDays') == 37,
            'Nondefault agent browser permission or log retention did not survive')
    uri=(root/'t3/userdata/statev2.sqlite').as_uri()+'?mode=ro'
    with contextlib.closing(sqlite3.connect(uri,uri=True,timeout=5)) as db:
        kids=q.records(db,'subagents',thread); require(len(kids)==3,'Lost native child records')
        child_ids=[c['childThreadId'] for c in kids]; require(len(set(child_ids))==3 and all(c['origin']=='provider_native' for c in kids),'Not three distinct provider-native child threads')
        messages={t:q.records(db,'messages',t) for t in [thread,*child_ids]}
        require(q.PARENT_RESULT in json.dumps(messages[thread]) and any(q.CHILD_RESULT in json.dumps(messages[t]) for t in child_ids),'Missing saved parent or child reply')
        return {'children':kids,'messages':messages,'items':{t:q.records(db,'turn_items',t) for t in child_ids},
                'agentBrowserAccess':settings['enableAgentBrowserAccess'],'retention':settings['storageCleanup']['logsAfterDays']}


def main_pids(app):
    import psutil
    result=set()
    for proc in psutil.process_iter(['exe','cmdline']):
        try:
            if os.path.normcase(proc.info['exe'] or '')!=os.path.normcase(str(app)): continue
            cmd=proc.info['cmdline'] or []
            if not any(s.startswith(('--type=','--ms-enable-electron-run-as-node')) or 'server.asar' in s or s in ('-p','-e') for s in cmd[1:]): result.add(proc.pid)
        except (psutil.NoSuchProcess,psutil.AccessDenied): pass
    return result


def stop_installed_processes(install, deadline):
    import psutil
    owned = []
    for pid in psutil.pids():
        try:
            proc = psutil.Process(pid)
            image = proc.exe()
        except (psutil.AccessDenied, psutil.NoSuchProcess):
            continue
        # An NSIS relaunch can outlive A's job. Match the image in this run's new install,
        # not a process name, reused PID, or a system process that happens to hold a lock.
        if image and Path(image).is_relative_to(install):
            try:
                proc.kill()
            except psutil.NoSuchProcess:
                continue
            owned.append(proc)
    if owned:
        print(f'Waiting for {len(owned)} private install process(es) to exit', flush=True)
        _, alive = psutil.wait_procs(owned, timeout=max(0, deadline-time.monotonic()))
        if alive:
            raise TimeoutError('A private install process did not exit')


@contextlib.contextmanager
def proof_workspace(parent, *, cleanup_timeout=20):
    workspace = tempfile.TemporaryDirectory(prefix='t3-fork-proof-', dir=parent)
    root = Path(workspace.name).resolve()
    try:
        yield root
    finally:
        deadline = time.monotonic() + cleanup_timeout
        while True:
            stop_installed_processes(root/'Installed', deadline)
            try:
                workspace.cleanup()
                break
            except OSError as error:
                if getattr(error, 'winerror', None) not in (5, 32, 33, 145) or time.monotonic() >= deadline:
                    raise
                time.sleep(.2)


def click_update(q,app,root,evidence,version,report):
    from playwright.sync_api import sync_playwright, Error as BrowserError
    with socket.socket() as sock: sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
    url=f'http://127.0.0.1:{port}'
    env={k:v for k,v in os.environ.items() if not k.upper().startswith(('GH_','GITHUB_TOKEN','ACTIONS_','FLEET_','CSC_','WIN_CSC_'))}
    env.update(T3CODE_HOME=str(root/'t3'),PI_CODING_AGENT_DIR=str(root/'home/.omp/agent'),DO_NOT_TRACK='1',T3CODE_TELEMETRY_ENABLED='false',LANG='en_US.UTF-8')
    env.pop('ELECTRON_RUN_AS_NODE',None)
    with q.windows_job() as spawn:
        proc=spawn([app,'--remote-debugging-address=127.0.0.1',f'--remote-debugging-port={port}',f'--user-data-dir={root / "electron"}',
                    '--lang=en-US','--no-first-run','--mute-audio'],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        def ready():
            require(proc.poll() is None,'Installed desktop exited before the update UI opened')
            try:
                with urlopen(url+'/json/list',timeout=1) as f: return any(t['type']=='page' for t in json.load(f))
            except OSError: return False
        wait('Packaged Electron renderer never became available',ready,90)
        with sync_playwright() as pw:
            browser=pw.chromium.connect_over_cdp(url,timeout=15000)
            def control():
                for ctx in browser.contexts:
                    for page in ctx.pages:
                        if page.is_closed(): continue
                        initial=page.get_by_role('button',name=re.compile(r'^(Check for updates|Update .+ ready to download)',re.I))
                        if initial.count() and initial.first.is_visible(): return page
                return None
            page=wait('No normal desktop Update control',control,90); page.set_default_timeout(30000)
            check=page.get_by_role('button',name=re.compile(r'^Check for updates\b',re.I))
            if check.count() and check.first.is_visible() and check.first.is_enabled(): check.first.click()
            download=page.get_by_role('button',name=re.compile(r'^Update '+re.escape(version)+r' ready to download$',re.I))
            download.wait_for(timeout=90000); download.screenshot(path=str(evidence/'download-button.png')); download.click(); report['downloadClicked']=True
            install=page.get_by_role('button',name=re.compile(r'^Update '+re.escape(version)+r' downloaded\. Click to restart and install\.',re.I))
            install.wait_for(timeout=180000); install.screenshot(path=str(evidence/'install-button.png')); old=main_pids(app)
            page.on('dialog', lambda d: d.accept() if version in d.message and re.search('install|restart',d.message,re.I) else d.dismiss())
            install.click(no_wait_after=True); report['installClicked']=True
            native_tried=0.; confirmed=False
            def accepted():
                nonlocal confirmed,native_tried
                if proc.poll() is not None: return True
                if not confirmed and not page.is_closed():
                    try:
                        dialogs=page.get_by_role('dialog').or_(page.get_by_role('alertdialog')).filter(has_text=version)
                        if dialogs.count()==1 and dialogs.is_visible():
                            ok=dialogs.get_by_role('button',name=re.compile(r'^(OK|Yes|Install|Confirm|Restart)$',re.I))
                            if ok.count()==1: ok.click(timeout=2000); confirmed=True
                    except BrowserError:
                        if proc.poll() is not None: return True
                        raise
                if not confirmed and time.monotonic()-native_tried>2:
                    native_tried=time.monotonic(); out=subprocess.run(['powershell.exe','-NoProfile','-NonInteractive','-File',Path(__file__).with_name('confirm.ps1'),'-OwnerPid',str(proc.pid),'-Version',version],capture_output=True,text=True,timeout=9,check=True)
                    confirmed='accepted' in out.stdout
                return proc.poll() is not None
            wait('Install action did not close version A',accepted,60)
        wait('Signed installer did not replace A with B',lambda:installed_version(app)==version,160)
        wait('Updated desktop did not relaunch after the user action',lambda:main_pids(app)-old,70)
        report['updatedDesktopRelaunched']=True


def main():
    p=argparse.ArgumentParser(description=__doc__)
    for name in ('installer-a','installer-b','feed-dir','chromium','evidence-dir'): p.add_argument('--'+name,type=Path,required=True)
    for name in ('version-a','version-b','thumbprint'): p.add_argument('--'+name,required=True)
    a=p.parse_args(); hosted_only(); require(a.version_a!=a.version_b and re.fullmatch(r'[0-9A-F]{40}',a.thumbprint),'Invalid version pair or signer')
    evidence=a.evidence_dir.resolve(); evidence.mkdir(parents=True,exist_ok=False); report={'result':'fail','stage':'signatures','from':a.version_a,'to':a.version_b}
    try:
        for installer in (a.installer_a,a.installer_b): verify_file(installer,a.thumbprint)
        require((a.feed_dir/a.installer_b.name).samefile(a.installer_b),'Not serving the tested installer B')
        q=parity()
        with proof_workspace(os.environ['RUNNER_TEMP']) as root:
            dest=root/'Installed'; app=dest/'T3 Code OHMP.exe'; require(not dest.exists(),'Installation must start empty')
            report['stage']='install-A'; subprocess.run([a.installer_a,'/S','/D='+str(dest)],check=True,timeout=160)
            require(installed_version(app)==a.version_a,'Installed A manifest version mismatch'); verify_file(app,a.thumbprint)
            report['stage']='native-history-A'; first=native_run(q,app,a.chromium,root,evidence/'before'); before=saved(q,root,first['threadId'])
            report['stage']='desktop-update-button'
            with mirror(root,a.feed_dir.resolve(),a.installer_b) as requests:
                click_update(q,app,root,evidence,a.version_b,report)
                require('nightly.yml' in requests and a.installer_b.name in requests,'Desktop did not retrieve the candidate metadata and installer')
            verify_file(app,a.thumbprint); verify_file(dest/'resources/ohmp/omp.exe',a.thumbprint)
            report['stage']='native-history-B'; require(saved(q,root,first['threadId'])==before,'Update modified older native history')
            second=native_run(q,app,a.chromium,root,evidence/'after',(first['threadId'],first['runId']))
            require(first['threadId']!=second['threadId'] and second.get('openedPreUpgradeChild'),'B did not open the actual pre-upgrade child after a new durable turn')
            require(saved(q,root,first['threadId'])==before,'First B write or client reload changed pre-upgrade state')
            report.update(stage='cleanup',signedInstallerAndApp=True,historyAndSettingsPreserved=True,preUpgradeChildReopened=True,scopedStopBeforeAndAfter=True,signer=a.thumbprint)
        report.update(result='pass',stage='complete',proofWorkspaceRemoved=True)
    finally: (evidence/'result.json').write_text(json.dumps(report,indent=2)+'\n',encoding='utf-8')
    print(json.dumps(report))

if __name__=='__main__': main()
