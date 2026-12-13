#!/usr/bin/env node

const assert = require('assert');
const path = require('path');
const { mock } = require('node:test');

const dbPath = path.resolve(__dirname, '../src/db.js');
const pair = {
  id: 1,
  start_title: 'Alpha',
  end_title: 'Charlie',
  path_length: 2,
  optimal_path: JSON.stringify(['Alpha', 'Bravo', 'Charlie']),
};
const eloWrites = [];
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    getPair: () => pair,
    getCustomPair: () => pair,
    applyEloResult: (winner, loser) => {
      eloWrites.push(`${winner.userId} beat ${loser.userId}`);
      return {
        winner: { ...winner, before: 1200, after: 1216, delta: 16, isPlacement: false },
        loser: { ...loser, before: 1200, after: 1184, delta: -16, isPlacement: false },
      };
    },
  },
};

const Room = require('../src/game/Room');
const gm = require('../src/game/GameManager');
const { calcScore, calcKnockoutDamage } = require('../src/game/scoring');
const { sanitizeDefaultRoomOptions, sanitizeCustomRoomOptions } = require('../src/socket/roomOptions');

function makeRoom(mode, options = {}) {
  const room = new Room(`TEST_${mode}_${Math.random().toString(36).slice(2)}`, 'p1', {
    mode,
    rounds: options.rounds ?? (mode === 'classic' ? 5 : 3),
    maxPlayers: options.maxPlayers ?? 2,
    hp: options.hp ?? 6000,
    immunityPercent: options.immunityPercent ?? 50,
    damageRampPercent: options.damageRampPercent ?? 5,
    matchmaking: options.matchmaking ?? false,
    ranked: options.ranked ?? false,
    isCustom: options.isCustom ?? false,
  });

  const count = options.players ?? 2;
  for (let i = 1; i <= count; i += 1) {
    const socketId = `p${i}`;
    room.addPlayer(socketId, { userId: `u${i}`, username: `Player ${i}` });
  }

  if (options.start !== false) {
    room.startMatch();
    room.startRound(pair);
  }
  return room;
}

function makeIo(socketIds = []) {
  const events = [];
  const sockets = new Map();
  for (const id of socketIds) {
    sockets.set(id, {
      id,
      joined: new Set(),
      emitted: [],
      join(code) { this.joined.add(code); },
      leave(code) { this.joined.delete(code); },
      disconnect() {},
      emit(event, payload) { this.emitted.push({ event, payload }); events.push({ target: id, event, payload }); },
    });
  }
  return {
    events,
    sockets: { sockets },
    to(code) {
      return {
        emit(event, payload) { events.push({ target: code, event, payload }); },
      };
    },
  };
}

function player(room, socketId) {
  const p = room.players.get(socketId);
  assert(p, `missing player ${socketId}`);
  return p;
}

function finish(room, socketId, { score = 0, clicks = 0, seconds = 30, gaveUp = false } = {}) {
  const p = player(room, socketId);
  p.finished = true;
  p.reachedEnd = !gaveUp;
  p.finishTime = room.startTime + seconds * 1000;
  p.score = score;
  p.clicks = clicks;
  p.gaveUp = gaveUp;
  return p;
}

function lastRound(room) {
  return room.roundHistory[room.roundHistory.length - 1];
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const tests = [];

function test(name, fn) {
  tests.push({ name, fn });
}

function matchTest(name, options, fn) {
  test(name, async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
    try {
      eloWrites.length = 0;
      const io = makeIo();
      const ids = Array.from({ length: options.maxPlayers ?? 2 }, (_, i) => `live${i + 1}`);
      const user = i => ({ userId: `u${i + 1}`, username: `Player ${i + 1}` });
      const room = gm.createRoom(ids[0], user(0), options);
      ids.slice(1).forEach((id, i) => gm.joinRoom(room.code, id, user(i + 1)));

      const m = {
        io, room,
        count: event => io.events.filter(e => e.event === event).length,
        async wait(seconds) {
          for (let i = 0; i < seconds * 2; i += 1) {
            mock.timers.tick(500);
            for (let j = 0; j < 5; j += 1) await Promise.resolve();
          }
        },
        drop: id => gm.handleDisconnect(io, id),
        reach: id => gm.handleClick(io, id, 'Charlie'),
        endRoundWonBy(id) {
          m.reach(id);
          for (const p of room.activePlayers()) p.finished = true;
          gm.finishCurrentRound(io, room.code);
        },
        rejoin(oldId, newId) {
          const { userId } = player(room, oldId);
          assert(gm.attemptReconnect(io, { id: newId, user: { userId }, join() {} }, room.code));
          gm.endIfOneLeft(io, room);
        },
      };
      await gm.startGame(io, room.code, ids[0]);
      await m.wait(3);
      assert.strictEqual(room.state, 'playing');
      await fn(m);
    } finally {
      mock.timers.reset();
    }
  });
}

function assertEndedOnce(m, elo) {
  assert.strictEqual(m.room.state, 'results');
  assert.strictEqual(m.count('game-over'), 1);
  assert.deepStrictEqual(eloWrites, elo);
}

test('additive scoring keeps click and time value independent', () => {
  assert.strictEqual(calcScore(2, 2, 0), 1_200_000);
  assert.strictEqual(calcScore(2, 2, 300), 720_000);
  assert.strictEqual(calcScore(12, 2, 0), 480_000);
  assert.strictEqual(calcScore(12, 2, 300), 0);
});

test('classic awards the round by highest score and tracks total score', () => {
  const room = makeRoom('classic');
  finish(room, 'p1', { score: 900_000, clicks: 4 });
  finish(room, 'p2', { score: 700_000, clicks: 2 });

  const result = room.finishRound();

  assert.strictEqual(result.matchOver, false);
  assert.strictEqual(player(room, 'p1').roundWins, 1);
  assert.strictEqual(player(room, 'p2').roundWins, 0);
  assert.strictEqual(player(room, 'p1').totalScore, 900_000);
  assert.strictEqual(player(room, 'p2').totalScore, 700_000);
  assert.strictEqual(lastRound(room).winnerSocketId, 'p1');
});

test('classic 1v1 forfeit awards the other player the round', () => {
  const room = makeRoom('classic');
  finish(room, 'p1', { score: 0, gaveUp: true });

  room.finishRound({ winnerSocketId: 'p2' });

  assert.strictEqual(player(room, 'p2').roundWins, 1);
  assert.strictEqual(lastRound(room).winnerSocketId, 'p2');
});

test('score mode totals round scores without awarding round wins', () => {
  const room = makeRoom('score');
  finish(room, 'p1', { score: 600_000 });
  finish(room, 'p2', { score: 500_000 });

  room.finishRound();

  assert.strictEqual(player(room, 'p1').roundWins, 0);
  assert.strictEqual(player(room, 'p2').roundWins, 0);
  assert.strictEqual(player(room, 'p1').totalScore, 600_000);
  assert.strictEqual(player(room, 'p2').totalScore, 500_000);
  assert.strictEqual(lastRound(room).winnerSocketId, 'p1');
});

test('clicks mode ignores score and chooses fewest clicks', () => {
  const room = makeRoom('clicks');
  finish(room, 'p1', { score: 1_000_000, clicks: 6 });
  finish(room, 'p2', { score: 100_000, clicks: 3 });

  room.finishRound();

  assert.strictEqual(player(room, 'p1').totalClicks, 6);
  assert.strictEqual(player(room, 'p2').totalClicks, 3);
  assert.strictEqual(lastRound(room).winnerSocketId, 'p2');
});

test('speedrun mode ignores score and chooses fastest finish time', () => {
  const room = makeRoom('speedrun');
  finish(room, 'p1', { score: 1_000_000, clicks: 2, seconds: 80 });
  finish(room, 'p2', { score: 10_000, clicks: 9, seconds: 40 });

  room.finishRound();

  assert.strictEqual(player(room, 'p1').totalTimeSeconds, 80);
  assert.strictEqual(player(room, 'p2').totalTimeSeconds, 40);
  assert.strictEqual(lastRound(room).winnerSocketId, 'p2');
});

test('speedrun keeps the round alive if one racer has not given up', () => {
  const room = makeRoom('speedrun', { players: 3, maxPlayers: 3 });
  finish(room, 'p1', { gaveUp: true });
  finish(room, 'p2', { gaveUp: true });

  const stillPlaying = room.activePlayers().filter(p => !p.finished);

  assert.strictEqual(room.options.mode, 'speedrun');
  assert.strictEqual(stillPlaying.length, 1);
  assert.strictEqual(stillPlaying[0].socketId, 'p3');
  assert.strictEqual(room.allFinished(), false);
});

test('knockout damage scales by distance below the safety cutoff', () => {
  assert.strictEqual(calcKnockoutDamage(400_000, 1_000_000, 1), 400);
  assert.strictEqual(calcKnockoutDamage(900_000, 1_000_000, 1), 900);
  assert.strictEqual(calcKnockoutDamage(400_000, 1_000_000, 1.1), 440);

  const room = makeRoom('knockout', { hp: 6000, immunityPercent: 50 });
  finish(room, 'p1', { score: 1_000_000 });
  finish(room, 'p2', { score: 600_000 });

  room.finishRound();

  assert.strictEqual(lastRound(room).winnerSocketId, 'p1');
  assert.strictEqual(player(room, 'p2').lastDamage, 400);
  assert.strictEqual(player(room, 'p2').hp, 5600);
  assert.strictEqual(player(room, 'p2').lastDamageFormula.cutoffScore, 1_000_000);
});

test('disconnected players sort below active players in final results', () => {
  const room = makeRoom('classic');
  player(room, 'p1').roundWins = 1;
  player(room, 'p1').totalScore = 500_000;
  player(room, 'p2').roundWins = 4;
  player(room, 'p2').totalScore = 2_000_000;
  player(room, 'p2').disconnected = true;

  const results = room.getResults();

  assert.strictEqual(results.players[0].socketId, 'p1');
  assert.strictEqual(results.winnerSocketId, 'p1');
});

test('skip voting requires strictly more than half of active players', () => {
  const room = makeRoom('classic', { players: 3, maxPlayers: 3 });

  const first = room.voteSkip('p1');
  assert.strictEqual(first.reached, false);
  assert.strictEqual(first.required, 2);

  const second = room.voteSkip('p2');
  assert.strictEqual(second.reached, true);
  assert.strictEqual(second.required, 2);
});

test('default room options only allow difficulty', () => {
  const ok = sanitizeDefaultRoomOptions({ difficulty: 'hard' });
  assert.strictEqual(ok.error, undefined);
  assert.strictEqual(ok.options.mode, 'classic');
  assert.strictEqual(ok.options.difficulty, 'hard');
  assert.strictEqual(ok.options.isCustom, false);

  const invalidDifficulty = sanitizeDefaultRoomOptions({ difficulty: 'moon' });
  assert.strictEqual(invalidDifficulty.options.difficulty, 'random');

  const rejected = sanitizeDefaultRoomOptions({ difficulty: 'easy', mode: 'knockout' });
  assert.ok(rejected.error);
});

test('custom room options force custom state and ignore legacy score multiplier', () => {
  const options = sanitizeCustomRoomOptions({ difficulty: 'medium', mode: 'score', ranked: true, scoreMultiplier: 3 });

  assert.strictEqual(options.difficulty, 'medium');
  assert.strictEqual(options.mode, 'score');
  assert.strictEqual(options.isCustom, true);
  assert.strictEqual(options.ranked, false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(options, 'scoreMultiplier'), false);
});

test('matchmade room ready toggles start the countdown once both players are ready', () => {
  const io = makeIo(['m1', 'm2']);
  const room = gm.createRoom('m1', { userId: 'mu1', username: 'Match 1' }, { difficulty: 'random', matchmaking: true });
  gm.joinRoom(room.code, 'm2', { userId: 'mu2', username: 'Match 2' });

  assert.strictEqual(gm.handleToggleReady(io, 'm1').ready, true);
  assert.strictEqual(room.state, 'lobby');
  assert.strictEqual(gm.handleToggleReady(io, 'm2').ready, true);
  assert.strictEqual(room.state, 'countdown');
});

test('matchmade room auto-start timer starts the countdown', async () => {
  const io = makeIo(['a1', 'a2']);
  const room = gm.createRoom('a1', { userId: 'au1', username: 'Auto 1' }, { difficulty: 'random', matchmaking: true });
  gm.joinRoom(room.code, 'a2', { userId: 'au2', username: 'Auto 2' });

  gm.armMatchmakingStartTimer(io, room.code, 1);
  assert.ok(room.lobbyAutoStartAt);
  await delay(15);

  assert.strictEqual(room.state, 'countdown');
});

test('matchmade room closes if a player leaves before start', () => {
  const io = makeIo(['l1', 'l2']);
  const room = gm.createRoom('l1', { userId: 'lu1', username: 'Leave 1' }, { difficulty: 'random', matchmaking: true });
  gm.joinRoom(room.code, 'l2', { userId: 'lu2', username: 'Leave 2' });
  gm.armMatchmakingStartTimer(io, room.code, 30000);

  const result = gm.leaveRoom('l2', io);

  assert.strictEqual(result.cancelled, true);
  assert.strictEqual(gm.getRoom(room.code), undefined);
  assert.ok(io.events.some(e => e.event === 'match-cancelled'));
});

test('reconnect only restores a player when they return to the same room', () => {
  const io = makeIo(['r1', 'r2', 'r3']);
  const room = gm.createRoom('r1', { userId: 'ru1', username: 'Reconnect 1' }, { difficulty: 'random' });
  gm.joinRoom(room.code, 'r2', { userId: 'ru2', username: 'Reconnect 2' });
  gm.createRoom('r3', { userId: 'ru3', username: 'Other Room' }, { difficulty: 'random' });

  const old = player(room, 'r1');
  old.disconnected = true;
  const socket = { id: 'r1-new', user: { userId: 'ru1', username: 'Reconnect 1' }, join: code => io.events.push({ target: 'r1-new', event: 'join', payload: code }) };

  const wrongRoom = gm.attemptReconnect(io, socket, 'BADCODE');
  assert.strictEqual(wrongRoom, null);
  assert.strictEqual(room.players.has('r1'), true);

  const restored = gm.attemptReconnect(io, socket, room.code);
  assert.strictEqual(restored.code, room.code);
  assert.strictEqual(room.players.has('r1'), false);
  assert.strictEqual(room.players.has('r1-new'), true);
  assert.strictEqual(player(room, 'r1-new').disconnected, false);
});

test('account erasure removes active and departed player snapshots without removing an opponent', () => {
  const io = makeIo(['erase-one', 'erase-two']);
  const room = gm.createRoom('erase-one', { userId: 'erase-user', username: 'Private' }, { difficulty: 'random' });
  gm.joinRoom(room.code, 'erase-two', { userId: 'other-user', username: 'Other' });
  room.roundHistory.push({ results: [{ socketId: 'erase-one', username: 'Private' }, { socketId: 'erase-two', username: 'Other' }], winnerSocketId: 'erase-one', eliminatedThisRound: [] });
  gm.leaveRoom('erase-one', io);
  gm.eraseAccount('erase-user', io);
  assert.strictEqual(room.roundHistory[0].results.length, 1);
  assert.strictEqual(room.roundHistory[0].results[0].username, 'Other');
  assert.strictEqual(room.players.has('erase-two'), true);
  assert.strictEqual(room.roundHistory[0].winnerSocketId, null);
  assert.strictEqual([...room.playerAccounts.values()].includes('erase-user'), false);
});

const RANKED = { ranked: true };

matchTest('loser leaving the final summary pays Elo once', RANKED, async m => {
  player(m.room, 'live1').roundWins = 2;
  m.endRoundWonBy('live1');
  m.drop('live2');
  await m.wait(60);
  assertEndedOnce(m, ['u1 beat u2']);
});

matchTest('winner leaving the final summary keeps the win', RANKED, async m => {
  player(m.room, 'live1').roundWins = 2;
  m.endRoundWonBy('live1');
  m.drop('live1');
  await m.wait(60);
  assertEndedOnce(m, ['u1 beat u2']);
});

matchTest('a forfeit during the round summary ends the match for good', RANKED, async m => {
  m.drop('live2');
  await m.wait(15);
  m.reach('live1');
  assert.strictEqual(m.room.state, 'round-over');
  await m.wait(60);
  assertEndedOnce(m, ['u1 beat u2']);
});

matchTest('a forfeit during the countdown ends the match for good', RANKED, async m => {
  m.drop('live2');
  await m.wait(28);
  m.reach('live1');
  gm.handleContinueVote(m.io, 'live1');
  assert.strictEqual(m.room.state, 'countdown');
  await m.wait(60);
  assertEndedOnce(m, ['u1 beat u2']);
  assert.strictEqual(m.count('game-started'), 1);
});

matchTest('a forfeit during the skip pause ends the match for good', RANKED, async m => {
  m.drop('live2');
  await m.wait(29);
  gm.handleSkipVote(m.io, 'live1');
  assert.strictEqual(m.count('round-skipped'), 1);
  await m.wait(60);
  assertEndedOnce(m, ['u1 beat u2']);
  assert.strictEqual(m.count('game-countdown'), 1);
});

matchTest('both players dropping for good changes no Elo', RANKED, async m => {
  m.drop('live1');
  await m.wait(10);
  m.drop('live2');
  await m.wait(25);
  assert.strictEqual(m.room.state, 'playing');
  await m.wait(60);
  assertEndedOnce(m, []);
});

matchTest('the second player to drop wins by returning in time', RANKED, async m => {
  m.drop('live1');
  await m.wait(10);
  m.drop('live2');
  await m.wait(25);
  m.rejoin('live2', 'live2-new');
  await m.wait(60);
  assertEndedOnce(m, ['u2 beat u1']);
});

matchTest('both players returning in time carry on with the match', RANKED, async m => {
  m.drop('live1');
  m.drop('live2');
  await m.wait(10);
  m.rejoin('live1', 'live1-new');
  m.rejoin('live2', 'live2-new');
  await m.wait(60);
  assert.strictEqual(m.room.state, 'playing');
  assert.strictEqual(m.count('game-over'), 0);
  assert.deepStrictEqual(eloWrites, []);
});

matchTest('a forfeit leaves the remaining players racing', { maxPlayers: 3 }, async m => {
  m.drop('live3');
  await m.wait(31);
  assert.strictEqual(m.room.state, 'playing');
  assert.strictEqual(player(m.room, 'live3').eliminated, true);
  assert.strictEqual(m.count('game-over'), 0);
});

matchTest('a knocked-out player leaving keeps their placement', { mode: 'knockout', maxPlayers: 4 }, async m => {
  m.room.recordElimination(player(m.room, 'live4'));
  m.room.recordElimination(player(m.room, 'live3'));
  m.drop('live4');
  await m.wait(31);
  assert.strictEqual(player(m.room, 'live4').eliminationOrder, 1);
  assert.strictEqual(m.count('player-eliminated'), 0);
});

matchTest('a knockout round can time out while everyone is disconnected', { mode: 'knockout', timeout: 20 }, async m => {
  m.drop('live1');
  m.drop('live2');
  await m.wait(60);
  assertEndedOnce(m, []);
});

matchTest('continue votes do nothing while a skip is loading', {}, async m => {
  gm.handleSkipVote(m.io, 'live1');
  gm.handleSkipVote(m.io, 'live2');
  assert.strictEqual(gm.handleContinueVote(m.io, 'live1'), null);
  assert.strictEqual(gm.handleContinueVote(m.io, 'live2'), null);
  await m.wait(10);
  assert.strictEqual(m.room.roundNum, 1);
  assert.strictEqual(m.count('game-started'), 2);
});

matchTest('rematch waits for the match to end and starts clean', {}, async m => {
  assert.ok(gm.rematch(m.io, m.room.code, 'live1').error);
  assert.strictEqual(m.room.state, 'playing');
  player(m.room, 'live1').roundWins = 2;
  m.endRoundWonBy('live1');
  await m.wait(20);
  assert.strictEqual(m.room.state, 'results');
  assert.strictEqual(gm.rematch(m.io, m.room.code, 'live1').ok, true);
  await gm.startGame(m.io, m.room.code, 'live1');
  await m.wait(60);
  assert.strictEqual(m.room.state, 'playing');
  assert.strictEqual(m.room.roundNum, 1);
  assert.strictEqual(m.room.pendingMatchOver, false);
});

matchTest('a host who drops out is replaced so the others can rematch', { maxPlayers: 3 }, async m => {
  m.drop('live1');
  await m.wait(31);
  player(m.room, 'live2').roundWins = 2;
  m.endRoundWonBy('live2');
  await m.wait(20);
  assert.strictEqual(m.room.state, 'results');
  assert.strictEqual(m.room.hostSocketId, 'live2');
  const last = m.io.events[m.io.events.length - 1];
  assert.strictEqual(last.event, 'room-updated');
  assert.strictEqual(last.payload.hostSocketId, 'live2');

  assert.strictEqual(gm.rematch(m.io, m.room.code, 'live2').ok, true);
  assert.deepStrictEqual([...m.room.players.keys()], ['live2', 'live3']);
});

matchTest('a player who dropped before the end can join the rematch', {}, async m => {
  player(m.room, 'live1').roundWins = 2;
  m.endRoundWonBy('live1');
  m.drop('live2');
  await m.wait(21);
  assert.strictEqual(m.count('game-over'), 1);
  assert.strictEqual(m.io.events.find(e => e.event === 'game-over').payload.players.length, 2);
  assert.strictEqual(gm.rematch(m.io, m.room.code, 'live1').ok, true);
  assert.ok(gm.joinRoom(m.room.code, 'live2-new', { userId: 'u2', username: 'Player 2' }).room);
  await gm.startGame(m.io, m.room.code, 'live1');
  await m.wait(40);
  assert.strictEqual(m.room.state, 'playing');
  assert.strictEqual(m.room.activePlayers().length, 2);
});

matchTest('the room is deleted once everyone has gone', {}, async m => {
  m.drop('live1');
  m.drop('live2');
  await m.wait(31);
  assert.strictEqual(gm.getRoom(m.room.code), undefined);
});

matchTest('the room is deleted when the last player leaves after a forfeit', {}, async m => {
  m.drop('live1');
  await m.wait(31);
  assert.strictEqual(m.room.state, 'results');
  m.drop('live2');
  assert.strictEqual(gm.getRoom(m.room.code), undefined);
});

matchTest('returning after a countdown starts the new round fresh', { mode: 'score', rounds: 3 }, async m => {
  m.endRoundWonBy('live1');
  gm.handleContinueVote(m.io, 'live1');
  gm.handleContinueVote(m.io, 'live2');
  m.drop('live1');
  await m.wait(4);
  m.rejoin('live1', 'live1-new');
  const p = player(m.room, 'live1-new');
  assert.strictEqual(p.finished, false);
  assert.strictEqual(p.score, 0);
  assert.strictEqual(p.clicks, 0);
  assert.deepStrictEqual(p.path, ['Alpha']);
  assert.strictEqual(m.reach('live1-new').finished, true);
  assert.strictEqual(gm.getRoomBySocket('live1'), null);
});

matchTest('reconnecting does not give a second continue vote', {}, async m => {
  m.endRoundWonBy('live1');
  gm.handleContinueVote(m.io, 'live1');
  m.drop('live1');
  m.rejoin('live1', 'live1-new');
  assert.deepStrictEqual(gm.handleContinueVote(m.io, 'live1-new'), { count: 1, required: 2, reached: false });
  assert.strictEqual(gm.handleContinueVote(m.io, 'live2').reached, true);
});

matchTest('reconnecting does not give a second skip vote', {}, async m => {
  gm.handleSkipVote(m.io, 'live1');
  m.drop('live1');
  m.rejoin('live1', 'live1-new');
  const vote = gm.handleSkipVote(m.io, 'live1-new');
  assert.strictEqual(vote.count, 1);
  assert.strictEqual(vote.reached, false);
  assert.deepStrictEqual(vote.voters, ['live1-new']);
});

matchTest('votes from players who dropped do not count', { maxPlayers: 3 }, async m => {
  m.endRoundWonBy('live1');
  gm.handleContinueVote(m.io, 'live1');
  m.drop('live1');
  assert.strictEqual(gm.handleContinueVote(m.io, 'live2').reached, false);
  assert.strictEqual(gm.handleContinueVote(m.io, 'live3').reached, true);
});

function clicked(m, id, count) {
  for (let i = 0; i < count; i += 1) gm.handleClick(m.io, id, 'Bravo');
}

matchTest('clicks: giving up costs the worst finisher plus 3', { mode: 'clicks', rounds: 3, maxPlayers: 3 }, async m => {
  gm.handleGiveUp(m.io, 'live1');
  clicked(m, 'live2', 4);
  m.reach('live2');
  clicked(m, 'live3', 7);
  m.reach('live3');
  assert.strictEqual(m.room.state, 'round-over');
  assert.strictEqual(player(m.room, 'live2').totalClicks, 5);
  assert.strictEqual(player(m.room, 'live3').totalClicks, 8);
  assert.strictEqual(player(m.room, 'live1').totalClicks, 11);
  assert.strictEqual(lastRound(m.room).winnerSocketId, 'live2');
  assert.deepStrictEqual(lastRound(m.room).results.map(r => [r.socketId, r.added, r.reachedEnd]),
    [['live1', 11, false], ['live2', 5, true], ['live3', 8, true]]);
});

matchTest('clicks: giving up keeps your own clicks when they are higher', { mode: 'clicks', rounds: 3 }, async m => {
  clicked(m, 'live1', 20);
  gm.handleGiveUp(m.io, 'live1');
  assert.strictEqual(m.room.state, 'playing');
  m.reach('live2');
  assert.strictEqual(player(m.room, 'live1').totalClicks, 20);
  assert.strictEqual(player(m.room, 'live2').totalClicks, 1);
});

matchTest('clicks: a round nobody finishes counts for nothing', { mode: 'clicks', rounds: 3 }, async m => {
  clicked(m, 'live1', 9);
  gm.handleGiveUp(m.io, 'live1');
  gm.handleGiveUp(m.io, 'live2');
  assert.strictEqual(m.room.state, 'round-over');
  assert.strictEqual(player(m.room, 'live1').totalClicks, 0);
  assert.strictEqual(player(m.room, 'live2').totalClicks, 0);
  assert.strictEqual(lastRound(m.room).winnerSocketId, null);
});

matchTest('clicks: running out of time counts as not finishing', { mode: 'clicks', rounds: 3, sprintSeconds: 10 }, async m => {
  clicked(m, 'live1', 1);
  m.reach('live1');
  await m.wait(10);
  assert.strictEqual(m.room.state, 'round-over');
  assert.strictEqual(player(m.room, 'live2').totalClicks, 5);
});

matchTest('clicks: dropping out of a round counts as not finishing', { mode: 'clicks', rounds: 3 }, async m => {
  m.drop('live2');
  m.reach('live1');
  assert.strictEqual(m.room.state, 'round-over');
  m.rejoin('live2', 'live2-new');
  assert.strictEqual(player(m.room, 'live2-new').totalClicks, 4);
});

matchTest('clicks: finishing and then dropping keeps your result', { mode: 'clicks', rounds: 3 }, async m => {
  m.reach('live2');
  m.drop('live2');
  clicked(m, 'live1', 2);
  m.reach('live1');
  assert.strictEqual(player(m.room, 'live2').totalClicks, 1);
  assert.strictEqual(lastRound(m.room).winnerSocketId, 'live2');
});

matchTest('speedrun: not finishing costs the full round limit', { mode: 'speedrun', rounds: 3, maxPlayers: 3, timeout: 120 }, async m => {
  await m.wait(5);
  gm.handleGiveUp(m.io, 'live1');
  m.drop('live3');
  await m.wait(15);
  m.reach('live2');
  assert.strictEqual(m.room.state, 'round-over');
  assert.strictEqual(player(m.room, 'live1').totalTimeSeconds, 120);
  assert.strictEqual(player(m.room, 'live2').totalTimeSeconds, 20);
  assert.strictEqual(player(m.room, 'live3').totalTimeSeconds, 120);
  assert.strictEqual(lastRound(m.room).winnerSocketId, 'live2');
});

matchTest('speedrun: an untimed round longer than 5 minutes costs its real length', { mode: 'speedrun', rounds: 3, sprintSeconds: 60 }, async m => {
  await m.wait(400);
  m.reach('live1');
  await m.wait(60);
  assert.strictEqual(player(m.room, 'live1').totalTimeSeconds, 400);
  assert.strictEqual(player(m.room, 'live2').totalTimeSeconds, 460);
});

matchTest('speedrun: nobody wins a round nobody finishes', { mode: 'speedrun', rounds: 3 }, async m => {
  await m.wait(5);
  gm.handleGiveUp(m.io, 'live1');
  await m.wait(5);
  gm.handleGiveUp(m.io, 'live2');
  assert.strictEqual(lastRound(m.room).winnerSocketId, null);
  assert.strictEqual(player(m.room, 'live1').totalTimeSeconds, 300);
  assert.strictEqual(player(m.room, 'live2').totalTimeSeconds, 300);
});

matchTest('knockout: dropping takes the damage but keeps the grace period', { mode: 'knockout', immunityPercent: 50 }, async m => {
  m.drop('live2');
  m.reach('live1');
  assert.strictEqual(m.room.state, 'round-over');
  assert.strictEqual(m.room.pendingMatchOver, false);
  assert.strictEqual(player(m.room, 'live2').hp, 5000);
  m.rejoin('live2', 'live2-new');
  await m.wait(25);
  assert.strictEqual(m.room.state, 'playing');
  assert.strictEqual(m.room.roundNum, 2);
});

matchTest('knockout: everyone who gives up takes damage', { mode: 'knockout', maxPlayers: 3 }, async m => {
  gm.handleGiveUp(m.io, 'live1');
  gm.handleGiveUp(m.io, 'live2');
  assert.strictEqual(lastRound(m.room).winnerSocketId, 'live3');
  assert.strictEqual(player(m.room, 'live1').hp, 5000);
  assert.strictEqual(player(m.room, 'live2').hp, 5000);
  assert.strictEqual(player(m.room, 'live3').hp, 6000);
});

matchTest('giving up does not hand the round to someone slower than the finisher', { maxPlayers: 3 }, async m => {
  m.reach('live1');
  gm.handleGiveUp(m.io, 'live2');
  assert.strictEqual(m.room.state, 'playing');
  await m.wait(60);
  assert.strictEqual(lastRound(m.room).winnerSocketId, 'live1');
  assert.strictEqual(player(m.room, 'live1').roundWins, 1);
  assert.strictEqual(player(m.room, 'live3').roundWins, 0);
});

matchTest('classic: giving up in a 1v1 still ends the round', {}, async m => {
  gm.handleGiveUp(m.io, 'live1');
  assert.strictEqual(m.room.state, 'round-over');
  assert.strictEqual(player(m.room, 'live2').roundWins, 1);
});

matchTest('the sprint starts at the first finish even after someone gives up', { maxPlayers: 3 }, async m => {
  gm.handleGiveUp(m.io, 'live1');
  m.reach('live2');
  assert.strictEqual(m.count('sprint-started'), 1);
  await m.wait(60);
  assert.strictEqual(m.room.state, 'round-over');
});

matchTest('score: the other player can still score after someone gives up', { mode: 'score', rounds: 3 }, async m => {
  gm.handleGiveUp(m.io, 'live1');
  assert.strictEqual(m.room.state, 'playing');
  m.reach('live2');
  assert.strictEqual(m.room.state, 'round-over');
  assert.strictEqual(player(m.room, 'live1').totalScore, 0);
  assert.strictEqual(player(m.room, 'live2').totalScore, 1_200_000);
  assert.strictEqual(lastRound(m.room).winnerSocketId, 'live2');
});

matchTest('score: nobody scores when everyone gives up', { mode: 'score', rounds: 3 }, async m => {
  gm.handleGiveUp(m.io, 'live1');
  gm.handleGiveUp(m.io, 'live2');
  assert.strictEqual(m.room.state, 'round-over');
  assert.strictEqual(player(m.room, 'live2').totalScore, 0);
  assert.strictEqual(lastRound(m.room).winnerSocketId, null);
});

matchTest('room state has what a returning player needs', { maxPlayers: 3, rounds: 3 }, async m => {
  m.endRoundWonBy('live1');
  for (const id of ['live1', 'live2', 'live3']) gm.handleContinueVote(m.io, id);
  await m.wait(3);
  m.reach('live1');
  gm.handleSkipVote(m.io, 'live2');
  m.drop('live3');
  const state = m.room.getPublicState();
  assert.strictEqual(state.roundNum, 2);
  assert.strictEqual(state.maxRounds, 3);
  assert.strictEqual(state.standings[0].socketId, 'live1');
  assert.strictEqual(state.standings[0].roundWins, 1);
  assert.strictEqual(state.sprintExpiresAt, Date.now() + 60_000);
  assert.deepStrictEqual(state.skips, { count: 1, required: 2, exhausted: false, voters: ['live2'] });
  assert.strictEqual(state.players.find(p => p.socketId === 'live3').graceExpiresAt, Date.now() + 30_000);
  m.rejoin('live3', 'live3-new');
  assert.strictEqual(m.room.getPublicState().players.find(p => p.socketId === 'live3-new').graceExpiresAt, null);
});

matchTest('results say who forfeited only when that ended the match', {}, async m => {
  m.drop('live2');
  await m.wait(30);
  const { payload } = m.io.events.find(e => e.event === 'game-over');
  assert.strictEqual(payload.byForfeit, true);
  assert.deepStrictEqual(payload.players.filter(p => p.forfeited).map(p => p.username), ['Player 2']);
});

matchTest('a match that is played out is not marked as a forfeit', {}, async m => {
  player(m.room, 'live1').roundWins = 2;
  m.endRoundWonBy('live1');
  m.drop('live2');
  await m.wait(20);
  const { payload } = m.io.events.find(e => e.event === 'game-over');
  assert.strictEqual(payload.byForfeit, false);
});

matchTest('finishing the deciding round and then dropping keeps the win', RANKED, async m => {
  player(m.room, 'live1').roundWins = 2;
  m.reach('live1');
  m.drop('live1');
  await m.wait(5);
  m.reach('live2');
  assert.strictEqual(lastRound(m.room).winnerSocketId, 'live1');
  await m.wait(60);
  assertEndedOnce(m, ['u1 beat u2']);
});

(async () => {
  let passed = 0;

  for (const { name, fn } of tests) {
    try {
      await fn();
      passed += 1;
      console.log(`✓ ${name}`);
    } catch (err) {
      console.error(`✗ ${name}`);
      console.error(err.stack || err);
      process.exit(1);
    }
  }

  console.log(`\n${passed}/${tests.length} room smoke tests passed.`);
})().catch(err => {
  console.error(err.stack || err);
  process.exit(1);
});
