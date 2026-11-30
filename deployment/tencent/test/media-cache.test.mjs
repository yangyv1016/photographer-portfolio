import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import sharp from 'sharp';

test('Public image caches revalidate without storage reads while account and photo authorization remain authoritative', { timeout: 30000 }, async () => {
  const directory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const data = await mkdtemp(resolve(tmpdir(), 'yangyu-media-cache-'));
  const origin = 'http://127.0.0.1:18166';
  const now = Date.parse('2026-11-30T12:00:00Z');
  const password = randomUUID();
  const environment = {
    ...process.env, YANGYU_ROOT: directory, DATA_DIRECTORY: data, PUBLIC_ORIGIN: origin, PORT: '18166',
    STORAGE_BACKEND: 'cos', COS_BUCKET: 'test-1250000000', COS_REGION: 'ap-chengdu',
    COS_SECRET_ID: 'test-only-id', COS_SECRET_KEY: 'test-only-key',
  };
  const original = await sharp({ create: { width: 1400, height: 900, channels: 3, background: 'purple' } }).jpeg().toBuffer();
  const replacement = await sharp({ create: { width: 800, height: 800, channels: 3, background: 'blue' } }).jpeg().toBuffer();
  const callsPath = resolve(data, 'object-reads.txt');
  const originalPath = resolve(data, 'original.jpg');
  const replacementPath = resolve(data, 'replacement.jpg');
  const request = (path, options = {}) => fetch(origin + path, { redirect: 'manual', ...options });
  const storageReads = async () => (await readFile(callsPath, 'utf8')).trim().split('\n').filter(Boolean).length;
  let server, catalog, gallery, photographerGallery;
  try {
    const setup = spawn(process.execPath, ['app/setup-admin.mjs'], { cwd: directory, env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
    setup.stdin.end(JSON.stringify({ username: 'admin', password }));
    assert.equal((await once(setup, 'exit'))[0], 0);
    gallery = new DatabaseSync(resolve(data, 'gallery.sqlite'));
    gallery.prepare(`INSERT INTO photos (id,series,title,alt,src,image_key,photographer,is_sample,sort_order,created_at)
      VALUES ('cache-photo','scene','Cache photo','Cache photo','/api/media/yangyu/cache-photo','photos/cache.jpg','Owner',0,0,?)`)
      .run(new Date(now).toISOString());
    gallery.prepare('INSERT INTO object_sizes VALUES (?,?)').run('cache-photo', original.length);
    catalog = new DatabaseSync(resolve(data, 'platform.sqlite'));
    catalog.prepare('UPDATE users SET avatar_key=?,cover_key=?,directory_cover_key=? WHERE id=1')
      .run('photos/avatar.jpg', 'photos/cover.jpg', 'photos/directory.jpg');
    const storageId = randomUUID();
    const photographerId = Number(catalog.prepare(`INSERT INTO users
      (login_id,public_id,storage_id,password_hash,display_name,site_name,role,quota_bytes,created_at,subscription_plan,subscription_expires_at)
      SELECT 'finite-user','finite-user',?,password_hash,'Finite photographer','Finite photographer','photographer',quota_bytes,created_at,'monthly',? FROM users WHERE id=1`)
      .run(storageId, now + 3500).lastInsertRowid);
    const photographerDirectory = resolve(data, 'photographers', storageId);
    await mkdir(photographerDirectory, { recursive: true });
    new DatabaseSync(resolve(photographerDirectory, 'gallery.sqlite')).close();
    await writeFile(originalPath, original);
    await writeFile(replacementPath, replacement);
    await writeFile(callsPath, '');
    const stub = resolve(data, 'media-cache-cos-stub.mjs');
    await writeFile(stub, `import {readFile,appendFile} from 'node:fs/promises';
let clock=${now};
Date.now=()=>clock;
const original=await readFile(${JSON.stringify(originalPath)});
const replacement=await readFile(${JSON.stringify(replacementPath)});
globalThis.fetch=async(input,options)=>{
 const url=new URL(input);
 if(url.hostname!=='test-1250000000.cos.ap-chengdu.myqcloud.com'||options.redirect!=='error')throw new Error('Unexpected storage request');
 await appendFile(${JSON.stringify(callsPath)},url.pathname+'\\n');
 if(url.pathname==='/photos/slow.jpg'){await new Promise(resolve=>setTimeout(resolve,20));clock+=2000;}
 return new Response(url.pathname==='/photos/new-avatar.jpg'?replacement:original,{headers:{'Content-Type':'image/jpeg'}});
};`);
    server = spawn(process.execPath, ['--import', pathToFileURL(stub).href, 'app/server.mjs'], { cwd: directory, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
    let errors = '';
    server.stderr.on('data', chunk => { errors += chunk; });
    await new Promise((ready, reject) => {
      server.stdout.once('data', ready);
      server.once('error', reject);
      server.once('exit', code => reject(new Error('Media-cache server failed (' + code + '): ' + errors)));
    });
    const photoPath = '/api/media/yangyu/cache-photo';
    const first = await request(photoPath);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'private, max-age=3600, must-revalidate');
    assert.match(first.headers.get('vary'), /\bcookie\b/i);
    const originalTag = first.headers.get('etag');
    assert.match(originalTag, /^W\/"[^"\s]+"$/);
    assert.ok(!originalTag.includes('photos/') && !originalTag.includes('test-1250000000'));
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), original);
    const initialReads = await storageReads();
    assert.equal(initialReads, 1);
    for (const value of [originalTag, originalTag.slice(2), '"different", ' + originalTag, '*']) {
      const response = await request(photoPath, { headers: { 'If-None-Match': value } });
      assert.equal(response.status, 304, value);
      assert.equal(await response.text(), '');
      assert.equal(response.headers.get('etag'), originalTag);
      assert.equal(response.headers.get('cache-control'), 'private, max-age=3600, must-revalidate');
      assert.match(response.headers.get('vary'), /\bcookie\b/i);
    }
    assert.equal(await storageReads(), initialReads, 'Matching validators never read original storage');
    const preview = await request(photoPath + '?preview=1');
    assert.equal(preview.status, 200);
    const previewTag = preview.headers.get('etag');
    assert.notEqual(previewTag, originalTag, 'The resized representation has its own validator');
    assert.equal(preview.headers.get('cache-control'), 'private, max-age=3600, must-revalidate');
    assert.equal((await sharp(Buffer.from(await preview.arrayBuffer())).metadata()).format, 'webp');
    const previewReads = await storageReads();
    for (const name of await readdir(resolve(data, 'previews'))) {
      assert.match(name, /^[a-f0-9]{64}\.webp$/);
      await rm(resolve(data, 'previews', name));
    }
    const cachedPreview = await request(photoPath + '?preview=1', { headers: { 'If-None-Match': previewTag } });
    assert.equal(cachedPreview.status, 304);
    assert.equal(await cachedPreview.text(), '');
    assert.equal(await storageReads(), previewReads, 'A matching preview validator bypasses regeneration even after disk eviction');
    const wrongVariant = await request(photoPath + '?preview=1', { headers: { 'If-None-Match': originalTag } });
    assert.equal(wrongVariant.status, 200);
    assert.equal(wrongVariant.headers.get('etag'), previewTag);
    await wrongVariant.arrayBuffer();
    for (const kind of ['avatars', 'covers', 'directory-covers']) {
      const path = '/api/' + kind + '/yangyu';
      const response = await request(path);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, max-age=0, must-revalidate');
      const tag = response.headers.get('etag');
      assert.match(response.headers.get('vary'), /\bcookie\b/i);
      await response.arrayBuffer();
      const reads = await storageReads();
      const unchanged = await request(path, { headers: { 'If-None-Match': tag } });
      assert.equal(unchanged.status, 304);
      assert.equal(await storageReads(), reads);
      if (kind === 'avatars') {
        catalog.prepare('UPDATE users SET avatar_key=? WHERE id=1').run('photos/new-avatar.jpg');
        const changed = await request(path, { headers: { 'If-None-Match': tag } });
        assert.equal(changed.status, 200);
        assert.notEqual(changed.headers.get('etag'), tag);
        assert.deepEqual(Buffer.from(await changed.arrayBuffer()), replacement);
      }
    }
    const login = async username => {
      const response = await request('/login', { method: 'POST', headers: { Origin: origin }, body: new URLSearchParams({ username, password }) });
      assert.equal(response.status, 303);
      return response.headers.get('set-cookie').split(';')[0];
    };
    const adminCookie = await login('admin');
    for (const path of ['/api/admin/download?id=cache-photo', '/api/admin/export-image?id=cache-photo']) {
      const response = await request(path, { headers: { Cookie: adminCookie, 'If-None-Match': originalTag } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      assert.equal(response.headers.get('etag'), null);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), original);
    }
    assert.equal((await request('/finite-user')).status, 200);
    photographerGallery = new DatabaseSync(resolve(photographerDirectory, 'gallery.sqlite'));
    photographerGallery.prepare(`INSERT INTO photos (id,series,title,alt,src,image_key,photographer,is_sample,sort_order,created_at)
      VALUES ('finite-photo','scene','Finite photo','Finite photo','/api/media/finite-user/finite-photo','photos/finite.jpg','Finite photographer',0,0,?)`)
      .run(new Date(now).toISOString());
    const finitePath = '/api/media/finite-user/finite-photo';
    const finitePhoto = await request(finitePath);
    assert.equal(finitePhoto.status, 200);
    const seconds = Number(/max-age=(\d+)/.exec(finitePhoto.headers.get('cache-control'))[1]);
    assert.ok(seconds >= 0 && seconds <= 3, 'Cache freshness must end before the subscription does');
    const finiteTag = finitePhoto.headers.get('etag');
    await finitePhoto.arrayBuffer();
    photographerGallery.prepare(`INSERT INTO photos (id,series,title,alt,src,image_key,photographer,is_sample,sort_order,created_at)
      VALUES ('slow-photo','scene','Slow photo','Slow photo','/api/media/finite-user/slow-photo','photos/slow.jpg','Finite photographer',0,1,?)`)
      .run(new Date(now).toISOString());
    const slowPhoto = await request('/api/media/finite-user/slow-photo');
    assert.equal(slowPhoto.status, 200);
    const remainingSeconds = Number(/max-age=(\d+)/.exec(slowPhoto.headers.get('cache-control'))[1]);
    assert.ok(remainingSeconds <= 1, 'A slow storage read must reduce freshness using response time, not request start time');
    await slowPhoto.arrayBuffer();
    const ownerCookie = await login('finite-user');
    const deniedReads = await storageReads();
    const wrongGallery = await request('/api/media/finite-user/cache-photo', { headers: { 'If-None-Match': originalTag } });
    assert.equal(wrongGallery.status, 404);
    assert.equal(wrongGallery.headers.get('cache-control'), 'private, no-store');
    catalog.prepare('UPDATE users SET subscription_expires_at=? WHERE id=?').run(now, photographerId);
    const expired = await request(finitePath, { headers: { 'If-None-Match': finiteTag } });
    assert.equal(expired.status, 403);
    assert.equal(expired.headers.get('cache-control'), 'private, no-store');
    assert.equal(expired.headers.get('etag'), null);
    const owner = await request(finitePath, { headers: { Cookie: ownerCookie, 'If-None-Match': finiteTag } });
    assert.equal(owner.status, 304);
    assert.equal(owner.headers.get('cache-control'), 'private, max-age=0, must-revalidate');
    catalog.prepare('UPDATE users SET is_active=0 WHERE id=?').run(photographerId);
    const inactive = await request(finitePath, { headers: { Cookie: ownerCookie, 'If-None-Match': finiteTag } });
    assert.equal(inactive.status, 404);
    assert.equal(inactive.headers.get('cache-control'), 'private, no-store');
    catalog.prepare('UPDATE users SET is_active=1,deleted_at=? WHERE id=?').run(new Date(now).toISOString(), photographerId);
    assert.equal((await request(finitePath, { headers: { 'If-None-Match': finiteTag } })).status, 404);
    assert.equal(await storageReads(), deniedReads, 'Validators cannot bypass ownership, expiry, inactive or deleted-account checks');
    catalog.prepare('UPDATE users SET subscription_expires_at=? WHERE id=1').run(now);
    const administrator = await request(photoPath, { headers: { Cookie: adminCookie, 'If-None-Match': originalTag } });
    assert.equal(administrator.status, 304);
    assert.equal(administrator.headers.get('cache-control'), 'private, max-age=3600, must-revalidate', 'Administrators remain exempt from subscription expiry');
    gallery.prepare('DELETE FROM photos WHERE id=?').run('cache-photo');
    const missing = await request(photoPath, { headers: { 'If-None-Match': '*' } });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'private, no-store');
    assert.equal(missing.headers.get('etag'), null);
    assert.equal(await storageReads(), deniedReads);
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) { server.kill(); await once(server, 'exit'); }
    photographerGallery?.close();
    gallery?.close();
    catalog?.close();
    assert.ok(data.startsWith(resolve(tmpdir()) + sep + 'yangyu-media-cache-'));
    await rm(data, { recursive: true, force: true });
  }
});
