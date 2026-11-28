"""Disposable HTTPS mirror of the exact signed release files. No DNS or proxy redirection."""
import contextlib
from functools import partial
from hashlib import sha1
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import ssl
import subprocess
import threading
from urllib.parse import urlsplit


def hosted_only():
    allowed = {'GITHUB_ACTIONS':'true','RUNNER_ENVIRONMENT':'github-hosted','RUNNER_OS':'Windows',
               'GITHUB_REPOSITORY':'zebwithb/t3code-ohmp','GITHUB_REF':'refs/heads/ohmp-control'}
    if os.name!='nt' or any(os.environ.get(k)!=v for k,v in allowed.items()):
        raise RuntimeError('This proof may only change a disposable GitHub-hosted Windows runner')


@contextlib.contextmanager
def mirror(root, feed, installer):
    hosted_only()
    policy = Path(r'C:\Program Files\T3Code\policy.json')
    if policy.exists(): raise FileExistsError('Refusing to replace an existing managed policy')
    names = {'nightly.yml',installer.name,installer.name+'.blockmap'}; requests=[]
    class Handler(SimpleHTTPRequestHandler):
        def do_GET(self):
            p=urlsplit(self.path).path
            if p not in {'/'+n for n in names}: return self.send_error(404)
            requests.append(p[1:]); return super().do_GET()
        def log_message(self, *_): pass
    def command(*args): subprocess.run(args,check=True,capture_output=True,timeout=25)
    cert=root/'localhost.pem'; key=root/'localhost.key'; der=root/'localhost.cer'
    command('openssl','req','-new','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','1','-subj','/CN=localhost',
            '-addext','basicConstraints=critical,CA:FALSE','-addext','extendedKeyUsage=serverAuth',
            '-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',str(key),'-out',str(cert))
    command('openssl','x509','-in',str(cert),'-outform','DER','-out',str(der))
    fingerprint=sha1(der.read_bytes()).hexdigest(); created=False; made_dir=False
    # Separate short-lived TLS leaf for this one loopback endpoint only; never use the fleet signing key for TLS.
    # certutil defaults to LocalMachine. The protected CurrentUser Root can prompt without a desktop.
    command('certutil','-addstore','Root',str(der))
    try:
        with ThreadingHTTPServer(('127.0.0.1',0),partial(Handler,directory=str(feed))) as server:
            ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(cert,key); server.socket=ctx.wrap_socket(server.socket,server_side=True)
            if not policy.parent.exists(): policy.parent.mkdir(); made_dir=True
            with policy.open('x', encoding='utf-8') as f:
                created=True
                json.dump({'schemaVersion':1,'organization':'Disposable updater proof','limits':{'telemetry':False,'updates':{
                    'mode':'auto','allowNightly':True,'feedUrl':f'https://localhost:{server.server_port}/'}}},f)
            thread=threading.Thread(target=server.serve_forever,daemon=True); thread.start()
            try: yield requests
            finally: server.shutdown(); thread.join(5)
    finally:
        if created: policy.unlink()
        if made_dir: policy.parent.rmdir()
        command('certutil','-delstore','Root',fingerprint)
        key.unlink(missing_ok=True)
