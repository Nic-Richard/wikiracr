import { connectSocket } from './socket';

const SEAT_KEY = 'wikiracr-seat';

function savedSeat(code) {
  try {
    const seat = JSON.parse(sessionStorage.getItem(SEAT_KEY));
    return seat?.code === code ? seat : null;
  } catch { return null; }
}

// Round screens a player can stay on through a short drop, keyed by the room state they belong to.
const PHASE_FOR_STATE = { 'round-over': 'round-over', countdown: 'preround', 'round-skipped': 'round-skipped' };

function replaceSocketId(value, oldId, newId) {
  return value && oldId ? JSON.parse(JSON.stringify(value).replaceAll(oldId, newId)) : value;
}

function saveSeat(code, token) {
  try { sessionStorage.setItem(SEAT_KEY, JSON.stringify({ code, token })); } catch {}
}

export async function connectMultiplayerRoom({
  user, isPro, getToken, navigate, code, isCancelled = () => false,
  socketRef, startTimeRef,
  setMySocketId, setRoomState, setPlayers, setPhase, setPair,
  setChipReveal, setCountdown, setMpRoundNum, setMpMaxRounds, setStandings,
  setRoundBanner, setSkipCount, setSkipRequired, setSkipVoters, setSkipsExhausted,
  setContinueCount, setContinueRequired, setIHaveContinued,
  setSprintExpiresAt, setEliminatedThisRound, setChatMessages, setResults,
  setPathReveal, setDisplayScore, setLoadError, setJoinError,
  setNavHist, setHistIdx, setClicks, setElapsed, setConnectionLost, setMatchEnding,
}) {
  const userObj = {
    userId:   user?.id   || null,
    username: user?.username || user?.firstName || 'Guest',
    isPro,
  };
  const socket = connectSocket(userObj, getToken);
  const seat = savedSeat(code);
  let seatToken = seat?.token;
  let hadSeat = !!seat;
  let seatTaken = false;
  let lastSocketId = null;
  socketRef.current = socket;
  socket.removeAllListeners();

  socket.on('connect', () => { setMySocketId(socket.id); joinRoom(); });
  socket.on('disconnect', () => setConnectionLost(true));

  function applyMatchState(state) {
    if (state.standings?.length) setStandings(state.standings);
    if (state.maxRounds) setMpMaxRounds(state.maxRounds);
    if (state.state !== 'playing') return;
    setMpRoundNum(state.roundNum);
    setSprintExpiresAt(state.sprintExpiresAt ?? null);
    if (state.skips) {
      setSkipCount(state.skips.count);
      setSkipRequired(state.skips.required);
      setSkipVoters(state.skips.voters);
      setSkipsExhausted(state.skips.exhausted);
    }
  }

  socket.on('room-updated', state => {
    setRoomState(state);
    setPlayers(state.players);
    applyMatchState(state);
    if (state.state === 'lobby') setPhase('lobby');
  });

  socket.on('game-countdown', ({ seconds, pair: p, roundNum: rn, maxRounds: mr, standings: st }) => {
    setPair({ startTitle: p.startTitle, endTitle: p.endTitle, pathLength: p.pathLength });
    setChipReveal(0);
    setCountdown(seconds);
    if (rn) setMpRoundNum(rn);
    if (mr) setMpMaxRounds(mr);
    if (st) setStandings(st);
    setRoundBanner(null);
    setSkipCount(0);
    setSkipRequired(0);
    setSkipVoters([]);
    if (rn === 1) setSkipsExhausted(false);
    setSprintExpiresAt(null);
    setPhase('preround');
  });

  socket.on('game-started', ({ pair: p, startTime, roundNum: rn, maxRounds: mr }) => {
    startTimeRef.current = startTime;
    setNavHist([p.startTitle]);
    setHistIdx(0);
    setClicks(0);
    setElapsed(0);
    if (rn) setMpRoundNum(rn);
    if (mr) setMpMaxRounds(mr);

    setPlayers(prev => prev.map(pl => ({ ...pl, finished: false, clicks: 0, gaveUp: false, disconnected: pl.disconnected })));
    setSprintExpiresAt(null);
    setPhase('playing');
  });

  socket.on('sprint-started', ({ expiresAt }) => {
    setSprintExpiresAt(expiresAt);
  });

  socket.on('round-over', ({ round, standings: st, roundNum: rn, maxRounds: mr, eliminatedThisRound: elim, matchOver }) => {
    setStandings(st);
    if (rn) setMpRoundNum(rn);
    if (mr) setMpMaxRounds(mr);
    setEliminatedThisRound(elim || []);
    setRoundBanner({ ...round, matchOver });
    setContinueCount(0);
    setContinueRequired(0);
    setIHaveContinued(false);
    setPhase('round-over');
  });

  socket.on('skip-vote-update', ({ count, required, exhausted, voters }) => {
    setSkipCount(count);
    setSkipRequired(required);
    if (voters) setSkipVoters(voters);
    if (exhausted) setSkipsExhausted(true);
  });

  socket.on('continue-update', ({ count, required }) => {
    setContinueCount(count);
    setContinueRequired(required);
  });

  socket.on('round-skipped', ({ roundNum: rn, maxRounds: mr }) => {
    if (rn) setMpRoundNum(rn);
    if (mr) setMpMaxRounds(mr);
    setPhase('round-skipped');
  });

  socket.on('player-eliminated', ({ socketId }) => {
    setPlayers(prev => prev.filter(p => p.socketId !== socketId));
    setStandings(prev => prev.map(s => s.socketId === socketId ? { ...s, eliminated: true, disconnected: true } : s));
  });

  socket.on('player-moved', ({ socketId, clicks: c, finished, score, disconnected, graceExpiresAt, gaveUp }) => {
    setPlayers(prev => prev.map(p =>
      p.socketId === socketId
        ? { ...p, clicks: c, finished, score, disconnected: !!disconnected, graceExpiresAt: disconnected ? graceExpiresAt : null, gaveUp: !!gaveUp }
        : p
    ));
  });

  socket.on('game-over', res => {
    setResults(res);
    setPathReveal(0);
    setDisplayScore(0);
    setRoundBanner(null);
    setPhase('results');
  });

  socket.on('room-error', ({ error }) => {
    setLoadError(error || 'Something went wrong');
  });

  socket.on('match-cancelled', ({ message }) => {
    setJoinError(message || 'Match cancelled.');
    setPhase('join-error');
  });

  socket.on('link-invalid', () => {});

  socket.on('chat-message', msg => {
    setChatMessages(prev => [...prev, msg].slice(-100));
  });

  socket.on('match-found', ({ code: matchCode }) => {
    navigate(`/room/${matchCode}`);
  });

  socket.on('seat-taken', () => {
    seatTaken = true;
    setPhase('seat-taken');
  });

  socket.on('kicked', () => {
    setPhase('kicked');
  });

  function joinRoom() {
  if (isCancelled() || seatTaken) return;
  socket.timeout(10000).emit('join-room', { code, seatToken }, (err, response) => {
    if (seatTaken) return;
    setConnectionLost(false);
    if (err || !response?.ok) {
      const { error, message } = response || {};
      if (error === 'ACCOUNT_REQUIRED') { setPhase('signin-required'); return; }
      if (!err && hadSeat) {
        setJoinError(error === 'Game already in progress'
          ? 'You were knocked out or away too long, so you can\u2019t rejoin.'
          : 'The match ended or the room closed while you were away.');
        setPhase('seat-lost');
        return;
      }
      setJoinError(err ? 'Connection timed out, please try again' : (message || error || 'Could not join this room'));
      setPhase('join-error');
      return;
    }
    const { state } = response;
    seatToken = response.seatToken;
    hadSeat = true;
    saveSeat(code, seatToken);
    const oldSocketId = lastSocketId;
    lastSocketId = socket.id;
    setRoundBanner(prev => replaceSocketId(prev, oldSocketId, socket.id));
    setRoomState(state);
    setPlayers(state.players);
    applyMatchState(state);
    if (state.state === 'lobby') {
      setPhase('lobby');
      return;
    }
    if (state.state === 'results') {

      setPhase('lobby');
      return;
    }

    const me = state.players.find(p => p.socketId === socket.id);
    if (state.state === 'playing' && state.pair && me && !me.eliminated) {
      const path = (me.path && me.path.length) ? me.path : [state.pair.startTitle];
      setPair({ startTitle: state.pair.startTitle, endTitle: state.pair.endTitle, pathLength: state.pair.pathLength });
      setNavHist(path);
      const current = path.lastIndexOf(me.currentArticle);
      setHistIdx(current === -1 ? path.length - 1 : current);
      setClicks(me.clicks || 0);
      setElapsed(Math.floor((Date.now() - state.startTime) / 1000));
      startTimeRef.current = state.startTime;
      setPhase('playing');
    } else {
      setMatchEnding(!!state.pendingMatchOver);
      setPhase(prev => (prev === PHASE_FOR_STATE[state.state] ? prev : 'reconnect-wait'));
    }
  });
  }
  if (socket.connected) { setMySocketId(socket.id); joinRoom(); }
}
