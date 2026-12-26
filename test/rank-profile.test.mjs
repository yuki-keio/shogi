// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(new URL('../shogi.js', import.meta.url), 'utf8');

function functions(names) {
    const file = ts.createSourceFile('shogi.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const found = new Map(file.statements.filter(ts.isFunctionDeclaration).map(node => [node.name.text, node.getText(file)]));
    return names.map(name => {
        assert.ok(found.has(name), `実装の関数 ${name} が見つかる`);
        return found.get(name);
    }).join('\n');
}

function page(saved, fetch = () => Promise.resolve()) {
    const storage = new Map(Object.entries(saved));
    const sent = [];
    const backups = [];
    const context = vm.createContext({
        RANK_HIDDEN_KEY: 'shogi_rank_hidden', PLAYER_NAME_KEY: 'shogi_player_name', ONLINE_API_BASE: '/api',
        localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
        document: { documentElement: { classList: { toggle() {} } } },
        showRankCheckbox: null, matchmakingBridge: {},
        requestBackupSync: () => backups.push(storage.get('shogi_rank_hidden')),
        fetch: (url, options) => {
            sent.push({ url, ...JSON.parse(options.body) });
            return fetch();
        },
    });
    vm.runInContext(functions(['isRankHidden', 'setRankHidden', 'sendRankProfile', 'storedOnlineUid', 'getStoredPlayerName']), context);
    return { setRankHidden: context.setRankHidden, storage, sent, backups };
}

test('表示設定を変えると、設定と名前を送り、控えも更新する', () => {
    const { setRankHidden, sent, backups } = page({ shogi_online_uid: 'aaaaaaaa-1111', shogi_player_name: 'taro' });
    setRankHidden(true);
    setRankHidden(false);
    assert.deepEqual(sent, [
        { url: '/api/rank-profile', uid: 'aaaaaaaa-1111', hidden: true, name: 'taro' },
        { url: '/api/rank-profile', uid: 'aaaaaaaa-1111', hidden: false, name: 'taro' },
    ]);
    assert.deepEqual(backups, ['1', '0']);
});

test('番号が無い人は何も送らず、番号も作らない', () => {
    const { setRankHidden, sent, storage } = page({ shogi_player_name: 'taro' });
    setRankHidden(true);
    assert.deepEqual(sent, []);
    assert.equal(storage.get('shogi_rank_hidden'), '1');
    assert.equal(storage.has('shogi_online_uid'), false);
});

test('送信に失敗しても、設定は変わる', async () => {
    const { setRankHidden, storage } = page({ shogi_online_uid: 'aaaaaaaa-1111' }, () => Promise.reject(new Error('offline')));
    setRankHidden(true);
    await new Promise(setImmediate);
    assert.equal(storage.get('shogi_rank_hidden'), '1');
});
