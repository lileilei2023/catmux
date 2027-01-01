import { describe, expect, it } from 'vitest';
import { joinPath, movePaths, parentOf, stemLength, vscodeRemoteLink } from '../utils/files';

describe('files', () => {
  it('splits and joins paths', () => {
    expect([parentOf('a/b/c.ts'), parentOf('c.ts'), joinPath('', 'a'), joinPath('/w/', 'a/b')]).toEqual(['a/b', '', 'a', '/w/a/b']);
  });
  it('selects a name without its extension', () => {
    expect([stemLength('a.test.ts', false), stemLength('.gitignore', false), stemLength('v1.2', true), stemLength('README', false)]).toEqual([6, 10, 4, 6]);
  });
  it('keeps open folders open when one is renamed, and forgets them when it goes', () => {
    const open = { src: true, 'src/a': true, 'src2': false };
    expect(movePaths(open, 'src', 'lib')).toEqual({ lib: true, 'lib/a': true, src2: false });
    expect(movePaths(open, 'src', null)).toEqual({ src2: false });
  });
  it('links to VS Code over SSH', () => {
    const host = { username: 'me', host: 'mac.lan', port: 22 };
    expect(vscodeRemoteLink(host, '/w/a b#.ts')).toBe('vscode://vscode-remote/ssh-remote+me@mac.lan/w/a%20b%23.ts');
    expect(vscodeRemoteLink({ ...host, port: 2222 }, '/w')).toBe('vscode://vscode-remote/ssh-remote+me@mac.lan:2222/w');
    expect(vscodeRemoteLink(host, '~/w')).toBeNull();
  });
});
