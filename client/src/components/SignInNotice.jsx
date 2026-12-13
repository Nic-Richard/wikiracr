import { useSyncExternalStore } from 'react';
import { useLocation } from 'react-router-dom';
import { continueAsGuest, isSignInUnconfirmed, watchSignIn } from '../lib/socket';
import styles from './SignInNotice.module.css';

export default function SignInNotice() {
  const unconfirmed = useSyncExternalStore(watchSignIn, isSignInUnconfirmed, () => false);
  const { pathname } = useLocation();
  if (!unconfirmed) return null;

  return (
    <div className={styles.notice} role="alert">
      <div>
        <p className={styles.title}>We couldn’t confirm your sign-in</p>
        <p className={styles.text}>
          Still trying. You can continue as a guest{pathname.startsWith('/room/') ? ', but you’ll lose your place in this match' : ''}.
        </p>
      </div>
      <button className={styles.button} onClick={continueAsGuest}>Continue as guest</button>
    </div>
  );
}
