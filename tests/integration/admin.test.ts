import request from "supertest"
import { setup, teardown, reset, prisma } from "../helpers/db"
import { app } from "../../server/app"
import * as users from "../../server/users"
import oidc from "../../server/oidc"
import { Issuer, TokenSet } from 'openid-client'
import { vi } from 'vitest'

beforeAll(setup);
afterAll(teardown);
beforeEach(reset);

// ── /setup ────────────────────────────────────────────────────────────────────
describe('GET /setup', () => {
  it('ユーザーが0人のとき SPA シェルを返す', async () => {
    const res = await request(app).get('/setup');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<div id="app">');
  });

  it.each(['test', 'development', 'production'])('ユーザーが存在すると GET と POST を拒否する（%s）', async (env) => {
    await users.createUser({ username: 'existing', password: 'pass1234' });
    vi.stubEnv('NODE_ENV', env);
    try {
      await request(app).get('/setup').expect(302).expect('Location', '/');
      await request(app).post('/setup').type('form')
        .send({ username: 'admin', password: 'pass1234' })
        .expect(302).expect('Location', '/');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('POST /setup', () => {
  it('最初の管理者を作成し /admin にリダイレクト', async () => {
    const agent = request.agent(app);
    const res = await agent.post('/setup').type('form')
      .send({ username: 'admin', displayName: 'Administrator', password: 'pass1234' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/admin/users');

    const row = await prisma.user.findUnique({ where: { username: 'admin' } });
    expect(row!.role).toBe('admin');
  });

  it('必須項目欠如は /setup?error=missing にリダイレクト', async () => {
    const res = await request(app).post('/setup').type('form').send({ username: 'admin' });
    expect(res.headers.location).toBe('/setup?error=missing');
  });

  it('OIDC プロビジョニングと同時に実行されても初回管理者は1人だけ作成される', async () => {
    const [response, oidcUser] = await Promise.all([
      request(app).post('/setup').type('form').send({ username: 'local-admin', password: 'pass1234' }),
      users.findOrCreateOidcUser({ sub: 'first-oidc', name: 'OIDC User', email: null }),
    ]);

    expect(response.status).toBe(302);
    const localUser = await prisma.user.findUnique({ where: { username: 'local-admin' } });
    if (oidcUser.role === 'admin') {
      expect(response.headers.location).toBe('/');
      expect(localUser).toBeNull();
    } else {
      expect(oidcUser.role).toBe('user');
      expect(response.headers.location).toBe('/admin/users');
      expect(localUser?.role).toBe('admin');
    }
    expect(await prisma.user.count({ where: { role: 'admin' } })).toBe(1);
  });

  it('初回セットアップ後にユーザーが0人になっても再度開かない', async () => {
    await request(app).post('/setup').type('form')
      .send({ username: 'admin', password: 'pass1234' })
      .expect(302).expect('Location', '/admin/users');
    await prisma.user.deleteMany();

    await request(app).get('/setup').expect(302).expect('Location', '/');
  });

  it('OIDC で初期化した後はローカルセットアップを拒否する', async () => {
    const oidcUser = await users.findOrCreateOidcUser({ sub: 'first-oidc', name: 'OIDC Admin', email: null });
    expect(oidcUser.role).toBe('admin');

    await request(app).post('/setup').type('form')
      .send({ username: 'local-admin', password: 'pass1234' })
      .expect(302).expect('Location', '/');
  });
});

// ── /admin アクセス制御 ───────────────────────────────────────────────────────
describe('GET /admin', () => {
  beforeEach(() => users.createUser({ username: 'admin', password: 'pass1234', role: 'admin' }));

  it('未ログインは /login にリダイレクト', async () => {
    const res = await request(app).get('/admin/users');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login');
  });

  it('一般ユーザーは / にリダイレクト', async () => {
    await users.createUser({ username: 'bob', password: 'pass1234', role: 'user' });
    const agent = request.agent(app);
    await agent.post('/auth/local/login').type('form').send({ username: 'bob', password: 'pass1234' });
    const res = await agent.get('/admin/users');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
  });

  it('admin ロールは SPA シェルを返す', async () => {
    const agent = request.agent(app);
    await agent.post('/auth/local/login').type('form').send({ username: 'admin', password: 'pass1234' });
    const res = await agent.get('/admin/users');
    expect(res.status).toBe(200);
    expect(res.text).toContain('<div id="app">');
  });
});

// ── admin ユーザー CRUD ────────────────────────────────────────────────────────
describe('admin ユーザー API', () => {
  let agent: ReturnType<typeof request.agent>;

  beforeEach(async () => {
    await users.createUser({ username: 'admin', password: 'pass1234', role: 'admin' });
    agent = request.agent(app);
    await agent.post('/auth/local/login').type('form').send({ username: 'admin', password: 'pass1234' });
  });

  it('ユーザー一覧を返す', async () => {
    const res = await agent.get('/admin/api/users');
    expect(res.status).toBe(200);
    expect(res.body).toBeInstanceOf(Array);
    expect(res.body[0].username).toBe('admin');
    expect(res.body[0]).not.toHaveProperty('password_hash');
  });

  it('ユーザーを作成できる', async () => {
    const res = await agent.post('/admin/api/users')
      .send({ username: 'newuser', password: 'pass1234', role: 'user' });
    expect(res.status).toBe(201);
    expect(res.body.username).toBe('newuser');
    expect(res.body.role).toBe('user');
  });

  it('ユーザー名重複は 409', async () => {
    await agent.post('/admin/api/users').send({ username: 'dup', password: 'pass1234' });
    const res = await agent.post('/admin/api/users').send({ username: 'dup', password: 'other' });
    expect(res.status).toBe(409);
  });

  it('必須項目欠如は 400', async () => {
    const res = await agent.post('/admin/api/users').send({ username: 'nobody' });
    expect(res.status).toBe(400);
  });

  it('ユーザーを更新できる', async () => {
    const created = await agent.post('/admin/api/users')
      .send({ username: 'bob', password: 'pass1234', role: 'user' });
    const res = await agent.patch(`/admin/api/users/${created.body.id}`)
      .send({ role: 'admin', displayName: 'Bob Admin' });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe('admin');
    expect(res.body.display_name).toBe('Bob Admin');
  });

  it('自分自身のロール変更は 400', async () => {
    const meRes = await agent.get('/admin/api/me');
    const myId  = meRes.body.sub.replace('local:', '');
    const res   = await agent.patch(`/admin/api/users/${myId}`).send({ role: 'user' });
    expect(res.status).toBe(400);
  });

  it('ユーザーを削除できる', async () => {
    const created = await agent.post('/admin/api/users')
      .send({ username: 'todelete', password: 'pass1234' });
    const res = await agent.delete(`/admin/api/users/${created.body.id}`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(await users.findById(created.body.id)).toBeNull();
  });

  it('非 admin は /admin/api/* が 403', async () => {
    await users.createUser({ username: 'bob', password: 'pass1234', role: 'user' });
    const bobAgent = request.agent(app);
    await bobAgent.post('/auth/local/login').type('form').send({ username: 'bob', password: 'pass1234' });
    const res = await bobAgent.get('/admin/api/users');
    expect(res.status).toBe(403);
  });

  it('降格後は既存セッションから管理 API と管理画面にアクセスできない', async () => {
    const target = await users.createUser({ username: 'other-admin', password: 'pass1234', role: 'admin' });
    const targetAgent = request.agent(app);
    await targetAgent.post('/auth/local/login').type('form').send({ username: target.username, password: 'pass1234' });
    await targetAgent.get('/admin/api/me').expect(200);

    await agent.patch(`/admin/api/users/${target.id}`).send({ role: 'user' }).expect(200);

    await targetAgent.get('/admin/api/users').expect(403);
    await targetAgent.get('/admin/users').expect(302).expect('Location', '/');
    const me = await targetAgent.get('/api/me').expect(200);
    expect(me.body).toMatchObject({ authenticated: true, user: { role: 'user' } });
  });

  it('OIDC 管理者の既存セッションにも降格が反映される', async () => {
    const issuer = new Issuer({ issuer: 'https://idp.example', authorization_endpoint: 'https://idp.example/authorize' });
    const client = new issuer.Client({ client_id: 'watasu' });
    const tokens = new TokenSet();
    vi.spyOn(tokens, 'claims').mockReturnValue({
      sub: 'oidc-admin', iss: 'https://idp.example', aud: 'watasu', iat: 0, exp: 1,
    });
    vi.spyOn(client, 'callback').mockResolvedValue(tokens);
    const provider = vi.spyOn(oidc, 'client', 'get').mockReturnValue(client);
    try {
      const target = await users.findOrCreateOidcUser({ sub: 'oidc-admin', name: 'OIDC Admin', email: null });
      await agent.patch(`/admin/api/users/${target.id}`).send({ role: 'admin' }).expect(200);
      const targetAgent = request.agent(app);
      await targetAgent.get('/auth/login').expect(302);
      await targetAgent.get('/auth/callback?code=test-code').expect(302).expect('Location', '/');
      await targetAgent.get('/admin/api/me').expect(200).expect({ sub: `oidc:${target.id}` });

      await agent.patch(`/admin/api/users/${target.id}`).send({ role: 'user' }).expect(200);

      await targetAgent.get('/admin/api/me').expect(403);
      const me = await targetAgent.get('/api/me').expect(200);
      expect(me.body).toMatchObject({ authenticated: true, user: { role: 'user' } });
    } finally {
      provider.mockRestore();
    }
  });
});
