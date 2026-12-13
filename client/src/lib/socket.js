import { io } from 'socket.io-client';
import { NATIVE_APP, API_ORIGIN } from './platform';

const SERVER_URL = NATIVE_APP ? API_ORIGIN : (import.meta.env.VITE_SERVER_URL || window.location.origin);
const GUEST_USER = { userId: null, username: 'Guest', isPro: false };

let socket = null;
let authKey = '';
let authAttempt = 0;
const TOKEN_TRIES = 10;
let playAsGuest = false;
let connectAsGuest = null;
let signInUnconfirmed = false;
const signInWatchers = new Set();

function setSignInUnconfirmed(value) {
  signInUnconfirmed = value;
  signInWatchers.forEach(notify => notify());
}

export function watchSignIn(notify) {
  signInWatchers.add(notify);
  return () => signInWatchers.delete(notify);
}
export function isSignInUnconfirmed() { return signInUnconfirmed; }
export function continueAsGuest() {
  playAsGuest = true;
  connectAsGuest?.();
}
export function resumeSocket() { if (socket && !socket.connected) socket.connect(); }

function makeAuth(user = null) {
  return { user: user || GUEST_USER, token: null };
}

function keyFor(auth) {
  return auth.user?.userId || 'guest';
}

export function getSocket(user = null) {
  if (!socket) {
    const auth = makeAuth(user);
    authKey = keyFor(auth);
    socket = io(SERVER_URL, { autoConnect: false, auth });
  }
  return socket;
}

export function connectSocket(user, getToken) {
  const s = getSocket(user);
  const auth = makeAuth(user);
  const nextKey = keyFor(auth);

  if (s.connected && authKey !== nextKey) {
    s.disconnect();
  }

  if (!s.connected) playAsGuest = false;

  // Sign-in tokens expire within about a minute, so each reconnect needs a new one.
  // Connecting without one makes a signed-in player a guest, which loses their seat.
  s.auth = async callback => {
    const attempt = ++authAttempt;
    const send = data => {
      if (attempt !== authAttempt) return;
      authAttempt += 1;
      setSignInUnconfirmed(false);
      callback(data);
    };
    connectAsGuest = () => send(makeAuth());
    if (!auth.user.userId || playAsGuest) return send(playAsGuest ? makeAuth() : auth);

    for (let tries = 1; attempt === authAttempt; tries += 1) {
      const token = await getToken().catch(() => null);
      if (token) return send({ ...auth, token });
      if (attempt !== authAttempt) return;
      if (!s.active) return setSignInUnconfirmed(false);
      if (tries === TOKEN_TRIES) setSignInUnconfirmed(true);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  };
  authKey = nextKey;
  if (!s.connected) s.connect();
  return s;
}

export function disconnectSocket() {
  if (socket?.connected) socket.disconnect();
  socket = null;
  authKey = '';
}
