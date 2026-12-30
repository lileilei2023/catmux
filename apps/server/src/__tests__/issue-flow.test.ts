import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { createRelayApp } from '../app.js';
import { MockRunner } from '../runners/mock.js';

const options = {dbPath: ':memory:', seedDefaultProject: false, startCron: false, autoRegisterApiSdk: false};

it('runs issue discovery in the SSH login environment and deduplicates imports', async () => {
  const calls: string[] = [];
  const handle = await createRelayApp({...options, remoteSshOpts: {
    execFileFn: async (_file, args) => {
      calls.push(args.at(-1)!);
      return {stdout: JSON.stringify([{number: 3, title: 'Test', body: 'details', labels: []}]), stderr: ''};
    },
  }});
  try {
    const cwd = '/srv/remote repo';
    const host = handle.db.createRemoteHost({name: 'Test', host: 'test.invalid', username: 'dev', default_cwd: cwd});
    const project = handle.db.createProject({name: 'SSH', remote_host_id: host.id, cwd});
    const run = () => handle.app.inject({method: 'POST', url: '/api/tasks/import-issues', payload: {project_id: project.id}});
    expect((await run()).json().items).toHaveLength(1);
    expect((await run()).json().skippedExisting).toBe(1);
    expect(calls[0]).toContain('-lc');
    expect(calls[0]).toContain(cwd);
    expect(calls[0]).toContain('gh');
  } finally { await handle.close(); }
});

it('groups issues into one isolated train task on master, preserving the project template', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'relay-flow-'));
  const handle = await createRelayApp({...options, runners: {native: new MockRunner()},
    ghExec: async args => ({stdout: args[1] === 'list' ? '[]' : 'https://github.com/example/test/pull/1', stderr:'', exitCode:0}),
  });
  try {
    const git = (...args: string[]) => execFileSync('git', args, {cwd});
    git('init', '-q', '-b', 'master');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'init');
    const project = handle.db.createProject({name:'Test', cwd, workflow_template: 'direct_pr'});
    const ids = [6, 8].map(n => handle.db.createTask({project_id: project.id, github_issue_num:n,
      title: 'Issue ' + n, description: 'Detail ' + n, status:'ready'}).id);
    const post = (url: string, payload = {}) => handle.app.inject({method:'POST', url, payload});
    const group = () => post('/api/tasks/group-issues', {project_id: project.id, ids});
    const task = (await group()).json();
    expect(task.context.issueNumbers).toEqual([6,8]);
    expect((await group()).statusCode).toBe(409);
    expect((await post('/api/tasks/' + ids[0] + '/start')).statusCode).toBe(409);
    const url = '/api/tasks/' + task.id;
    const started = (await post(url + '/start')).json();
    expect(started.train.base_branch).toBe('master');
    expect(started.session.cwd).not.toBe(cwd);
    expect(handle.db.getProject(project.id)?.workflow_template).toBe('direct_pr');
    expect((await post(url + '/start')).statusCode).toBe(409);
    await handle.registry.get('native')?.dispose(started.session.id);
    handle.db.updateSession(started.session.id, {status: 'idle'});
    expect((await post(url + '/verify')).statusCode).toBe(409);
    expect(handle.db.getTask(task.id)?.status).toBe('running');
    writeFileSync(join(started.session.cwd, 'example.txt'), 'done');
    expect((await post(url + '/verify')).json().task.status).toBe('boarded');
    expect(ids.map(id => handle.db.getTask(id)?.status)).toEqual(['done','done']);
    const pr = await post('/api/trains/' + started.train.id + '/publish-pr', {skipPush:true});
    expect(pr.json().closedIssues).toEqual([6,8]);
  } finally {
    await handle.close();
    rmSync(cwd, {recursive:true, force:true});
  }
}, 15000);

it('preserves binary uploads and renders old Claude task envelopes as status events', async () => {
  const handle = await createRelayApp(options);
  try {
    const bytes = Buffer.from([0, 255, 10, 1]);
    const result = await handle.app.inject({method:'POST', url:'/api/attachments?name=hello.png',
      headers:{'content-type':'application/octet-stream'}, payload: bytes});
    const file = result.json().path;
    expect(file).toContain('relay-upload-');
    try { expect(readFileSync(file)).toEqual(bytes); }
    finally { rmSync(dirname(file), {recursive:true, force:true}); }
    const project = handle.db.createProject({name:'Test', cwd:tmpdir()});
    const session = handle.db.createSession({project_id:project.id, cwd:project.cwd, title:'Test', runner_mode:'native'});
    handle.db.appendEvent({session_id:session.id, kind:'user', payload:{text:
      '<task-notification><task-id>1</task-id><status>completed</status><summary>test</summary></task-notification>'}});
    expect(handle.db.listEvents(session.id)[0]).toMatchObject({kind:'system',payload:{summary:'test'}});
  } finally { await handle.close(); }
});
