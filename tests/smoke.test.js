'use strict';

const assert = require('assert');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

process.env.NODE_ENV = 'test';

// Allow smoke tests to run even in environments without node_modules installed.
const origLoad = Module._load;
const externalStubs = {
    'discord.js': {
        Client: class Client {},
        Partials: { Message: 0, Channel: 1, Reaction: 2 },
        ChannelType: { GuildText: 0, GuildVoice: 2 },
        PermissionFlagsBits: { ViewChannel: 1n, Connect: 2n, SendMessages: 4n, ManageChannels: 8n, Speak: 16n, MoveMembers: 32n },
        MessageFlags: { Ephemeral: 64, SuppressNotifications: 4096 },
        Events: { ClientReady: 'ready', MessageCreate: 'messageCreate' },
    },
    axios: {
        get: async () => ({ data: {} }),
        post: async () => ({ data: {} }),
    },
    '@google/generative-ai': {
        GoogleGenerativeAI: class GoogleGenerativeAI {
            getGenerativeModel() { return {}; }
        },
    },
};
Module._load = function patchedLoad(request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(externalStubs, request)) {
        try {
            return origLoad.call(this, request, parent, isMain);
        } catch (err) {
            if (err && err.code === 'MODULE_NOT_FOUND') return externalStubs[request];
            throw err;
        }
    }
    return origLoad.call(this, request, parent, isMain);
};

const {
    SECTION_ID_NAMES,
    WEAPON_ATTR_CATEGORIES,
    WEAPON_ATTR_EMOJIS,
    TEKKER_MASKED_WEAPON,
    normalizeSectionId,
    normalizeClass,
    levelRoleName,
    resolveGuildRole,
} = require('../src/pso');
const { readJsonFile, writeJsonFile } = require('../src/jsonStore');
const configMod = require('../src/config');
const roleSync = require('../src/roleSync');
const tekkerChallenge = require('../src/tekkerChallenge');
require('../src/notificationPrefs');
require('../src/tekkerLocalStore');
require('../src/interactions');
require('../src/partyRooms');
require('../src/lfg');
require('../src/socialMemory');
require('../src/commands');

// 1. pso.js shared constants and normalizers
assert.strictEqual(SECTION_ID_NAMES.length, 10);
assert.strictEqual(normalizeSectionId(0), 'Viridia');
assert.strictEqual(normalizeSectionId('9'), 'Whitill');
assert.strictEqual(normalizeSectionId('Greennill'), 'Greenill');
assert.strictEqual(normalizeSectionId('SKYLY'), 'Skyly');
assert.strictEqual(normalizeSectionId(10), null);
assert.strictEqual(normalizeSectionId(null), null);

assert.deepStrictEqual(WEAPON_ATTR_CATEGORIES, ['Native', 'A.Beast', 'Machine', 'Dark', 'Hit']);
for (const cat of WEAPON_ATTR_CATEGORIES) {
    assert.ok(typeof WEAPON_ATTR_EMOJIS[cat] === 'string' && WEAPON_ATTR_EMOJIS[cat].length > 0, `Missing emoji for ${cat}`);
}
assert.strictEqual(TEKKER_MASKED_WEAPON, '❓ SPECIAL WEAPON');
assert.strictEqual(tekkerChallenge.MASKED_WEAPON, TEKKER_MASKED_WEAPON);

assert.strictEqual(normalizeClass(0), 'HUmar');
assert.strictEqual(normalizeClass('fonewearl'), 'FOnewearl');
assert.strictEqual(levelRoleName(5), 'Rookie');
assert.strictEqual(levelRoleName(49), 'LVL40');

// resolveGuildRole (by ID and case-insensitive name)
const roleHunter = { id: '150000000000000001', name: 'Hunter' };
const roleSupport = { id: '150000000000000002', name: 'Community Support' };
const mockRoles = [roleHunter, roleSupport];
const mockGuild = {
    roles: {
        cache: {
            get: (id) => mockRoles.find((r) => r.id === id) || undefined,
            find: (fn) => mockRoles.find(fn) || undefined,
        },
    },
};
assert.strictEqual(resolveGuildRole(mockGuild, '150000000000000001'), roleHunter);
assert.strictEqual(resolveGuildRole(mockGuild, 'community support'), roleSupport);
assert.strictEqual(resolveGuildRole(mockGuild, 'MissingRole'), null);
assert.strictEqual(resolveGuildRole(null, 'Hunter'), null);

// 2. config.js ONLINE_ROLE_ID centralized default
assert.strictEqual(typeof configMod.ONLINE_ROLE_ID, 'string');
assert.ok(configMod.ONLINE_ROLE_ID.length > 0);

// 3. jsonStore.js read/write roundtrip & corruption/missing fallbacks
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'psobb-bot-test-'));
try {
    const missingPath = path.join(tmpDir, 'missing.json');
    const fallbackTemplate = { count: 0 };
    const missingRead = readJsonFile(missingPath, fallbackTemplate, 'Test');
    assert.deepStrictEqual(missingRead, { count: 0 });
    missingRead.count = 99;
    assert.deepStrictEqual(fallbackTemplate, { count: 0 }, 'Fallback template must not be mutated');

    const corruptPath = path.join(tmpDir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{not valid json');
    assert.deepStrictEqual(readJsonFile(corruptPath, () => ({ recovered: true }), 'Test'), { recovered: true });

    const roundtripPath = path.join(tmpDir, 'nested', 'state.json');
    assert.strictEqual(writeJsonFile(roundtripPath, { ok: true, items: [1, 2, 3] }, 'Test'), true);
    assert.strictEqual(fs.existsSync(`${roundtripPath}.tmp`), false);
    assert.deepStrictEqual(readJsonFile(roundtripPath, {}, 'Test'), { ok: true, items: [1, 2, 3] });
} finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
}

// 4. roleSync.isUserLinked re-exported cleanly via tekkerChallenge
assert.strictEqual(typeof roleSync.isUserLinked, 'function');
assert.strictEqual(typeof tekkerChallenge.isUserLinked, 'function');
assert.strictEqual(tekkerChallenge.isUserLinked('999999999999999999'), false);

// 5. tekkerChallenge constants & tekkerLocalStore weighted Hit% cap / reroll bounds
assert.strictEqual(tekkerChallenge.NORMAL_MAX_ATTEMPTS, 3);
assert.strictEqual(tekkerChallenge.BOOSTER_MAX_ATTEMPTS, 5);
assert.strictEqual(tekkerChallenge.ATTEMPT_REGEN_MS, 30 * 60 * 1000);
assert.strictEqual(tekkerChallenge.MAX_NON_HIT_STAT, 90);
assert.strictEqual(tekkerChallenge.MAX_HIT_STAT, 55);
assert.strictEqual(tekkerChallenge.KEEP_MESSAGE_ID, '1579195962507927622');
assert.strictEqual(tekkerChallenge.shouldTriggerScramble(0), true);
assert.strictEqual(tekkerChallenge.shouldTriggerScramble(-1), true);
assert.strictEqual(tekkerChallenge.shouldTriggerScramble(1), false);
assert.strictEqual(tekkerChallenge.shouldTriggerScramble(3), false);

const tekkerLocalStore = require('../src/tekkerLocalStore');
let nonZeroHitCount = 0;
let lowHitBaseCount = 0;
let highHitBaseCount = 0;
const STAT_SLUGS = ['native', 'abeast', 'machine', 'dark', 'hit'];
const origDateNow = Date.now;
let fakeNow = origDateNow();
Date.now = () => ++fakeNow;
try {
for (let i = 0; i < 500; i++) {
    const drop = tekkerLocalStore.dispatch('createDrop');
    assert.ok(drop.base_hit >= 0 && drop.base_hit <= 45, `Unexpected base_hit ${drop.base_hit}`);
    assert.ok(drop.stat_hit >= 0 && drop.stat_hit <= 55, `Unexpected stat_hit ${drop.stat_hit}`);
    let dropZeroCount = 0;
    for (const s of STAT_SLUGS) {
        const b = drop[`base_${s}`];
        const v = drop[`stat_${s}`];
        if (b > 0) {
            assert.ok(v >= 5, `Non-zero base_${s}=${b} produced stat_${s}=${v} (< 5) on createDrop`);
        } else {
            assert.strictEqual(v, 0, `Locked zero base_${s}=0 produced stat_${s}=${v} on createDrop`);
        }
        if (v === 0) dropZeroCount++;
    }
    assert.strictEqual(dropZeroCount, 2, `Expected exactly 2 zero stats on createDrop, got ${dropZeroCount}`);
    if (drop.base_hit > 0) {
        nonZeroHitCount++;
        if (drop.base_hit <= 25) lowHitBaseCount++;
        else highHitBaseCount++;
    }
    const shifted = tekkerLocalStore.dispatch('shiftActiveDropStats', { dropId: drop.drop_id });
    assert.ok(shifted.ok);
    assert.ok(shifted.stat_hit >= 0 && shifted.stat_hit <= 55, `Unexpected shifted stat_hit ${shifted.stat_hit}`);
    let shiftedZeroCount = 0;
    for (const s of STAT_SLUGS) {
        const b = drop[`base_${s}`];
        const v = shifted[`stat_${s}`];
        if (b > 0) {
            assert.ok(v >= 5, `Non-zero base_${s}=${b} produced shifted stat_${s}=${v} (< 5)`);
        } else {
            assert.strictEqual(v, 0, `Locked zero base_${s}=0 produced shifted stat_${s}=${v}`);
        }
        if (v === 0) shiftedZeroCount++;
    }
    assert.strictEqual(shiftedZeroCount, 2, `Expected exactly 2 zero stats after shift, got ${shiftedZeroCount}`);
}
} finally {
    Date.now = origDateNow;
}
assert.ok(nonZeroHitCount > 100, 'Expected sufficient non-zero Hit drops');
assert.ok(lowHitBaseCount > highHitBaseCount * 2, `Expected majority low Hit base rolls (low=${lowHitBaseCount}, high=${highHitBaseCount})`);

// 6. Guardrails against unprompted character callouts and overly broad drop regex
const { DROP_KEYWORDS_RE } = require('../src/messageHandler');
const { tools } = require('../src/tools');
const { systemInstruction } = require('../src/model');
assert.strictEqual(DROP_KEYWORDS_RE.test('where can I find Frozen Shooter?'), true);
assert.strictEqual(DROP_KEYWORDS_RE.test('drop rate for SJS'), true);
assert.strictEqual(DROP_KEYWORDS_RE.test('go dig up all the mod zips you can find'), false);
assert.strictEqual(DROP_KEYWORDS_RE.test('Not helpful'), false);
const declaredToolNames = tools[0].functionDeclarations.map((d) => d.name);
assert.strictEqual(declaredToolNames.includes('update_social_memory'), false);
assert.strictEqual(declaredToolNames.includes('get_social_memory'), false);
assert.strictEqual(systemInstruction.includes('SASSY to veterans'), false);
assert.strictEqual(systemInstruction.includes('update_social_memory'), false);

console.log('ALL SMOKE TESTS PASSED');
