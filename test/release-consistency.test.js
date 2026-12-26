// 发布一致性门禁：所有 package/lock/clientVersion 与发布文档必须使用同一版本号
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

test('release · package/lock/clientVersion/文档版本一致', () => {
  const version = readJson('package.json').version;
  assert.match(version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/);

  for (const rel of [
    'package.json',
    'cli/package.json',
    'portable/package.json',
    'extensions/openclaw-channel-localchat/package.json',
  ]) {
    assert.equal(readJson(rel).version, version, `${rel} 版本不一致`);
  }

  for (const rel of ['package-lock.json', 'extensions/openclaw-channel-localchat/package-lock.json']) {
    const lock = readJson(rel);
    assert.equal(lock.version, version, `${rel} 顶层版本不一致`);
    assert.equal(lock.packages && lock.packages[''] && lock.packages[''].version, version, `${rel} 根包版本不一致`);
  }

  const gateway = fs.readFileSync(
    path.join(ROOT, 'extensions/openclaw-channel-localchat/gateway-client.js'),
    'utf8'
  );
  assert.ok(gateway.includes(`clientVersion: '${version}'`), '扩展 clientVersion 未同步');

  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes(version), 'README 未包含当前版本号');
  const notes = fs.readFileSync(path.join(ROOT, 'RELEASE-NOTES.md'), 'utf8');
  assert.ok(notes.includes(version), 'RELEASE-NOTES 未包含当前版本号');
});
