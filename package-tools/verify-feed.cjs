const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

async function verify() {
  const [mode, metadata, installer, version] = process.argv.slice(2);
  const c = yaml.load(fs.readFileSync(metadata, 'utf8'));
  if (mode === 'identity') {
    assert.equal(c.provider, 'github');
    assert.equal(c.owner, 'zebwithb');
    assert.equal(c.repo, 't3code-ohmp');
    assert.equal(c.channel, 'nightly');
    assert.match(c.updaterCacheDirName, /ohmp/i);
    const publishers = Array.isArray(c.publisherName) ? c.publisherName : [c.publisherName];
    assert.equal(publishers.length, 1);
    assert.ok(['CN=Zeb OHMP Nightly', 'Zeb OHMP Nightly'].includes(publishers[0]));
    assert.ok(c.verifyUpdateCodeSignature === undefined || c.verifyUpdateCodeSignature === true);
    assert.equal(c.host ?? 'github.com', 'github.com');
    assert.equal(c.protocol ?? 'https', 'https');
    for (const key of ['url', 'token', 'requestHeaders']) assert.ok(!(key in c), `Unexpected ${key} in public updater`);
    return;
  }
  assert.equal(mode, 'release');
  const name = `T3-Code-OHMP-${version}-x64.exe`;
  assert.equal(path.basename(installer), name);
  assert.equal(c.version, version);
  assert.equal(c.files.length, 1);
  assert.equal(c.files[0].url, name);
  assert.equal(c.files[0].size, fs.statSync(installer).size);
  const hash = createHash('sha512');
  for await (const data of fs.createReadStream(installer)) hash.update(data);
  const digest = hash.digest('base64');
  assert.equal(c.files[0].sha512, digest);
  assert.equal(c.path, name);
  assert.equal(c.sha512, digest);
}

verify().catch(error => { console.error(error.message); process.exitCode = 1; });
